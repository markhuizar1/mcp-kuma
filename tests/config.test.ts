import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/utils/config.js';

const BASE_ENV = {
  KUMA_URL: 'http://uptime-kuma.monitoring.svc.cluster.local:3001',
  KUMA_USERNAME: 'admin',
  KUMA_PASSWORD: 'correct-horse-battery',
};

describe('loadConfig defaults', () => {
  it('uses stdio mode, port 3000, 0.0.0.0, 25 sessions, 20 auth failures and 300 s stale threshold', () => {
    const config = loadConfig({ ...BASE_ENV });

    expect(config.kuma).toEqual({
      url: BASE_ENV.KUMA_URL,
      username: 'admin',
      password: 'correct-horse-battery',
      staleSeconds: 300,
    });
    expect(config.server).toEqual({
      mode: 'stdio',
      port: 3000,
      host: '0.0.0.0',
      authToken: undefined,
      maxSessions: 25,
      authFailLimit: 20,
    });
  });

  it('treats blank values as unset', () => {
    const config = loadConfig({ ...BASE_ENV, MCP_MODE: '', PORT: '', KUMA_STALE_SECONDS: '' });

    expect(config.server.mode).toBe('stdio');
    expect(config.server.port).toBe(3000);
    expect(config.kuma.staleSeconds).toBe(300);
  });

  it('removes a trailing slash from KUMA_URL', () => {
    const config = loadConfig({ ...BASE_ENV, KUMA_URL: 'http://kuma.local:3001/' });

    expect(config.kuma.url).toBe('http://kuma.local:3001');
  });

  it('accepts MCP_AUTH_FAIL_LIMIT=0 (disables the limit)', () => {
    const config = loadConfig({ ...BASE_ENV, MCP_AUTH_FAIL_LIMIT: '0' });

    expect(config.server.authFailLimit).toBe(0);
  });
});

describe('loadConfig missing values', () => {
  it.each(['KUMA_URL', 'KUMA_USERNAME', 'KUMA_PASSWORD'])('fails when %s is missing and names it', (name) => {
    const env: Record<string, string> = { ...BASE_ENV };
    delete env[name];

    expect(() => loadConfig(env)).toThrow(name);
  });

  it('requires AUTH_TOKEN in http mode', () => {
    expect(() => loadConfig({ ...BASE_ENV, MCP_MODE: 'http' })).toThrow('AUTH_TOKEN');
  });

  it('does not require AUTH_TOKEN in stdio mode', () => {
    expect(() => loadConfig({ ...BASE_ENV, MCP_MODE: 'stdio' })).not.toThrow();
  });

  it('returns AUTH_TOKEN in http mode when it is set', () => {
    const config = loadConfig({ ...BASE_ENV, MCP_MODE: 'http', AUTH_TOKEN: 'a-long-random-token' });

    expect(config.server.mode).toBe('http');
    expect(config.server.authToken).toBe('a-long-random-token');
  });
});

describe('loadConfig invalid values', () => {
  it.each([
    ['KUMA_URL', { KUMA_URL: 'ftp://kuma.local' }],
    ['KUMA_URL', { KUMA_URL: 'not a url' }],
    ['MCP_MODE', { MCP_MODE: 'sse' }],
    ['PORT', { PORT: 'abc' }],
    ['PORT', { PORT: '0' }],
    ['PORT', { PORT: '70000' }],
    ['MCP_MAX_SESSIONS', { MCP_MAX_SESSIONS: '0' }],
    ['MCP_AUTH_FAIL_LIMIT', { MCP_AUTH_FAIL_LIMIT: '-1' }],
    ['KUMA_STALE_SECONDS', { KUMA_STALE_SECONDS: 'x' }],
    ['KUMA_STALE_SECONDS', { KUMA_STALE_SECONDS: '1.5' }],
  ])('fails for an invalid %s and names it', (name, override) => {
    expect(() => loadConfig({ ...BASE_ENV, ...override })).toThrow(name);
  });

  it('never prints the value of an invalid variable', () => {
    const secret = 'pw-should-not-leak-42';
    try {
      loadConfig({ ...BASE_ENV, KUMA_URL: `ftp://${secret}.local`, PORT: secret });
      expect.fail('loadConfig should have thrown');
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message).toContain('KUMA_URL');
      expect((error as Error).message).toContain('PORT');
    }
  });

  it('reports every invalid variable in one error', () => {
    const env: Record<string, string> = { ...BASE_ENV };
    delete env.KUMA_PASSWORD;
    env.PORT = 'abc';

    expect(() => loadConfig(env)).toThrow(/KUMA_PASSWORD[\s\S]*PORT|PORT[\s\S]*KUMA_PASSWORD/);
  });
});
