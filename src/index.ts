#!/usr/bin/env node

import 'dotenv/config';
import { KumaClient } from './kuma/client.js';
import { KumaState } from './kuma/state.js';
import { startHttpServer, type RunningHttpServer } from './http-server.js';
import { startStdioServer } from './server.js';
import { loadConfig } from './utils/config.js';
import { logger } from './utils/logger.js';

/** One Kuma connection and one cache for the whole process; every session and the STDIO server read from them. */
async function main(): Promise<void> {
  const config = loadConfig();

  const state = new KumaState({ staleSeconds: config.kuma.staleSeconds });
  const kuma = new KumaClient({
    url: config.kuma.url,
    username: config.kuma.username,
    password: config.kuma.password,
    state,
  });
  kuma.start();

  let http: RunningHttpServer | undefined;
  let shuttingDown = false;

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { reason });
    kuma.stop();
    try {
      await http?.close();
    } catch (error) {
      logger.error('error while closing the HTTP server', error);
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  if (config.server.mode === 'http') {
    logger.info('starting in HTTP mode');
    http = await startHttpServer({
      source: kuma,
      authToken: config.server.authToken ?? '',
      maxSessions: config.server.maxSessions,
      authFailLimit: config.server.authFailLimit,
      port: config.server.port,
      host: config.server.host,
    });
  } else {
    logger.info('starting in STDIO mode');
    await startStdioServer(kuma);
    // The client closing stdin means the session is over.
    process.stdin.once('end', () => void shutdown('stdin closed'));
  }
}

main().catch((error: unknown) => {
  logger.error('fatal error', error);
  process.exit(1);
});
