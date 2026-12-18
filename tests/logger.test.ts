import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LoggerModule = typeof import('../src/utils/logger.js');

async function loadLogger(level: string | undefined): Promise<LoggerModule> {
  vi.resetModules();
  if (level === undefined) {
    vi.stubEnv('LOG_LEVEL', '');
  } else {
    vi.stubEnv('LOG_LEVEL', level);
  }
  return import('../src/utils/logger.js');
}

function captured(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
}

describe('logger redaction', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('redacts password, token, authorization, jwt and auth_token at any depth and any case', async () => {
    const { logger } = await loadLogger('info');

    logger.info('login attempt', {
      username: 'admin',
      password: 'pw-123',
      nested: { Token: 'tok-456', list: [{ AUTHORIZATION: 'Bearer abc' }] },
      jwt: 'eyJ.fake.jwt',
      auth_token: 'auth-789',
    });

    const output = captured(errorSpy);
    expect(output).toContain('"username":"admin"');
    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain('pw-123');
    expect(output).not.toContain('tok-456');
    expect(output).not.toContain('Bearer abc');
    expect(output).not.toContain('eyJ.fake.jwt');
    expect(output).not.toContain('auth-789');
  });

  it('does not mutate the object passed in', async () => {
    const { logger } = await loadLogger('info');
    const data = { password: 'pw-123' };

    logger.info('x', data);

    expect(data.password).toBe('pw-123');
  });
});

describe('logger level', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('writes to stderr only', async () => {
    const { logger } = await loadLogger('info');
    const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    logger.info('hello');

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).not.toHaveBeenCalled();
    stdoutSpy.mockRestore();
  });

  it('falls back to info when LOG_LEVEL is invalid (debug stays silent)', async () => {
    const { logger } = await loadLogger('verbose');

    logger.debug('hidden');
    logger.info('shown');

    expect(captured(errorSpy)).not.toContain('hidden');
    expect(captured(errorSpy)).toContain('shown');
  });

  it('prints debug lines when LOG_LEVEL=debug', async () => {
    const { logger } = await loadLogger('debug');

    logger.debug('visible');

    expect(captured(errorSpy)).toContain('visible');
  });
});

describe('pathOnly', () => {
  it('drops the query string and fragment', async () => {
    const { pathOnly } = await loadLogger('info');

    expect(pathOnly('/api/push/abc?phone=5551234&x=1#frag')).toBe('/api/push/abc');
    expect(pathOnly(undefined)).toBeUndefined();
  });
});
