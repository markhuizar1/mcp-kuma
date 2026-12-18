import type { ConnectionStatus } from '../kuma/client.js';
import type { ImportantHeartbeatSource } from '../kuma/since.js';
import type { KumaState } from '../kuma/state.js';
import type { Heartbeat } from '../kuma/types.js';

/**
 * What the tools read from Kuma. KumaClient satisfies it. Tests use an in-memory double, so no tool
 * test needs a socket. Nothing here can write to Kuma.
 */
export interface KumaSource extends ImportantHeartbeatSource {
  readonly state: KumaState;
  status(): ConnectionStatus;
  getMonitorBeats(monitorId: number, hours: number): Promise<Heartbeat[]>;
}
