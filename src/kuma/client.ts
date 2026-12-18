import { io, type Socket } from 'socket.io-client';
import { logger } from '../utils/logger.js';
import type { KumaState } from './state.js';
import {
  parseAck,
  parseAvgPingEvent,
  parseBeatsAck,
  parseHeartbeat,
  parseHeartbeats,
  parseLoginResponse,
  parseMonitorList,
  parseUptimeEvent,
  type Heartbeat,
} from './types.js';

/**
 * The only events this client may send to Kuma. Every other name is refused before it reaches the socket,
 * whatever the Kuma account is allowed to do. Kuma 2.5.13 answers all four with an acknowledgement.
 */
export const READ_EVENTS = Object.freeze(['login', 'loginByToken', 'getMonitorBeats', 'monitorImportantHeartbeatListPaged'] as const);
export type ReadEvent = (typeof READ_EVENTS)[number];

export function isReadEvent(event: string): event is ReadEvent {
  return (READ_EVENTS as readonly string[]).includes(event);
}

export type LoginState = 'idle' | 'logging_in' | 'logged_in' | 'login_rejected' | 'twofa_required' | 'login_error';

/** Short codes only: no Kuma message text, no credentials, no tokens. */
export type ConnectionErrorCode =
  | 'connect_error'
  | 'login_rejected'
  | 'twofa_required'
  | 'read_timeout'
  | 'not_connected'
  | 'read_rejected'
  | 'login_error';

export class KumaReadError extends Error {
  constructor(readonly code: ConnectionErrorCode) {
    super(code);
    this.name = 'KumaReadError';
  }
}

export interface KumaClientOptions {
  /** KUMA_URL, e.g. http://uptime-kuma.monitoring.svc.cluster.local:3001 */
  url: string;
  username: string;
  password: string;
  /** Cache that receives the data Kuma pushes. */
  state: KumaState;
  /** How long to wait for an acknowledgement before the read is abandoned (default 10 s). */
  ackTimeoutMs?: number;
  /** First reconnection delay (default 1 s); Socket.IO doubles it up to reconnectMaxMs, with randomness. */
  reconnectMinMs?: number;
  /** Longest reconnection delay (default 60 s). */
  reconnectMaxMs?: number;
  /** If Kuma does not send loginRequired after connecting, login starts after this delay (default 2 s). */
  loginRequiredWaitMs?: number;
}

export interface ConnectionStatus {
  connected: boolean;
  loggedIn: boolean;
  loginState: LoginState;
  lastError?: ConnectionErrorCode;
  /** Successful reconnections since start (the first connection does not count). */
  reconnects: number;
  /** Payloads from Kuma that could not be read. They are logged and skipped. */
  parseErrors: number;
}

const DEFAULTS = {
  ackTimeoutMs: 10_000,
  reconnectMinMs: 1_000,
  reconnectMaxMs: 60_000,
  loginRequiredWaitMs: 2_000,
};

/**
 * Socket.IO connection to Uptime Kuma. It logs in as the configured admin, keeps the cache filled
 * from what Kuma pushes, and reconnects on its own. Writes to Kuma are impossible through this class:
 * all outgoing traffic goes through emitRead.
 */
export class KumaClient {
  readonly state: KumaState;
  private readonly options: KumaClientOptions & typeof DEFAULTS;
  private socket?: Socket;
  private jwt?: string;
  private authInFlight?: Promise<void>;
  private authConnection = -1;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private connectionId = 0;
  private hasConnected = false;
  private isConnected = false;
  private currentLoginState: LoginState = 'idle';
  private currentError?: ConnectionErrorCode;
  private reconnectCount = 0;
  private parseErrorCount = 0;

  constructor(options: KumaClientOptions) {
    this.options = { ...DEFAULTS, ...options };
    this.state = options.state;
  }

  get connected(): boolean {
    return this.isConnected;
  }

  get loggedIn(): boolean {
    return this.isConnected && this.currentLoginState === 'logged_in';
  }

  status(): ConnectionStatus {
    return {
      connected: this.isConnected,
      loggedIn: this.loggedIn,
      loginState: this.currentLoginState,
      lastError: this.currentError,
      reconnects: this.reconnectCount,
      parseErrors: this.parseErrorCount,
    };
  }

  start(): void {
    if (this.socket) return;
    const socket = io(this.options.url, {
      transports: ['websocket'],
      autoConnect: false,
      forceNew: true,
      reconnection: true,
      reconnectionDelay: this.options.reconnectMinMs,
      reconnectionDelayMax: this.options.reconnectMaxMs,
      randomizationFactor: 0.5,
    });
    this.socket = socket;
    this.registerHandlers(socket);
    logger.info('kuma client starting');
    socket.connect();
  }

  stop(): void {
    this.connectionId += 1;
    this.clearFallback();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
    }
    this.isConnected = false;
    this.currentLoginState = 'idle';
    logger.info('kuma client stopped');
  }

  /**
   * The single gateway to Kuma. Only READ_EVENTS pass; any other name throws synchronously and nothing is sent.
   * Resolves with the acknowledgement payload, rejects with KumaReadError when the socket is down or Kuma
   * does not answer within ackTimeoutMs.
   */
  emitRead(event: string, ...args: unknown[]): Promise<unknown> {
    if (!isReadEvent(event)) {
      throw new Error(`refused: "${event}" is not a read event; this client is read-only`);
    }
    const socket = this.socket;
    if (!socket || !socket.connected) {
      return Promise.reject(new KumaReadError('not_connected'));
    }
    return new Promise((resolve, reject) => {
      socket.timeout(this.options.ackTimeoutMs).emit(event, ...args, (error: Error | null, response: unknown) => {
        if (error) reject(new KumaReadError('read_timeout'));
        else resolve(response);
      });
    });
  }

  /** getMonitorBeats: the beats of the last `hours` hours, ascending. Rejects if Kuma refuses the query. */
  async getMonitorBeats(monitorId: number, hours: number): Promise<Heartbeat[]> {
    const raw = await this.emitRead('getMonitorBeats', monitorId, hours);
    const parsed = parseBeatsAck(raw, monitorId);
    if (!parsed.ok) throw new KumaReadError('read_rejected');
    this.countParseErrors(parsed.skipped, 'getMonitorBeats');
    return parsed.beats;
  }

  /** Newest important heartbeat (a status change) of a monitor, or undefined when there is none. */
  async latestImportantHeartbeat(monitorId: number): Promise<Heartbeat | undefined> {
    const raw = await this.emitRead('monitorImportantHeartbeatListPaged', monitorId, 0, 1);
    const parsed = parseBeatsAck(raw, monitorId);
    if (!parsed.ok) throw new KumaReadError('read_rejected');
    this.countParseErrors(parsed.skipped, 'monitorImportantHeartbeatListPaged');
    let newest: Heartbeat | undefined;
    for (const beat of parsed.beats) {
      if (!newest || beat.time > newest.time) newest = beat;
    }
    return newest;
  }

  private registerHandlers(socket: Socket): void {
    socket.on('connect', () => {
      this.connectionId += 1;
      this.isConnected = true;
      if (this.hasConnected) this.reconnectCount += 1;
      this.hasConnected = true;
      logger.info('kuma connected');
      this.scheduleFallbackLogin();
    });

    socket.on('disconnect', (reason: string) => {
      this.connectionId += 1;
      this.isConnected = false;
      this.clearFallback();
      this.currentLoginState = 'idle';
      logger.warn('kuma disconnected', { reason });
    });

    socket.on('connect_error', () => {
      this.currentError = 'connect_error';
      logger.warn('kuma connection failed; retrying');
    });

    socket.on('loginRequired', () => {
      this.clearFallback();
      void this.authenticate();
    });

    // Kuma with auth disabled logs in on its own and says so instead of asking for credentials.
    socket.on('autoLogin', () => {
      this.clearFallback();
      this.setLoginState('logged_in');
    });

    socket.on('monitorList', (raw: unknown) => {
      if (!isPlainObject(raw)) return this.countParseErrors(1, 'monitorList');
      const parsed = parseMonitorList(raw);
      this.state.monitorList(parsed.monitors);
      this.countParseErrors(parsed.skipped, 'monitorList');
    });

    socket.on('updateMonitorIntoList', (raw: unknown) => {
      if (!isPlainObject(raw)) return this.countParseErrors(1, 'updateMonitorIntoList');
      const parsed = parseMonitorList(raw);
      for (const monitor of parsed.monitors) this.state.updateMonitorIntoList(monitor);
      this.countParseErrors(parsed.skipped, 'updateMonitorIntoList');
    });

    socket.on('deleteMonitorFromList', (monitorId: unknown) => {
      if (typeof monitorId !== 'number' || !Number.isInteger(monitorId)) {
        return this.countParseErrors(1, 'deleteMonitorFromList');
      }
      this.state.deleteMonitorFromList(monitorId);
    });

    socket.on('heartbeatList', (monitorId: unknown, rows: unknown, overwrite: unknown) => {
      if (typeof monitorId !== 'number' || !Number.isInteger(monitorId) || !Array.isArray(rows)) {
        return this.countParseErrors(1, 'heartbeatList');
      }
      const parsed = parseHeartbeats(rows, monitorId);
      this.state.heartbeatList(monitorId, parsed.beats, overwrite === true);
      this.countParseErrors(parsed.skipped, 'heartbeatList');
    });

    socket.on('heartbeat', (raw: unknown) => {
      const beat = parseHeartbeat(raw);
      if (!beat) return this.countParseErrors(1, 'heartbeat');
      this.state.heartbeat(beat);
    });

    socket.on('uptime', (...args: unknown[]) => {
      const parsed = parseUptimeEvent(args);
      if (!parsed) return this.countParseErrors(1, 'uptime');
      this.state.setUptime(parsed.monitorId, parsed.period, parsed.fraction);
    });

    socket.on('avgPing', (...args: unknown[]) => {
      const parsed = parseAvgPingEvent(args);
      if (!parsed) return this.countParseErrors(1, 'avgPing');
      this.state.setAvgPing(parsed.monitorId, parsed.avgPing);
    });
  }

  /** One login at a time per connection: a pending attempt on a dead socket must not block the new one. */
  private authenticate(): Promise<void> {
    if (this.authInFlight && this.authConnection === this.connectionId) return this.authInFlight;
    const connection = this.connectionId;
    const run: Promise<void> = this.runAuthentication(connection).finally(() => {
      if (this.authInFlight === run) this.authInFlight = undefined;
    });
    this.authInFlight = run;
    this.authConnection = connection;
    return run;
  }

  /**
   * Token first, then password. An answer that arrives after the connection changed is ignored, so a
   * late reply from a dead socket cannot overwrite the state of the current one.
   */
  private async runAuthentication(connection: number): Promise<void> {
    this.setLoginState('logging_in');
    try {
      if (this.jwt) {
        const ack = parseAck(await this.emitRead('loginByToken', this.jwt));
        if (connection !== this.connectionId) return;
        if (ack.ok) {
          this.setLoginState('logged_in');
          return;
        }
        this.jwt = undefined;
      }

      const result = parseLoginResponse(
        await this.emitRead('login', { username: this.options.username, password: this.options.password }),
      );
      if (connection !== this.connectionId) return;
      if (result.kind === 'ok') {
        this.jwt = result.token;
        this.setLoginState('logged_in');
      } else if (result.kind === 'tokenRequired') {
        this.setLoginState('twofa_required', 'twofa_required');
      } else {
        this.setLoginState('login_rejected', 'login_rejected');
      }
    } catch (error) {
      if (connection !== this.connectionId) return;
      const code = error instanceof KumaReadError ? error.code : 'login_error';
      this.setLoginState('login_error', code);
    }
  }

  private setLoginState(state: LoginState, error?: ConnectionErrorCode): void {
    this.currentLoginState = state;
    if (state === 'logged_in') this.currentError = undefined;
    else if (error) this.currentError = error;
    logger.info('kuma login state', { state, error });
  }

  private scheduleFallbackLogin(): void {
    this.clearFallback();
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      void this.authenticate();
    }, this.options.loginRequiredWaitMs);
  }

  private clearFallback(): void {
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }

  private countParseErrors(count: number, event: string): void {
    if (count <= 0) return;
    this.parseErrorCount += count;
    logger.warn('kuma payload not understood; skipped', { event, count });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
