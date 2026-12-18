import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server, type Socket } from 'socket.io';

/**
 * Fake Uptime Kuma 2.5.13 over Socket.IO 4.8, for tests only.
 *
 * It reproduces the events of the protocol table in design.md: the login flow (ok, rejected, 2FA),
 * loginByToken, the data pushed after login (monitorList, heartbeatList, uptime, avgPing), the live
 * events (heartbeat, updateMonitorIntoList, deleteMonitorFromList) and the two read queries
 * (getMonitorBeats, monitorImportantHeartbeatListPaged). Every event a client sends is recorded in
 * `received`, whether or not the fake has a handler for it, so tests can check what reached Kuma.
 *
 * Simplifications: getMonitorBeats ignores the period and returns every stored beat in ascending order;
 * monitorImportantHeartbeatListPaged returns important beats newest first, as Kuma does.
 */

export interface ReceivedEvent {
  event: string;
  args: unknown[];
}

export type FakeLoginMode = 'ok' | 'reject' | 'twofa' | 'ratelimit';

export type RawMonitor = { id: number; name: string; type: string; active: number | boolean; [key: string]: unknown };
export type RawBeat = { status: number; time: string; important?: number | boolean; msg?: string; ping?: number; [key: string]: unknown };

export interface FakeKumaOptions {
  username?: string;
  password?: string;
  /** JWT returned by a successful login. Random per login when unset; tests that look for leaks pass a known value. */
  jwt?: string;
}

export class FakeKuma {
  /** Every event received from clients, in arrival order. */
  readonly received: ReceivedEvent[] = [];
  readonly username: string;
  readonly password: string;
  /**
   * How the login event answers. "reject" answers a wrong password, "twofa" asks for a 2FA code,
   * "ratelimit" answers with the text of Kuma's login rate limiter.
   */
  loginMode: FakeLoginMode = 'ok';
  /** When true, the login event never calls back, so the client's ack timeout is what ends it. */
  silentLogin = false;
  /** When true, the read queries answer {ok: false}. */
  failReads = false;
  /** When true, the read queries never call back, so the client's ack timeout is what ends them. */
  silentReads = false;

  private monitors = new Map<number, RawMonitor>();
  private beats = new Map<number, RawBeat[]>();
  private uptime24 = new Map<number, number>();
  private pings = new Map<number, number | null>();
  private validTokens = new Set<string>();
  private readonly fixedJwt?: string;
  private authenticated = new WeakSet<Socket>();
  private sockets = new Set<Socket>();
  private port = 0;
  private io?: Server;
  private http?: HttpServer;

  constructor(options: FakeKumaOptions = {}) {
    this.username = options.username ?? 'admin';
    this.password = options.password ?? 'test-password';
    this.fixedJwt = options.jwt;
  }

  /** Base URL of the fake, e.g. http://127.0.0.1:41234. Stable across restart(). */
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get clientCount(): number {
    return this.sockets.size;
  }

  async start(): Promise<void> {
    const http = createServer();
    const io = new Server(http);
    io.on('connection', (socket) => this.onConnection(socket));
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(this.port, '127.0.0.1', () => resolve());
    });
    this.port = (http.address() as AddressInfo).port;
    this.http = http;
    this.io = io;
  }

  async stop(): Promise<void> {
    // io.close() drops the transports the way a restarting Kuma does ("transport close"), which lets
    // clients reconnect on their own. Disconnecting sockets one by one would send "io server disconnect",
    // which Socket.IO never retries.
    this.sockets.clear();
    const io = this.io;
    this.io = undefined;
    this.http = undefined;
    if (io) {
      await new Promise<void>((resolve) => io.close(() => resolve()));
    }
  }

  /** Simulates Kuma restarting: same port, sessions (JWTs) stay valid, open sockets are dropped. */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Makes every JWT issued so far invalid, as after a password change. */
  invalidateTokens(): void {
    this.validTokens.clear();
  }

  /** Replaces the monitor list (what the next login sends). */
  setMonitors(monitors: RawMonitor[]): void {
    this.monitors = new Map(monitors.map((monitor) => [monitor.id, monitor]));
  }

  /** Stores the beats of a monitor in ascending time order (what the next login sends). */
  setBeats(monitorId: number, beats: RawBeat[]): void {
    this.beats.set(monitorId, [...beats].sort((a, b) => a.time.localeCompare(b.time)));
  }

  setUptime24(monitorId: number, fraction: number): void {
    this.uptime24.set(monitorId, fraction);
  }

  setAvgPing(monitorId: number, ping: number | null): void {
    this.pings.set(monitorId, ping);
  }

  /** Live check result: stored, then pushed as "heartbeat" to logged-in clients. */
  pushHeartbeat(beat: RawBeat & { monitorID: number }): void {
    const list = [...(this.beats.get(beat.monitorID) ?? []), beat].sort((a, b) => a.time.localeCompare(b.time));
    this.beats.set(beat.monitorID, list);
    this.emitToLoggedIn('heartbeat', beat);
  }

  /** Adds or changes one monitor on logged-in clients (updateMonitorIntoList carries an object keyed by id). */
  pushMonitorUpdate(monitor: RawMonitor): void {
    this.monitors.set(monitor.id, monitor);
    this.emitToLoggedIn('updateMonitorIntoList', { [monitor.id]: monitor });
  }

  /** Removes a monitor from Kuma and from logged-in clients. */
  pushMonitorDelete(monitorId: number): void {
    this.monitors.delete(monitorId);
    this.beats.delete(monitorId);
    this.emitToLoggedIn('deleteMonitorFromList', monitorId);
  }

  /** Sends any event to logged-in clients, for payloads the tests need to make invalid on purpose. */
  emitToLoggedIn(event: string, ...args: unknown[]): void {
    for (const socket of this.sockets) {
      if (this.authenticated.has(socket)) socket.emit(event, ...args);
    }
  }

  private onConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.onAny((event: string, ...args: unknown[]) => {
      this.received.push({ event, args });
    });
    socket.on('disconnect', () => {
      this.sockets.delete(socket);
    });

    socket.on('login', (data: unknown, callback: unknown) => {
      if (typeof callback !== 'function' || this.silentLogin) return;
      const reply = callback as (response: unknown) => void;
      const credentials = (data ?? {}) as { username?: unknown; password?: unknown };
      if (this.loginMode === 'twofa') {
        reply({ tokenRequired: true });
        return;
      }
      if (this.loginMode === 'ratelimit') {
        reply({ ok: false, msg: 'Too frequently, try again later.' });
        return;
      }
      if (this.loginMode === 'reject' || credentials.username !== this.username || credentials.password !== this.password) {
        reply({ ok: false, msg: 'authIncorrectCreds', msgi18n: true });
        return;
      }
      const token = this.fixedJwt ?? `jwt-${randomUUID()}`;
      this.validTokens.add(token);
      this.afterLogin(socket);
      reply({ ok: true, token });
    });

    socket.on('loginByToken', (token: unknown, callback: unknown) => {
      if (typeof callback !== 'function') return;
      const reply = callback as (response: unknown) => void;
      if (typeof token === 'string' && this.validTokens.has(token)) {
        this.afterLogin(socket);
        reply({ ok: true });
      } else {
        reply({ ok: false, msg: 'authInvalidToken', msgi18n: true });
      }
    });

    socket.on('getMonitorBeats', (monitorId: unknown, _period: unknown, callback: unknown) => {
      if (typeof callback !== 'function' || this.silentReads) return;
      const reply = callback as (response: unknown) => void;
      if (!this.authenticated.has(socket) || this.failReads) {
        reply({ ok: false, msg: 'fakeReadFailed' });
        return;
      }
      reply({ ok: true, data: this.beats.get(monitorId as number) ?? [] });
    });

    socket.on('monitorImportantHeartbeatListPaged', (monitorId: unknown, offset: unknown, count: unknown, callback: unknown) => {
      if (typeof callback !== 'function' || this.silentReads) return;
      const reply = callback as (response: unknown) => void;
      if (!this.authenticated.has(socket) || this.failReads) {
        reply({ ok: false, msg: 'fakeReadFailed' });
        return;
      }
      const important = (this.beats.get(monitorId as number) ?? [])
        .filter((beat) => beat.important === 1 || beat.important === true)
        .sort((a, b) => b.time.localeCompare(a.time));
      const start = Number(offset);
      reply({ ok: true, data: important.slice(start, start + Number(count)) });
    });

    socket.emit('loginRequired');
  }

  /** What Kuma pushes after a successful login, in the order of afterLogin in server.js. */
  private afterLogin(socket: Socket): void {
    this.authenticated.add(socket);
    const list: Record<number, RawMonitor> = {};
    for (const [id, monitor] of this.monitors) list[id] = monitor;
    socket.emit('monitorList', list);
    for (const id of this.monitors.keys()) {
      socket.emit('heartbeatList', id, this.beats.get(id) ?? [], false);
      const uptime = this.uptime24.get(id);
      if (uptime !== undefined) socket.emit('uptime', id, 24, uptime);
      if (this.pings.has(id)) socket.emit('avgPing', id, this.pings.get(id));
    }
  }
}
