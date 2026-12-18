import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ConnectionStatus } from './kuma/client.js';
import { createMcpServer } from './server.js';
import type { KumaSource } from './tools/source.js';
import { logger, pathOnly } from './utils/logger.js';
import { createRateLimiter, type RateLimiter } from './utils/rate-limit.js';

const SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const SESSION_SWEEP_MS = 60 * 1000;
const AUTH_FAIL_WINDOW_MS = 60 * 1000;
const SESSIONS_FULL_RETRY_AFTER_S = 30;

export interface HttpOptions {
  /** The one Kuma source shared by every session. */
  source: KumaSource;
  /** AUTH_TOKEN: the Bearer token that /mcp accepts. Required; the config loader refuses to start without it. */
  authToken: string;
  /** MCP_MAX_SESSIONS: live sessions allowed at once. A new session above it gets 503. */
  maxSessions: number;
  /** MCP_AUTH_FAIL_LIMIT: failed attempts per client IP per minute before 429. 0 disables the limit. */
  authFailLimit: number;
}

export interface HttpApp {
  app: express.Express;
  sessionCount(): number;
  /** Closes every MCP session and stops the expiry timer. */
  closeSessions(): Promise<void>;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActivity: number;
}

export type KumaHealthLabel = 'conectado' | 'desconectado' | 'sin_sesion';

/** What /health says about Kuma, in words a cluster probe or a person can read. */
export function kumaHealthLabel(status: ConnectionStatus): KumaHealthLabel {
  if (!status.connected) return 'desconectado';
  return status.loggedIn ? 'conectado' : 'sin_sesion';
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Express app with the MCP endpoint behind a Bearer token. Does not listen: tests call it through
 * startHttpServer on port 0, and production calls it through src/index.ts.
 */
export function createHttpApp(options: HttpOptions): HttpApp {
  const { source } = options;
  const sessions = new Map<string, SessionEntry>();
  const expectedHash = sha256(options.authToken);
  const authFailures: RateLimiter | undefined =
    options.authFailLimit > 0
      ? createRateLimiter({ max: options.authFailLimit, windowMs: AUTH_FAIL_WINDOW_MS })
      : undefined;

  const app = express();
  app.disable('x-powered-by');

  // Registered first so that body-parser errors and 404s are not cacheable either.
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use((req, _res, next) => {
    logger.debug('request', { method: req.method, path: pathOnly(req.originalUrl) });
    next();
  });

  /** Bearer check with a constant-time comparison of SHA-256 digests (equal length, so timingSafeEqual applies). */
  function requireToken(req: express.Request, res: express.Response, next: express.NextFunction): void {
    const clientKey = req.socket.remoteAddress ?? 'unknown';
    // Checked before the token, so a blocked client gets no answer about its credentials.
    if (authFailures) {
      const blocked = authFailures.peek(clientKey);
      if (!blocked.allowed) {
        res.setHeader('Retry-After', String(blocked.retryAfterSeconds));
        res.status(429).json({ error: 'Too many requests' });
        return;
      }
    }

    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (token !== undefined && timingSafeEqual(sha256(token), expectedHash)) {
      next();
      return;
    }

    const failure = authFailures?.hit(clientKey);
    if (failure && !failure.allowed) {
      res.setHeader('Retry-After', String(failure.retryAfterSeconds));
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    res.status(401).json({ error: token === undefined ? 'Missing Bearer token' : 'Invalid token' });
  }

  /** Session named by the Mcp-Session-Id header. Sends 400 when there is none and 404 when the server never issued it. */
  function findSession(req: express.Request, res: express.Response): SessionEntry | undefined {
    const sessionId = req.get('mcp-session-id');
    if (!sessionId) {
      res.status(400).json({ error: 'No active session. Send POST /mcp first.' });
      return undefined;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return undefined;
    }
    session.lastActivity = Date.now();
    return session;
  }

  // Liveness and Kuma state only. No monitor names, no errors, no counts: this route needs no token.
  app.get('/health', (_req, res) => {
    const status = source.status();
    const freshness = source.state.freshness(status.connected);
    res.json({
      status: 'ok',
      kuma: kumaHealthLabel(status),
      lastDataAgeSeconds: freshness.ageSeconds ?? null,
    });
  });

  app.post('/mcp', requireToken, async (req, res) => {
    // Session ids are generated by the server. A client may only continue a session that exists.
    const requestedId = req.get('mcp-session-id');
    let session: SessionEntry;
    if (requestedId) {
      const existing = sessions.get(requestedId);
      if (!existing) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      session = existing;
    } else {
      if (sessions.size >= options.maxSessions) {
        res.setHeader('Retry-After', String(SESSIONS_FULL_RETRY_AFTER_S));
        res.status(503).json({ error: 'Too many sessions' });
        return;
      }
      const sessionId = randomUUID();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
      const server = createMcpServer(source);
      await server.connect(transport);
      session = { transport, server, lastActivity: Date.now() };
      sessions.set(sessionId, session);
      logger.info('mcp session opened', { sessions: sessions.size });
    }

    session.lastActivity = Date.now();
    try {
      await session.transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error('mcp request failed', error);
      if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/mcp', requireToken, async (req, res) => {
    const session = findSession(req, res);
    if (!session) return;
    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      logger.error('mcp stream failed', error);
      if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.delete('/mcp', requireToken, async (req, res) => {
    const sessionId = req.get('mcp-session-id');
    const session = sessionId ? findSession(req, res) : undefined;
    if (!session || !sessionId) return;
    sessions.delete(sessionId);
    await session.server.close();
    logger.info('mcp session closed', { sessions: sessions.size });
    res.status(200).json({ ok: true });
  });

  // Replaces Express's default handler, which answers HTML with the stack trace and prints it to the console.
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: 'Bad request' });
      return;
    }
    logger.error('unhandled request error', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  });

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastActivity > SESSION_TIMEOUT_MS) {
        sessions.delete(id);
        session.server.close().catch(() => {});
        logger.debug('mcp session expired');
      }
    }
  }, SESSION_SWEEP_MS);
  sweeper.unref();

  return {
    app,
    sessionCount: () => sessions.size,
    async closeSessions() {
      clearInterval(sweeper);
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(open.map((session) => session.server.close().catch(() => {})));
    },
  };
}

export interface RunningHttpServer {
  server: Server;
  /** Actual port, which differs from the requested one when port 0 was used. */
  port: number;
  close(): Promise<void>;
}

/** Binds the HTTP app to host:port and resolves once it is listening. */
export async function startHttpServer(options: HttpOptions & { port: number; host: string }): Promise<RunningHttpServer> {
  const http = createHttpApp(options);
  const server = createServer(http.app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  logger.info('HTTP server listening', { host: options.host, port });

  return {
    server,
    port,
    async close() {
      await http.closeSessions();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
