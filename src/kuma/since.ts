import { logger } from '../utils/logger.js';
import type { KumaState } from './state.js';
import type { Heartbeat } from './types.js';

/**
 * How long the current status of a monitor has lasted (design decision 5).
 * - exact: the time text (Kuma UTC) of the first heartbeat with the current status.
 * - before: the change is older than anything we could read; `time` is the oldest cached heartbeat.
 * - none: there is no heartbeat for the monitor at all.
 */
export type Since =
  | { kind: 'none' }
  | { kind: 'exact'; time: string }
  | { kind: 'before'; time: string };

/** The part of KumaClient that answers "newest important heartbeat". */
export interface ImportantHeartbeatSource {
  latestImportantHeartbeat(monitorId: number): Promise<Heartbeat | undefined>;
}

/**
 * Looks backwards through the cached recent heartbeats for the last change of status. If every cached
 * heartbeat has the same status, the change happened before the window: the newest important heartbeat
 * from Kuma gives it. If that query fails or finds nothing, the answer is "before" the oldest cached beat.
 */
export async function sinceCurrentStatus(
  monitorId: number,
  state: Pick<KumaState, 'recentHeartbeats'>,
  source: ImportantHeartbeatSource,
): Promise<Since> {
  const recent = state.recentHeartbeats(monitorId);
  if (recent.length === 0) return { kind: 'none' };

  const current = recent[recent.length - 1].status;
  let start = recent.length - 1;
  while (start > 0 && recent[start - 1].status === current) start -= 1;
  if (start > 0) return { kind: 'exact', time: recent[start].time };

  try {
    const important = await source.latestImportantHeartbeat(monitorId);
    if (important) return { kind: 'exact', time: important.time };
  } catch {
    logger.warn('since: important heartbeat query failed; answering with the cached window', { monitorId });
  }
  return { kind: 'before', time: recent[0].time };
}
