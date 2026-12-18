import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KumaClient } from '../src/kuma/client.js';
import { sinceCurrentStatus } from '../src/kuma/since.js';
import { KumaState, MAX_RECENT_HEARTBEATS } from '../src/kuma/state.js';
import type { Heartbeat, HeartbeatStatus } from '../src/kuma/types.js';
import { FakeKuma } from './fake-kuma.js';
import { waitFor } from './helpers.js';

const MONITOR = 1;

function beat(status: HeartbeatStatus, time: string, important = false): Heartbeat {
  return { monitorId: MONITOR, status, time, important };
}

/** Recent heartbeats in ascending order, one per minute, starting at 10:00 UTC. */
function minuteBeats(statuses: HeartbeatStatus[]): Heartbeat[] {
  return statuses.map((status, index) => {
    const minutes = String(index % 60).padStart(2, '0');
    const hours = String(10 + Math.floor(index / 60)).padStart(2, '0');
    return beat(status, `2026-12-18 ${hours}:${minutes}:00`);
  });
}

let kuma: FakeKuma;
let client: KumaClient | undefined;

beforeEach(async () => {
  kuma = new FakeKuma();
  kuma.setMonitors([{ id: MONITOR, name: 'Web', type: 'http', active: 1 }]);
  await kuma.start();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  client?.stop();
  client = undefined;
  await kuma.stop();
  vi.restoreAllMocks();
});

async function connectedClient(state: KumaState): Promise<KumaClient> {
  client = new KumaClient({
    url: kuma.url,
    username: kuma.username,
    password: kuma.password,
    state,
    reconnectMinMs: 20,
    reconnectMaxMs: 100,
    loginRequiredWaitMs: 200,
    ackTimeoutMs: 500,
  });
  client.start();
  await waitFor(() => client!.loggedIn, { description: 'logged in' });
  return client;
}

describe('sinceCurrentStatus', () => {
  it('finds the change inside the recent heartbeats without asking Kuma', async () => {
    const state = new KumaState();
    state.heartbeatList(MONITOR, minuteBeats([1, 1, 0, 0, 0]), true);
    const stub = { latestImportantHeartbeat: vi.fn() };

    const since = await sinceCurrentStatus(MONITOR, state, stub);

    expect(since).toEqual({ kind: 'exact', time: '2026-12-18 10:02:00' });
    expect(stub.latestImportantHeartbeat).not.toHaveBeenCalled();
  });

  it('asks Kuma for the latest important heartbeat when all recent heartbeats share the status', async () => {
    const state = new KumaState();
    kuma.setBeats(MONITOR, [
      { monitorID: MONITOR, status: 1, time: '2026-12-17 08:00:00', important: 1 },
      { monitorID: MONITOR, status: 0, time: '2026-12-18 09:00:00', important: 1 },
    ]);
    const c = await connectedClient(state);
    state.heartbeatList(MONITOR, minuteBeats(Array.from({ length: MAX_RECENT_HEARTBEATS }, () => 0)), true);

    const since = await sinceCurrentStatus(MONITOR, state, c);

    expect(since).toEqual({ kind: 'exact', time: '2026-12-18 09:00:00' });
  });

  it('answers "before" with the oldest cached heartbeat when the Kuma query fails', async () => {
    const state = new KumaState();
    kuma.failReads = true;
    const c = await connectedClient(state);
    state.heartbeatList(MONITOR, minuteBeats(Array.from({ length: MAX_RECENT_HEARTBEATS }, () => 0)), true);

    const since = await sinceCurrentStatus(MONITOR, state, c);

    expect(since).toEqual({ kind: 'before', time: '2026-12-18 10:00:00' });
  });

  it('answers "before" when Kuma has no important heartbeat for the monitor', async () => {
    const state = new KumaState();
    const c = await connectedClient(state);
    state.heartbeatList(MONITOR, minuteBeats([0, 0]), true);

    const since = await sinceCurrentStatus(MONITOR, state, c);

    expect(since).toEqual({ kind: 'before', time: '2026-12-18 10:00:00' });
  });

  it('answers "none" when the monitor has no heartbeats at all', async () => {
    const state = new KumaState();
    const stub = { latestImportantHeartbeat: vi.fn() };

    const since = await sinceCurrentStatus(MONITOR, state, stub);

    expect(since).toEqual({ kind: 'none' });
    expect(stub.latestImportantHeartbeat).not.toHaveBeenCalled();
  });
});
