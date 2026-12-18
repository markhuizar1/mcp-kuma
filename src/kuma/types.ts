import { z } from 'zod';

// Tolerant parsing of what Uptime Kuma 2.5.x sends over Socket.IO. Schemas accept fields they do not
// list (Kuma adds fields between versions), normalize the 1/0 and boolean variants, and reject only
// what the MCP cannot use. Parse failures are reported to the caller, never thrown into the socket.

export type HeartbeatStatus = 0 | 1 | 2 | 3;

export interface Monitor {
  id: number;
  name: string;
  /** Kuma monitor type: "http", "port", "ping", "group", "keyword", etc. */
  type: string;
  url?: string;
  hostname?: string;
  port?: number;
  /** false when the monitor is paused in Kuma. */
  active: boolean;
  /** Id of the parent group monitor, when the monitor belongs to a group. */
  parent?: number;
  /** Group path as Kuma shows it, e.g. "Infra / Correo". */
  pathName?: string;
}

export interface Heartbeat {
  monitorId: number;
  status: HeartbeatStatus;
  /** UTC time text from Kuma, "YYYY-MM-DD HH:mm:ss" with optional ".SSS". Use parseKumaTime to read it. */
  time: string;
  msg?: string;
  ping?: number;
  /** true when this heartbeat marks a change of status. */
  important: boolean;
}

const booleanish = z.union([z.boolean(), z.literal(0), z.literal(1)]).transform((value) => value === true || value === 1);

const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);

const optionalNumber = z
  .number()
  .nullish()
  .transform((value) => value ?? undefined);

const MonitorSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    type: z.string(),
    url: optionalText,
    hostname: optionalText,
    port: optionalNumber,
    active: booleanish,
    parent: optionalNumber,
    pathName: optionalText,
  })
  .passthrough();

const HeartbeatSchema = z
  .object({
    monitorID: z.number().int().nullish(),
    monitor_id: z.number().int().nullish(),
    status: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    time: z.string().min(1),
    msg: z.string().nullish(),
    ping: z.number().nullish(),
    important: booleanish,
  })
  .passthrough();

export function parseMonitor(raw: unknown): Monitor | null {
  const result = MonitorSchema.safeParse(raw);
  return result.success ? result.data : null;
}

/** monitorList sends an object keyed by monitor id. Invalid entries are skipped and counted. */
export function parseMonitorList(raw: unknown): { monitors: Monitor[]; skipped: number } {
  const entries = raw !== null && typeof raw === 'object' ? Object.values(raw) : [];
  const monitors: Monitor[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const monitor = parseMonitor(entry);
    if (monitor) monitors.push(monitor);
    else skipped += 1;
  }
  return { monitors, skipped };
}

/**
 * Reads one heartbeat. Kuma sends the monitor id as monitorID (live events) or monitor_id (database rows);
 * the fallback covers rows that carry neither, such as the list sent with heartbeatList(monitorID, rows).
 */
export function parseHeartbeat(raw: unknown, fallbackMonitorId?: number): Heartbeat | null {
  const result = HeartbeatSchema.safeParse(raw);
  if (!result.success) return null;
  const data = result.data;
  const monitorId = data.monitorID ?? data.monitor_id ?? fallbackMonitorId;
  if (monitorId === undefined) return null;
  return {
    monitorId,
    status: data.status,
    time: data.time,
    msg: data.msg ?? undefined,
    ping: data.ping ?? undefined,
    important: data.important,
  };
}

export function parseHeartbeats(raw: unknown[], fallbackMonitorId?: number): { beats: Heartbeat[]; skipped: number } {
  const beats: Heartbeat[] = [];
  let skipped = 0;
  for (const row of raw) {
    const beat = parseHeartbeat(row, fallbackMonitorId);
    if (beat) beats.push(beat);
    else skipped += 1;
  }
  return { beats, skipped };
}

export type LoginResult =
  | { kind: 'ok'; token: string }
  | { kind: 'tokenRequired' }
  | { kind: 'rate_limited' }
  | { kind: 'rejected' };

/** Text of Kuma's login rate limiter, compared in lower case. The message itself is never kept. */
const RATE_LIMIT_MARK = 'too frequently';

/**
 * Response of the login event: {ok, token}, {tokenRequired: true} for 2FA, or {ok: false, msg}.
 * A refusal whose message is Kuma's rate-limit text is rate_limited; any other refusal is rejected.
 * The msg text is deliberately not returned, so it cannot reach the logs or lastError.
 */
export function parseLoginResponse(raw: unknown): LoginResult {
  if (raw === null || typeof raw !== 'object') return { kind: 'rejected' };
  const value = raw as Record<string, unknown>;
  if (value.tokenRequired === true) return { kind: 'tokenRequired' };
  if (value.ok === true && typeof value.token === 'string') return { kind: 'ok', token: value.token };
  if (typeof value.msg === 'string' && value.msg.toLowerCase().includes(RATE_LIMIT_MARK)) return { kind: 'rate_limited' };
  return { kind: 'rejected' };
}

export type UptimePeriod = 24 | 720 | '1y';

const UptimeTupleSchema = z.tuple([
  z.number().int(),
  z.union([z.literal(24), z.literal(720), z.literal('1y')]),
  z.number(),
]);

/** Arguments of the uptime event: (monitorID, period, fraction). */
export function parseUptimeEvent(args: unknown[]): { monitorId: number; period: UptimePeriod; fraction: number } | null {
  const result = UptimeTupleSchema.safeParse(args);
  if (!result.success) return null;
  const [monitorId, period, fraction] = result.data;
  return { monitorId, period, fraction };
}

const AvgPingTupleSchema = z.tuple([z.number().int(), z.number().nullable()]);

/** Arguments of the avgPing event: (monitorID, ms). */
export function parseAvgPingEvent(args: unknown[]): { monitorId: number; avgPing: number | null } | null {
  const result = AvgPingTupleSchema.safeParse(args);
  if (!result.success) return null;
  const [monitorId, avgPing] = result.data;
  return { monitorId, avgPing };
}

/** Callback reply of loginByToken and of the read queries: {ok, msg?, data?}. */
export function parseAck(raw: unknown): { ok: boolean; msg?: string; data?: unknown } {
  if (raw === null || typeof raw !== 'object') return { ok: false };
  const value = raw as Record<string, unknown>;
  return {
    ok: value.ok === true,
    msg: typeof value.msg === 'string' ? value.msg : undefined,
    data: value.data,
  };
}

/** Reply of getMonitorBeats and monitorImportantHeartbeatListPaged: {ok, data: Heartbeat[]}. */
export function parseBeatsAck(raw: unknown, monitorId: number): { ok: true; beats: Heartbeat[]; skipped: number } | { ok: false; msg?: string } {
  const ack = parseAck(raw);
  if (!ack.ok || !Array.isArray(ack.data)) return { ok: false, msg: ack.msg };
  return { ok: true, ...parseHeartbeats(ack.data, monitorId) };
}
