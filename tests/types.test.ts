import { describe, expect, it } from 'vitest';
import {
  parseAck,
  parseAvgPingEvent,
  parseBeatsAck,
  parseHeartbeat,
  parseHeartbeats,
  parseLoginResponse,
  parseMonitor,
  parseMonitorList,
  parseUptimeEvent,
} from '../src/kuma/types.js';

describe('parseMonitor', () => {
  it('normalizes active 1/0 and boolean to a boolean', () => {
    expect(parseMonitor({ id: 1, name: 'Web', type: 'http', active: 1 })?.active).toBe(true);
    expect(parseMonitor({ id: 1, name: 'Web', type: 'http', active: 0 })?.active).toBe(false);
    expect(parseMonitor({ id: 1, name: 'Web', type: 'http', active: true })?.active).toBe(true);
    expect(parseMonitor({ id: 1, name: 'Web', type: 'http', active: false })?.active).toBe(false);
  });

  it('turns null optional fields into undefined and keeps the ones present', () => {
    const monitor = parseMonitor({
      id: 7,
      name: 'Correo',
      type: 'port',
      url: null,
      hostname: 'mail.example.com',
      port: 587,
      active: true,
      parent: null,
      pathName: 'Infra / Correo',
    });

    expect(monitor).toEqual({
      id: 7,
      name: 'Correo',
      type: 'port',
      url: undefined,
      hostname: 'mail.example.com',
      port: 587,
      active: true,
      parent: undefined,
      pathName: 'Infra / Correo',
    });
  });

  it('tolerates fields it does not know about', () => {
    const monitor = parseMonitor({ id: 2, name: 'Api', type: 'http', active: 1, tags: [], brandNewField: { a: 1 } });

    expect(monitor?.name).toBe('Api');
  });

  it('returns null when id or name is missing', () => {
    expect(parseMonitor({ name: 'Sin id', type: 'http', active: 1 })).toBeNull();
    expect(parseMonitor({ id: 3, type: 'http', active: 1 })).toBeNull();
    expect(parseMonitor('no soy un monitor')).toBeNull();
  });
});

describe('parseMonitorList', () => {
  it('turns the id-keyed object from monitorList into an array and skips invalid entries', () => {
    const result = parseMonitorList({
      1: { id: 1, name: 'A', type: 'http', active: 1 },
      2: { id: 2, type: 'http', active: 1 },
      3: { id: 3, name: 'C', type: 'group', active: true },
    });

    expect(result.monitors.map((monitor) => monitor.id)).toEqual([1, 3]);
    expect(result.skipped).toBe(1);
  });
});

describe('parseHeartbeat', () => {
  it('accepts monitorID or monitor_id and produces monitorId', () => {
    const withCamel = parseHeartbeat({ monitorID: 5, status: 1, time: '2026-12-18 17:00:00', ping: 12, important: 0 });
    const withSnake = parseHeartbeat({ monitor_id: 5, status: 1, time: '2026-12-18 17:00:00', important: 1 });

    expect(withCamel?.monitorId).toBe(5);
    expect(withSnake?.monitorId).toBe(5);
    expect(withSnake?.important).toBe(true);
  });

  it('uses the fallback monitor id when the row does not carry one', () => {
    const beat = parseHeartbeat({ status: 0, time: '2026-12-18 17:00:00', msg: 'timeout', important: false }, 9);

    expect(beat?.monitorId).toBe(9);
    expect(beat?.msg).toBe('timeout');
    expect(beat?.ping).toBeUndefined();
  });

  it('returns null without any monitor id', () => {
    expect(parseHeartbeat({ status: 1, time: '2026-12-18 17:00:00', important: 0 })).toBeNull();
  });

  it('rejects statuses outside 0 to 3', () => {
    expect(parseHeartbeat({ monitorID: 1, status: 4, time: '2026-12-18 17:00:00', important: 0 })).toBeNull();
    expect(parseHeartbeat({ monitorID: 1, status: -1, time: '2026-12-18 17:00:00', important: 0 })).toBeNull();
  });

  it('accepts a null ping (down checks)', () => {
    expect(parseHeartbeat({ monitorID: 1, status: 0, time: '2026-12-18 17:00:00', ping: null, important: 0 })?.ping).toBeUndefined();
  });

  it('keeps the time text as Kuma sends it, with or without milliseconds', () => {
    expect(parseHeartbeat({ monitorID: 1, status: 1, time: '2026-12-18 17:00:00.123', important: 0 })?.time).toBe(
      '2026-12-18 17:00:00.123',
    );
  });
});

describe('parseHeartbeats', () => {
  it('uses the monitor id from the event for rows without one and counts the rejected rows', () => {
    const result = parseHeartbeats(
      [
        { status: 1, time: '2026-12-18 17:00:00', important: 0 },
        { status: 9, time: '2026-12-18 17:01:00', important: 0 },
      ],
      4,
    );

    expect(result.beats).toHaveLength(1);
    expect(result.beats[0].monitorId).toBe(4);
    expect(result.skipped).toBe(1);
  });
});

describe('event payload parsers', () => {
  it('reads the login response in its three shapes', () => {
    expect(parseLoginResponse({ ok: true, token: 'jwt-value' })).toEqual({ kind: 'ok', token: 'jwt-value' });
    expect(parseLoginResponse({ tokenRequired: true })).toEqual({ kind: 'tokenRequired' });
    expect(parseLoginResponse({ ok: false, msg: 'Incorrect username or password.' })).toEqual({ kind: 'rejected' });
    expect(parseLoginResponse('raro')).toEqual({ kind: 'rejected' });
  });

  it('classifies Kuma rate-limit refusals whatever their case, and keeps no message text', () => {
    expect(parseLoginResponse({ ok: false, msg: 'Too frequently, try again later.' })).toEqual({ kind: 'rate_limited' });
    expect(parseLoginResponse({ ok: false, msg: 'TOO FREQUENTLY' })).toEqual({ kind: 'rate_limited' });
    expect(parseLoginResponse({ ok: false, msg: 'Incorrect username or password.' })).toEqual({ kind: 'rejected' });
  });

  it('reads an uptime event tuple', () => {
    expect(parseUptimeEvent([3, 24, 0.997])).toEqual({ monitorId: 3, period: 24, fraction: 0.997 });
    expect(parseUptimeEvent([3, '1y', 0.9])).toEqual({ monitorId: 3, period: '1y', fraction: 0.9 });
    expect(parseUptimeEvent([3, 5, 0.9])).toBeNull();
  });

  it('reads an avgPing event tuple, null included', () => {
    expect(parseAvgPingEvent([3, 42.5])).toEqual({ monitorId: 3, avgPing: 42.5 });
    expect(parseAvgPingEvent([3, null])).toEqual({ monitorId: 3, avgPing: null });
    expect(parseAvgPingEvent(['x', 1])).toBeNull();
  });
});

describe('acknowledgement parsers', () => {
  it('reads an ok or failed callback reply', () => {
    expect(parseAck({ ok: true })).toEqual({ ok: true, msg: undefined, data: undefined });
    expect(parseAck({ ok: false, msg: 'Invalid token.' })).toEqual({ ok: false, msg: 'Invalid token.', data: undefined });
    expect(parseAck(undefined)).toEqual({ ok: false });
  });

  it('reads a beats reply with its heartbeats and uses the requested monitor id', () => {
    const reply = parseBeatsAck(
      { ok: true, data: [{ status: 1, time: '2026-12-18 17:00:00', important: 0 }] },
      12,
    );

    expect(reply).toEqual({
      ok: true,
      beats: [{ monitorId: 12, status: 1, time: '2026-12-18 17:00:00', msg: undefined, ping: undefined, important: false }],
      skipped: 0,
    });
    expect(parseBeatsAck({ ok: false, msg: 'nope' }, 12)).toEqual({ ok: false, msg: 'nope' });
  });
});
