import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpServer, type RunningHttpServer } from '../src/http-server.js';
import { TOOL_NAMES } from '../src/tools/definitions.js';
import { MemorySource } from './tool-source.js';

const AUTH = 'http-test-token-7f3a-9c2e4b1d6a8f0e5c';
const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } },
});

const running: RunningHttpServer[] = [];

interface BootOptions {
  authFailLimit?: number;
  maxSessions?: number;
  source?: MemorySource;
}

async function boot(options: BootOptions = {}): Promise<{ base: string; source: MemorySource }> {
  const source = options.source ?? new MemorySource();
  const server = await startHttpServer({
    source,
    authToken: AUTH,
    maxSessions: options.maxSessions ?? 25,
    authFailLimit: options.authFailLimit ?? 0,
    port: 0,
    host: '127.0.0.1',
  });
  running.push(server);
  return { base: `http://127.0.0.1:${server.port}`, source };
}

/** POST /mcp with an initialize request. */
function initialize(base: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, ...headers }, body: INITIALIZE });
}

afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
});

describe('Bearer token on /mcp', () => {
  it('without Authorization the endpoint answers 401', async () => {
    const { base } = await boot();
    const res = await initialize(base);
    expect(res.status).toBe(401);
    await res.text();
  });

  it('with a wrong token the endpoint answers 401', async () => {
    const { base } = await boot();
    const res = await initialize(base, { Authorization: 'Bearer not-the-token' });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('a token that only shares a prefix with AUTH_TOKEN is still 401', async () => {
    const { base } = await boot();
    const res = await initialize(base, { Authorization: `Bearer ${AUTH.slice(0, 10)}` });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('with the right token the initialize request succeeds and issues a server-generated session id', async () => {
    const { base } = await boot();
    const res = await initialize(base, { Authorization: `Bearer ${AUTH}` });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await res.text();
  });

  it('MCP_AUTH_FAIL_LIMIT blocks an IP after the limit of failed attempts, even with the right token afterwards', async () => {
    const { base } = await boot({ authFailLimit: 2 });
    for (let i = 0; i < 2; i += 1) {
      const res = await initialize(base, { Authorization: 'Bearer wrong' });
      expect(res.status).toBe(401);
      await res.text();
    }
    const blocked = await initialize(base, { Authorization: 'Bearer wrong' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    await blocked.text();

    const withRightToken = await initialize(base, { Authorization: `Bearer ${AUTH}` });
    expect(withRightToken.status).toBe(429);
    await withRightToken.text();
  });

  it('MCP_AUTH_FAIL_LIMIT=0 turns the limit off', async () => {
    const { base } = await boot({ authFailLimit: 0 });
    for (let i = 0; i < 5; i += 1) {
      const res = await initialize(base, { Authorization: 'Bearer wrong' });
      expect(res.status).toBe(401);
      await res.text();
    }
  });
});

describe('errors do not leak stack traces', () => {
  it('a malformed JSON body answers 400 with a JSON error, not an HTML stack trace', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${AUTH}` },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Bad request' });
    expect(text).not.toMatch(/at |<html|SyntaxError/);
  });
});

describe('GET /health', () => {
  it('answers 200 without a token, with only status, kuma and lastDataAgeSeconds', async () => {
    const { base, source } = await boot();
    source.state.monitorList([]);
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['kuma', 'lastDataAgeSeconds', 'status']);
    expect(body).toEqual({ status: 'ok', kuma: 'conectado', lastDataAgeSeconds: 0 });
  });

  it('answers 200 with kuma "desconectado" while Kuma is down', async () => {
    const { base, source } = await boot();
    source.setConnection({ connected: false, loggedIn: false, loginState: 'idle' });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', kuma: 'desconectado' });
  });

  it('reports "sin_sesion" when connected but not logged in', async () => {
    const { base, source } = await boot();
    source.setConnection({ connected: true, loggedIn: false, loginState: 'login_rejected' });
    const res = await fetch(`${base}/health`);
    expect(await res.json()).toMatchObject({ kuma: 'sin_sesion' });
  });

  it('reports lastDataAgeSeconds as null before any data arrives', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/health`);
    expect(await res.json()).toMatchObject({ lastDataAgeSeconds: null });
  });
});

describe('session limits and ids', () => {
  it('MCP_MAX_SESSIONS answers 503 to a new session above the limit', async () => {
    const { base } = await boot({ maxSessions: 1 });
    const first = await initialize(base, { Authorization: `Bearer ${AUTH}` });
    expect(first.status).toBe(200);
    await first.text();

    const second = await initialize(base, { Authorization: `Bearer ${AUTH}` });
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBeTruthy();
    await second.text();
  });

  it('an unknown Mcp-Session-Id answers 404 on POST, GET and DELETE', async () => {
    const { base } = await boot();
    const headers = { Authorization: `Bearer ${AUTH}`, 'Mcp-Session-Id': 'client-chosen-id' };

    const post = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(post.status).toBe(404);
    await post.text();

    const get = await fetch(`${base}/mcp`, { headers });
    expect(get.status).toBe(404);
    await get.text();

    const del = await fetch(`${base}/mcp`, { method: 'DELETE', headers });
    expect(del.status).toBe(404);
    await del.text();
  });
});

describe('full MCP session over HTTP', () => {
  it('a client with the token lists the five tools and calls one', async () => {
    const { base } = await boot();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${AUTH}` } },
    });
    const client = new Client({ name: 'http-test-client', version: '0.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());

      const result = await client.callTool({ name: 'kuma_estado_general', arguments: {} });
      expect(result.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  it('a client without the token cannot connect', async () => {
    const { base } = await boot();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    const client = new Client({ name: 'http-test-client', version: '0.0.0' });
    await expect(client.connect(transport)).rejects.toThrow();
    await client.close().catch(() => {});
  });
});
