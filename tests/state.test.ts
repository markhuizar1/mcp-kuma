import { describe, expect, it } from 'vitest';
import { KumaState, MAX_RECENT_HEARTBEATS } from '../src/kuma/state.js';
import type { Heartbeat, HeartbeatStatus, Monitor } from '../src/kuma/types.js';

function monitor(id: number, overrides: Partial<Monitor> = {}): Monitor {
  return { id, name: `Monitor ${id}`, type: 'http', active: true, ...overrides };
}

function beat(monitorId: number, status: HeartbeatStatus, time: string, extra: Partial<Heartbeat> = {}): Heartbeat {
  return { monitorId, status, time, important: false, ...extra };
}

/** Clock the tests move by hand. Values are epoch milliseconds. */
function clock(startIso: string) {
  let current = Date.parse(startIso);
  return {
    now: () => current,
    advanceSeconds: (seconds: number) => {
      current += seconds * 1000;
    },
  };
}

describe('KumaState heartbeats', () => {
  it('makes a new heartbeat the last one and appends it to the recent list', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);

    state.heartbeat(beat(1, 1, '2026-12-18 17:00:00'));
    state.heartbeat(beat(1, 0, '2026-12-18 17:01:00', { msg: 'timeout' }));

    const view = state.getMonitor(1);
    expect(view?.lastHeartbeat?.time).toBe('2026-12-18 17:01:00');
    expect(view?.lastHeartbeat?.msg).toBe('timeout');
    expect(state.recentHeartbeats(1).map((b) => b.time)).toEqual(['2026-12-18 17:00:00', '2026-12-18 17:01:00']);
  });

  it(`keeps at most ${MAX_RECENT_HEARTBEATS} recent heartbeats and drops the oldest`, () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);

    for (let i = 0; i < MAX_RECENT_HEARTBEATS + 1; i += 1) {
      const seconds = String(i % 60).padStart(2, '0');
      const minutes = String(Math.floor(i / 60)).padStart(2, '0');
      state.heartbeat(beat(1, 1, `2026-12-18 10:${minutes}:${seconds}`));
    }

    const recent = state.recentHeartbeats(1);
    expect(recent).toHaveLength(MAX_RECENT_HEARTBEATS);
    expect(recent[0].time).toBe('2026-12-18 10:00:01');
    expect(recent[recent.length - 1].time).toBe(`2026-12-18 10:${String(Math.floor(100 / 60)).padStart(2, '0')}:${String(100 % 60).padStart(2, '0')}`);
  });

  it('replaces the recent list on heartbeatList with overwrite=true', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);
    state.heartbeat(beat(1, 1, '2026-12-18 16:00:00'));

    state.heartbeatList(1, [beat(1, 0, '2026-12-18 17:00:00'), beat(1, 1, '2026-12-18 17:01:00')], true);

    expect(state.recentHeartbeats(1).map((b) => b.time)).toEqual(['2026-12-18 17:00:00', '2026-12-18 17:01:00']);
    expect(state.getMonitor(1)?.lastHeartbeat?.status).toBe(1);
  });

  it('merges without duplicates and keeps time order on heartbeatList with overwrite=false', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);
    state.heartbeat(beat(1, 1, '2026-12-18 17:02:00'));

    state.heartbeatList(1, [beat(1, 1, '2026-12-18 17:01:00'), beat(1, 1, '2026-12-18 17:02:00')], false);

    expect(state.recentHeartbeats(1).map((b) => b.time)).toEqual(['2026-12-18 17:01:00', '2026-12-18 17:02:00']);
  });
});

describe('KumaState monitor list', () => {
  it('replaces the list on monitorList and forgets monitors that are gone', () => {
    const state = new KumaState();
    state.monitorList([monitor(1), monitor(2)]);
    state.heartbeat(beat(2, 1, '2026-12-18 17:00:00'));

    state.monitorList([monitor(1)]);

    expect(state.listMonitors().map((view) => view.id)).toEqual([1]);
    expect(state.recentHeartbeats(2)).toEqual([]);
  });

  it('updates one monitor on updateMonitorIntoList and keeps its heartbeats', () => {
    const state = new KumaState();
    state.monitorList([monitor(1, { name: 'Viejo' })]);
    state.heartbeat(beat(1, 1, '2026-12-18 17:00:00'));

    state.updateMonitorIntoList(monitor(1, { name: 'Nuevo' }));

    expect(state.getMonitor(1)?.name).toBe('Nuevo');
    expect(state.getMonitor(1)?.lastHeartbeat?.time).toBe('2026-12-18 17:00:00');
  });

  it('removes a monitor on deleteMonitorFromList', () => {
    const state = new KumaState();
    state.monitorList([monitor(1), monitor(2)]);

    state.deleteMonitorFromList(1);

    expect(state.getMonitor(1)).toBeUndefined();
    expect(state.listMonitors().map((view) => view.id)).toEqual([2]);
  });
});

describe('KumaState uptime and ping', () => {
  it('keeps the 24 h uptime and the average ping per monitor', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);

    state.setUptime(1, 24, 0.997);
    state.setAvgPing(1, 42.5);

    expect(state.getMonitor(1)?.uptime24h).toBe(0.997);
    expect(state.getMonitor(1)?.avgPing).toBe(42.5);
  });

  it('ignores uptime for periods other than 24 h', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);

    state.setUptime(1, 720, 0.5);

    expect(state.getMonitor(1)?.uptime24h).toBeUndefined();
  });
});

describe('KumaState normalized status', () => {
  it.each([
    [0, 'abajo'],
    [1, 'arriba'],
    [2, 'pendiente'],
    [3, 'mantenimiento'],
  ] as const)('maps heartbeat status %i to %s', (status, expected) => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);
    state.heartbeat(beat(1, status, '2026-12-18 17:00:00'));

    expect(state.getMonitor(1)?.status).toBe(expected);
  });

  it('reports a paused monitor as pausado even when its last heartbeat was down', () => {
    const state = new KumaState();
    state.monitorList([monitor(1, { active: false })]);
    state.heartbeat(beat(1, 0, '2026-12-18 17:00:00'));

    expect(state.getMonitor(1)?.status).toBe('pausado');
  });

  it('reports an active monitor without heartbeats as sin_datos', () => {
    const state = new KumaState();
    state.monitorList([monitor(1)]);

    expect(state.getMonitor(1)?.status).toBe('sin_datos');
  });
});

describe('KumaState freshness', () => {
  it('is stale with reason no_data before any event, while connected', () => {
    const { now } = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now, staleSeconds: 300 });

    expect(state.freshness(true)).toEqual({ stale: true, reason: 'no_data' });
  });

  it('is stale with reason disconnected before any event, while disconnected', () => {
    const { now } = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now, staleSeconds: 300 });

    expect(state.freshness(false)).toEqual({ stale: true, reason: 'disconnected' });
  });

  it('is fresh when the last data is within staleSeconds and the connection is up', () => {
    const time = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now: time.now, staleSeconds: 300 });
    state.monitorList([monitor(1)]);

    time.advanceSeconds(299);

    const freshness = state.freshness(true);
    expect(freshness.stale).toBe(false);
    expect(freshness.ageSeconds).toBe(299);
    expect(freshness.lastDataIso).toBe('2026-12-18T17:00:00.000Z');
  });

  it('is stale when the connection stays open but no data arrived for more than staleSeconds', () => {
    const time = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now: time.now, staleSeconds: 300 });
    state.monitorList([monitor(1)]);

    time.advanceSeconds(301);

    expect(state.freshness(true)).toMatchObject({ stale: true, reason: 'stale', ageSeconds: 301 });
  });

  it('is stale when disconnected and keeps the time of the last data received', () => {
    const time = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now: time.now, staleSeconds: 300 });
    state.monitorList([monitor(1)]);

    time.advanceSeconds(600);

    expect(state.freshness(false)).toMatchObject({
      stale: true,
      reason: 'disconnected',
      ageSeconds: 600,
      lastDataIso: '2026-12-18T17:00:00.000Z',
    });
  });

  it('counts any Kuma event as data, not only heartbeats', () => {
    const time = clock('2026-12-18T17:00:00Z');
    const state = new KumaState({ now: time.now, staleSeconds: 300 });
    state.monitorList([monitor(1)]);
    time.advanceSeconds(200);

    state.setAvgPing(1, 10);
    time.advanceSeconds(200);

    expect(state.freshness(true).stale).toBe(false);
  });
});
