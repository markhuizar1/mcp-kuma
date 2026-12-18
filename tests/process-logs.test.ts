import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeKuma } from './fake-kuma.js';

/**
 * Runs the real entry point (src/index.ts) in HTTP mode against the fake Kuma, with LOG_LEVEL=debug,
 * and checks that the process log never shows the Kuma password, the Kuma session token or AUTH_TOKEN.
 * The secrets are random per run, so a match cannot be a coincidence.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));

let fake: FakeKuma | undefined;
let child: ChildProcess | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await new Promise((resolve) => child?.once('exit', resolve));
  }
  child = undefined;
  await fake?.stop();
  fake = undefined;
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function waitUntil(check: () => Promise<boolean>, description: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('process logs', () => {
  it('never print the Kuma password, the Kuma session token or AUTH_TOKEN, even at debug level', async () => {
    const password = `kuma-pw-${randomBytes(12).toString('hex')}`;
    const jwt = `kuma-jwt-${randomBytes(12).toString('hex')}`;
    const authToken = `mcp-auth-${randomBytes(12).toString('hex')}`;
    const secrets = [password, jwt, authToken];

    fake = new FakeKuma({ username: 'admin', password, jwt });
    await fake.start();
    const port = await freePort();

    const stderr: string[] = [];
    child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        KUMA_URL: fake.url,
        KUMA_USERNAME: 'admin',
        KUMA_PASSWORD: password,
        AUTH_TOKEN: authToken,
        MCP_MODE: 'http',
        MCP_HTTP_HOST: '127.0.0.1',
        PORT: String(port),
        LOG_LEVEL: 'debug',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
    child.stdout?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));

    const base = `http://127.0.0.1:${port}`;
    // Kuma logged in means the process has used the password and received the token.
    await waitUntil(async () => {
      const health = await fetch(`${base}/health`);
      return ((await health.json()) as { kuma?: string }).kuma === 'conectado';
    }, 'Kuma connected and logged in');

    const withToken = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'log-test', version: '0' } },
      }),
    });
    expect(withToken.status).toBe(200);
    await withToken.text();

    const withoutToken = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(withoutToken.status).toBe(401);
    await withoutToken.text();

    const log = stderr.join('');
    // Proof that the run is meaningful: debug lines exist and the login really reached Kuma.
    expect(log).toContain('[DEBUG]');
    expect(log).toContain('kuma login state');
    expect(fake.received.some((entry) => entry.event === 'login')).toBe(true);
    expect(log).toContain('/mcp');

    for (const secret of secrets) {
      expect(log).not.toContain(secret);
    }
  }, 60_000);
});
