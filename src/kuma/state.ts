import type { Heartbeat, HeartbeatStatus, Monitor, UptimePeriod } from './types.js';

/** Recent heartbeats kept per monitor in memory. */
export const MAX_RECENT_HEARTBEATS = 100;

/** Default age after which the last data counts as stale (KUMA_STALE_SECONDS). */
export const DEFAULT_STALE_SECONDS = 300;

export type MonitorStatus = 'arriba' | 'abajo' | 'pendiente' | 'mantenimiento' | 'pausado' | 'sin_datos';

const STATUS_NAMES: Record<HeartbeatStatus, MonitorStatus> = {
  0: 'abajo',
  1: 'arriba',
  2: 'pendiente',
  3: 'mantenimiento',
};

/** Normalized name of a heartbeat status, as the tools report it. */
export function statusName(status: HeartbeatStatus): MonitorStatus {
  return STATUS_NAMES[status];
}

export interface MonitorView extends Monitor {
  status: MonitorStatus;
  lastHeartbeat?: Heartbeat;
  /** 24 h uptime as a fraction (0 to 1), when Kuma has sent it. */
  uptime24h?: number;
  /** Average ping in ms, null when Kuma reports none. Undefined until Kuma sends it. */
  avgPing?: number | null;
}

export type FreshnessReason = 'disconnected' | 'stale' | 'no_data';

export interface Freshness {
  stale: boolean;
  reason?: FreshnessReason;
  /** ISO 8601 time of the last data received from Kuma (absent before the first event). */
  lastDataIso?: string;
  /** Seconds since the last data (absent before the first event). */
  ageSeconds?: number;
}

export interface KumaStateOptions {
  /** Clock in epoch milliseconds. Injected so freshness can be tested without waiting. */
  now?: () => number;
  /** Age in seconds after which data is stale. */
  staleSeconds?: number;
}

/**
 * In-memory cache of what Uptime Kuma pushes over Socket.IO. Pure: no sockets, no I/O.
 * Every method that receives Kuma data also moves the "last data" clock forward.
 */
export class KumaState {
  private readonly now: () => number;
  private readonly staleSeconds: number;
  private readonly monitors = new Map<number, Monitor>();
  private readonly beats = new Map<number, Heartbeat[]>();
  private readonly uptime24 = new Map<number, number>();
  private readonly pings = new Map<number, number | null>();
  private lastDataAt: number | undefined;

  constructor(options: KumaStateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.staleSeconds = options.staleSeconds ?? DEFAULT_STALE_SECONDS;
  }

  /** monitorList: replaces the whole list. Heartbeats of monitors that are gone are dropped. */
  monitorList(monitors: Monitor[]): void {
    this.touch();
    this.monitors.clear();
    for (const monitor of monitors) this.monitors.set(monitor.id, monitor);
    for (const id of [...this.beats.keys()]) {
      if (!this.monitors.has(id)) this.forget(id);
    }
  }

  /** updateMonitorIntoList: adds or replaces one monitor. */
  updateMonitorIntoList(monitor: Monitor): void {
    this.touch();
    this.monitors.set(monitor.id, monitor);
  }

  /** deleteMonitorFromList: the monitor disappears from the cache together with its data. */
  deleteMonitorFromList(monitorId: number): void {
    this.touch();
    this.monitors.delete(monitorId);
    this.forget(monitorId);
  }

  /** heartbeat: a live check result. It becomes the last heartbeat of its monitor. */
  heartbeat(beat: Heartbeat): void {
    this.touch();
    this.insert(beat);
  }

  /**
   * heartbeatList: the recent heartbeats of one monitor. overwrite=true replaces what is cached;
   * overwrite=false merges with it (duplicates by time and status are skipped).
   */
  heartbeatList(monitorId: number, beats: Heartbeat[], overwrite: boolean): void {
    this.touch();
    if (overwrite) this.beats.delete(monitorId);
    for (const beat of beats) this.insert({ ...beat, monitorId });
  }

  /** uptime: only the 24 h period is kept; the others are not used by the tools. */
  setUptime(monitorId: number, period: UptimePeriod, fraction: number): void {
    this.touch();
    if (period === 24) this.uptime24.set(monitorId, fraction);
  }

  setAvgPing(monitorId: number, ping: number | null): void {
    this.touch();
    this.pings.set(monitorId, ping);
  }

  /** Every cached monitor with its normalized status and last known data, in id order. */
  listMonitors(): MonitorView[] {
    return [...this.monitors.keys()].sort((a, b) => a - b).map((id) => this.view(id));
  }

  getMonitor(monitorId: number): MonitorView | undefined {
    return this.monitors.has(monitorId) ? this.view(monitorId) : undefined;
  }

  /** Recent heartbeats of a monitor in ascending time order, at most `limit` of the newest. */
  recentHeartbeats(monitorId: number, limit: number = MAX_RECENT_HEARTBEATS): Heartbeat[] {
    const all = this.beats.get(monitorId) ?? [];
    return all.slice(Math.max(0, all.length - limit));
  }

  /** Freshness of the data. `connected` comes from the Kuma client, which owns the socket. */
  freshness(connected: boolean): Freshness {
    if (this.lastDataAt === undefined) {
      return { stale: true, reason: connected ? 'no_data' : 'disconnected' };
    }
    const ageSeconds = Math.max(0, Math.floor((this.now() - this.lastDataAt) / 1000));
    const lastDataIso = new Date(this.lastDataAt).toISOString();
    if (!connected) return { stale: true, reason: 'disconnected', lastDataIso, ageSeconds };
    if (ageSeconds > this.staleSeconds) return { stale: true, reason: 'stale', lastDataIso, ageSeconds };
    return { stale: false, lastDataIso, ageSeconds };
  }

  private view(monitorId: number): MonitorView {
    const monitor = this.monitors.get(monitorId)!;
    const recent = this.beats.get(monitorId) ?? [];
    const lastHeartbeat = recent[recent.length - 1];
    const view: MonitorView = { ...monitor, status: this.statusOf(monitor, lastHeartbeat) };
    if (lastHeartbeat) view.lastHeartbeat = lastHeartbeat;
    const uptime = this.uptime24.get(monitorId);
    if (uptime !== undefined) view.uptime24h = uptime;
    if (this.pings.has(monitorId)) view.avgPing = this.pings.get(monitorId);
    return view;
  }

  /** Paused in Kuma wins over any heartbeat; then the last heartbeat decides. */
  private statusOf(monitor: Monitor, lastHeartbeat: Heartbeat | undefined): MonitorStatus {
    if (!monitor.active) return 'pausado';
    if (!lastHeartbeat) return 'sin_datos';
    return STATUS_NAMES[lastHeartbeat.status];
  }

  /** Inserts a heartbeat in time order, skipping duplicates, and trims to the newest MAX_RECENT_HEARTBEATS. */
  private insert(beat: Heartbeat): void {
    const list = this.beats.get(beat.monitorId) ?? [];
    const duplicate = list.some((existing) => existing.time === beat.time && existing.status === beat.status);
    if (!duplicate) {
      // Kuma times are fixed-width UTC text, so string order is time order.
      let index = list.length;
      while (index > 0 && list[index - 1].time > beat.time) index -= 1;
      list.splice(index, 0, beat);
    }
    if (list.length > MAX_RECENT_HEARTBEATS) list.splice(0, list.length - MAX_RECENT_HEARTBEATS);
    this.beats.set(beat.monitorId, list);
  }

  private forget(monitorId: number): void {
    this.beats.delete(monitorId);
    this.uptime24.delete(monitorId);
    this.pings.delete(monitorId);
  }

  private touch(): void {
    this.lastDataAt = this.now();
  }
}

