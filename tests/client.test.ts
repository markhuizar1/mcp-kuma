import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KumaClient } from '../src/kuma/client.js';
import { KumaState } from '../src/kuma/state.js';
import { FakeKuma, type RawMonitor } from './fake-kuma.js';
import { waitFor } from './helpers.js';

const MONITORS: RawMonitor[] = [
  { id: 1, name: 'Web', type: 'http', url: 'https://example.com', active: 1 },
  { id: 2, name: 'Correo', type: 'port', hostname: 'mail.example.com', port: 587, active: 1 },
];

let kuma: FakeKuma;
let state: KumaState;
let client: KumaClient | undefined;
let errorSpy: ReturnType<typeof vi.spyOn>;

function makeClient(overrides: Partial<ConstructorParameters<typeof KumaClient>[0]> = {}): KumaClient {
  client = new KumaClient({
    url: kuma.url,
    username: kuma.username,
    password: kuma.password,
    state,
    reconnectMinMs: 20,
    reconnectMaxMs: 100,
    loginRequiredWaitMs: 200,
    ackTimeoutMs: 500,
    loginRetryBaseMs: 50,
    loginRetryMaxMs: 200,
    ...overrides,
  });
  return client;
}

function loginCount(): number {
  return kuma.received.filter((entry) => entry.event === 'login').length;
}

beforeEach(async () => {
  kuma = new FakeKuma();
  kuma.setMonitors(MONITORS);
  await kuma.start();
  state = new KumaState();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  client?.stop();
  client = undefined;
  await kuma.stop();
  errorSpy.mockRestore();
});

describe('KumaClient login', () => {
  it('logs in with the configured credentials and loads the monitor list', async () => {
    const c = makeClient();
    c.start();

    await waitFor(() => c.loggedIn, { description: 'logged in' });

    expect(c.connected).toBe(true);
    expect(c.status().loginState).toBe('logged_in');
    expect(state.listMonitors().map((m) => m.name)).toEqual(['Web', 'Correo']);
    const login = kuma.received.find((entry) => entry.event === 'login');
    expect(login?.args[0]).toEqual({ username: kuma.username, password: kuma.password });
  });

  it('reports a rejected password without logging the password', async () => {
    kuma.loginMode = 'reject';
    const c = makeClient();
    c.start();

    await waitFor(() => c.status().loginState === 'login_rejected', { description: 'login rejected' });

    expect(c.loggedIn).toBe(false);
    expect(c.status().lastError).toBe('login_rejected');
    const logged = errorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(logged).not.toContain(kuma.password);
  });

  it('retries a rejected login by itself and gets in once Kuma accepts the password', async () => {
    kuma.loginMode = 'reject';
    const c = makeClient();
    c.start();
    await waitFor(() => c.status().loginState === 'login_rejected', { description: 'login rejected' });
    await waitFor(() => loginCount() >= 2, { description: 'second attempt' });

    kuma.loginMode = 'ok';
    await waitFor(() => c.loggedIn, { description: 'logged in on retry' });

    expect(c.status().lastError).toBeUndefined();
  });

  it('waits longer after each failed login (base, then double)', async () => {
    kuma.loginMode = 'reject';
    const c = makeClient({ loginRetryBaseMs: 150, loginRetryMaxMs: 5_000 });
    c.start();
    await waitFor(() => loginCount() >= 2, { description: 'second attempt after the base wait' });

    // The third attempt is due 300 ms after the second; 150 ms later it must not have happened yet.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(loginCount()).toBe(2);
    await waitFor(() => loginCount() >= 3, { timeoutMs: 1_000, description: 'third attempt after the doubled wait' });
  });

  it('retries a login that times out without an answer', async () => {
    kuma.silentLogin = true;
    const c = makeClient({ ackTimeoutMs: 100 });
    c.start();
    await waitFor(() => c.status().lastError === 'read_timeout', { description: 'login timed out' });
    expect(c.status().loginState).toBe('login_error');

    kuma.silentLogin = false;
    await waitFor(() => c.loggedIn, { description: 'logged in after the timed-out attempt' });
    expect(loginCount()).toBeGreaterThanOrEqual(2);
  });

  it('classifies Kuma rate-limit refusals as login_rate_limited, keeps no message text and retries', async () => {
    kuma.loginMode = 'ratelimit';
    const c = makeClient();
    c.start();
    await waitFor(() => c.status().loginState === 'login_rate_limited', { description: 'rate limited' });

    expect(c.status().lastError).toBe('login_rate_limited');
    const logged = errorSpy.mock.calls.map((call: unknown[]) => String(call[0]) + JSON.stringify(call[1] ?? '')).join('\n');
    expect(logged).not.toMatch(/too frequently/i);

    kuma.loginMode = 'ok';
    await waitFor(() => c.loggedIn, { description: 'logged in after the limit passes' });
  });

  it('stop() cancels a pending login retry', async () => {
    kuma.loginMode = 'reject';
    const c = makeClient({ loginRetryBaseMs: 100 });
    c.start();
    await waitFor(() => c.status().loginState === 'login_rejected', { description: 'login rejected' });

    c.stop();
    const attemptsAtStop = loginCount();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(loginCount()).toBe(attemptsAtStop);
    expect(c.status().loginState).toBe('idle');
  });

  it('reports 2FA and retries only at the longest wait, never in a tight loop', async () => {
    kuma.loginMode = 'twofa';
    const c = makeClient({ loginRetryMaxMs: 300 });
    c.start();

    await waitFor(() => c.status().loginState === 'twofa_required', { description: '2FA required' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(c.loggedIn).toBe(false);
    expect(c.status().lastError).toBe('twofa_required');
    expect(loginCount()).toBe(1);
    await waitFor(() => loginCount() >= 2, { timeoutMs: 1_000, description: 'retry at the longest wait' });
  });

  it('does not log the password or the JWT after a successful login', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    const logged = errorSpy.mock.calls.map((call: unknown[]) => String(call[0]) + JSON.stringify(call[1] ?? '')).join('\n');
    expect(logged).not.toContain(kuma.password);
    expect(logged).not.toContain('jwt-');
  });
});

describe('KumaClient live data', () => {
  it('fills the cache from the data sent after login (heartbeats, uptime, ping)', async () => {
    kuma.setBeats(1, [{ monitorID: 1, status: 1, time: '2026-12-18 17:00:00', important: 1, ping: 40 }]);
    kuma.setUptime24(1, 0.99);
    kuma.setAvgPing(1, 42.5);
    const c = makeClient();
    c.start();

    await waitFor(() => c.loggedIn, { description: 'logged in' });
    await waitFor(() => state.getMonitor(1)?.uptime24h !== undefined, { description: 'uptime received' });

    const web = state.getMonitor(1);
    expect(web?.status).toBe('arriba');
    expect(web?.lastHeartbeat?.time).toBe('2026-12-18 17:00:00');
    expect(web?.uptime24h).toBe(0.99);
    expect(web?.avgPing).toBe(42.5);
  });

  it('applies live heartbeats, monitor updates and deletions', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    kuma.pushHeartbeat({ monitorID: 2, status: 0, time: '2026-12-18 17:05:00', important: 1, msg: 'timeout' });
    await waitFor(() => state.getMonitor(2)?.status === 'abajo', { description: 'heartbeat applied' });

    kuma.pushMonitorUpdate({ id: 2, name: 'Correo', type: 'port', active: 0 });
    await waitFor(() => state.getMonitor(2)?.status === 'pausado', { description: 'monitor paused' });

    kuma.pushMonitorDelete(1);
    await waitFor(() => state.getMonitor(1) === undefined, { description: 'monitor deleted' });
  });

  it('counts an invalid payload as a parse error and keeps working', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    kuma.emitToLoggedIn('heartbeat', { monitorID: 1, status: 9, time: 'not a time' });
    await waitFor(() => c.status().parseErrors === 1, { description: 'parse error counted' });

    kuma.pushHeartbeat({ monitorID: 1, status: 1, time: '2026-12-18 17:10:00', important: 0 });
    await waitFor(() => state.getMonitor(1)?.status === 'arriba', { description: 'valid heartbeat still applied' });
  });
});

describe('KumaClient reconnection', () => {
  it('reconnects after Kuma restarts, reuses the JWT and marks the data as disconnected meanwhile', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'first login' });

    kuma.setMonitors([...MONITORS, { id: 3, name: 'Nuevo', type: 'ping', hostname: '10.0.0.3', active: 1 }]);
    await kuma.stop();
    await waitFor(() => !c.connected, { description: 'disconnected' });
    expect(state.freshness(c.connected).reason).toBe('disconnected');

    await kuma.start();
    await waitFor(() => c.loggedIn, { description: 'logged in again' });

    expect(c.status().reconnects).toBeGreaterThanOrEqual(1);
    expect(kuma.received.some((entry) => entry.event === 'loginByToken')).toBe(true);
    expect(loginCount()).toBe(1);
    expect(state.getMonitor(3)?.name).toBe('Nuevo');
  });

  it('falls back to the password when the JWT is no longer valid', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'first login' });

    kuma.invalidateTokens();
    await kuma.restart();
    await waitFor(() => c.loggedIn && loginCount() === 2, { description: 'password login after rejected token' });

    expect(kuma.received.some((entry) => entry.event === 'loginByToken')).toBe(true);
  });
});

describe('KumaClient reads', () => {
  it('returns the beats of a monitor in ascending order', async () => {
    kuma.setBeats(1, [
      { monitorID: 1, status: 1, time: '2026-12-18 17:02:00', important: 0 },
      { monitorID: 1, status: 0, time: '2026-12-18 17:01:00', important: 0 },
    ]);
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    const beats = await c.getMonitorBeats(1, 24);

    expect(beats.map((b) => b.time)).toEqual(['2026-12-18 17:01:00', '2026-12-18 17:02:00']);
  });

  it('returns the newest important heartbeat', async () => {
    kuma.setBeats(1, [
      { monitorID: 1, status: 0, time: '2026-12-18 16:00:00', important: 1 },
      { monitorID: 1, status: 1, time: '2026-12-18 16:30:00', important: 1 },
      { monitorID: 1, status: 1, time: '2026-12-18 16:31:00', important: 0 },
    ]);
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    const beat = await c.latestImportantHeartbeat(1);

    expect(beat?.time).toBe('2026-12-18 16:30:00');
  });

  it('rejects a read that Kuma refuses', async () => {
    kuma.failReads = true;
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    await expect(c.latestImportantHeartbeat(1)).rejects.toThrow();
  });

  it('rejects a read that Kuma never answers once the ack timeout passes', async () => {
    kuma.silentReads = true;
    const c = makeClient({ ackTimeoutMs: 100 });
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    await expect(c.getMonitorBeats(1, 24)).rejects.toThrow();
  });

  it('rejects a read while disconnected instead of buffering it', async () => {
    const c = makeClient();

    await expect(c.latestImportantHeartbeat(1)).rejects.toThrow();
    expect(kuma.received.some((entry) => entry.event === 'monitorImportantHeartbeatListPaged')).toBe(false);
  });
});

describe('KumaClient lifecycle', () => {
  it('stop() disconnects and does not reconnect', async () => {
    const c = makeClient();
    c.start();
    await waitFor(() => c.loggedIn, { description: 'logged in' });

    c.stop();
    await waitFor(() => kuma.clientCount === 0, { description: 'server saw the disconnect' });
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(c.connected).toBe(false);
    expect(kuma.clientCount).toBe(0);
  });
});
