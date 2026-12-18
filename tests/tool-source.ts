import type { ConnectionStatus } from '../src/kuma/client.js';
import { KumaState } from '../src/kuma/state.js';
import type { Heartbeat, Monitor } from '../src/kuma/types.js';
import type { ToolResult } from '../src/tools/format.js';
import type { KumaSource } from '../src/tools/source.js';

/** Fixed clock for tool tests: 2026-12-18 17:10:00 UTC. */
export const NOW = Date.parse('2026-12-18T17:10:00Z');

const CONNECTED: ConnectionStatus = {
  connected: true,
  loggedIn: true,
  loginState: 'logged_in',
  reconnects: 0,
  parseErrors: 0,
};

/**
 * In-memory KumaSource: a real KumaState with an injected clock, a connection status the test sets,
 * and fake answers for the two Kuma queries. No socket is involved.
 */
export class MemorySource implements KumaSource {
  readonly state: KumaState;
  /** Heartbeats that getMonitorBeats answers with (filtered by monitor). */
  kumaBeats: Heartbeat[] = [];
  /** Answer of latestImportantHeartbeat. */
  kumaImportant: Heartbeat | undefined;
  /** When true, both queries reject, as they do while Kuma is down. */
  failQueries = false;
  /** Every query sent, e.g. "beats:1:24". */
  readonly queries: string[] = [];

  private clock = NOW;
  private connection: ConnectionStatus = { ...CONNECTED };

  constructor(staleSeconds = 300) {
    this.state = new KumaState({ now: () => this.clock, staleSeconds });
  }

  setNow(ms: number): void {
    this.clock = ms;
  }

  advanceSeconds(seconds: number): void {
    this.clock += seconds * 1000;
  }

  setConnection(patch: Partial<ConnectionStatus>): void {
    this.connection = { ...this.connection, ...patch };
  }

  status(): ConnectionStatus {
    return { ...this.connection };
  }

  async getMonitorBeats(monitorId: number, hours: number): Promise<Heartbeat[]> {
    this.queries.push(`beats:${monitorId}:${hours}`);
    if (this.failQueries) throw new Error('query failed');
    return this.kumaBeats.filter((beat) => beat.monitorId === monitorId);
  }

  async latestImportantHeartbeat(monitorId: number): Promise<Heartbeat | undefined> {
    this.queries.push(`important:${monitorId}`);
    if (this.failQueries) throw new Error('query failed');
    return this.kumaImportant;
  }
}

export function monitor(id: number, name: string, extra: Partial<Monitor> = {}): Monitor {
  const type = extra.type ?? 'http';
  const url = type === 'http' ? `https://${name.toLowerCase().replace(/\s+/g, '-')}.example.com` : undefined;
  return { id, name, type, url, active: true, ...extra };
}

export function beat(monitorId: number, status: 0 | 1 | 2 | 3, time: string, extra: Partial<Heartbeat> = {}): Heartbeat {
  return { monitorId, status, time, important: false, ...extra };
}

/** Puts monitors and their heartbeats into the source's cache, as a login would. */
export function load(source: MemorySource, monitors: Monitor[], beats: Heartbeat[] = []): void {
  source.state.monitorList(monitors);
  const ids = new Set(beats.map((b) => b.monitorId));
  for (const id of ids) {
    source.state.heartbeatList(id, beats.filter((b) => b.monitorId === id), true);
  }
}

export function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n');
}

/** The structured block at the end of a response. */
export function jsonOf(result: ToolResult): any {
  const match = /```json\n([\s\S]*?)\n```/.exec(textOf(result));
  if (!match) throw new Error('response has no json block');
  return JSON.parse(match[1]);
}
