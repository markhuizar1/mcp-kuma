import type { ZodError } from 'zod';
import type { ConnectionStatus } from '../kuma/client.js';
import type { FreshnessReason } from '../kuma/state.js';
import { formatLocalTime, LOCAL_TIME_ZONE, parseKumaTime } from '../kuma/time.js';
import type { KumaSource } from './source.js';

export interface TextContent {
  type: 'text';
  text: string;
}

// A type alias, not an interface: the MCP SDK needs an implicit index signature on the callback result.
export type ToolResult = {
  content: TextContent[];
  isError?: boolean;
};

/** Freshness of the data behind one response. */
export interface DataStamp {
  hasData: boolean;
  stale: boolean;
  reason?: FreshnessReason;
  /** ISO 8601 in UTC, e.g. 2026-12-18T17:02:03.000Z. */
  lastDataIso?: string;
  /** Same instant in LOCAL_TIME_ZONE, "dd/mm/yyyy hh:mm:ss". */
  localTime?: string;
  ageMinutes?: number;
}

export interface ReplyParts {
  body: string[];
  json: Record<string, unknown>;
}

export interface ReplyOptions {
  /** When false, the body is shown even without data (used by the connection tool). Default true. */
  requiresData?: boolean;
}

export function dataStamp(source: KumaSource): DataStamp {
  const fresh = source.state.freshness(source.status().connected);
  if (fresh.lastDataIso === undefined) return { hasData: false, stale: true, reason: fresh.reason };
  return {
    hasData: true,
    stale: fresh.stale,
    reason: fresh.reason,
    lastDataIso: fresh.lastDataIso,
    localTime: formatLocalTime(new Date(fresh.lastDataIso)),
    ageMinutes: Math.floor((fresh.ageSeconds ?? 0) / 60),
  };
}

/** Why there is no data yet, from the state of the connection. Short Spanish sentence, no secrets. */
export function noDataReason(status: ConnectionStatus): string {
  if (status.loginState === 'login_rejected') return 'Kuma rechazó el usuario o la contraseña del MCP; se reintentará.';
  if (status.loginState === 'login_rate_limited') return 'Kuma limitó los intentos de login; se reintentará más tarde.';
  if (status.loginState === 'twofa_required') return 'la cuenta de Kuma tiene 2FA, que este MCP no admite.';
  if (status.loginState === 'login_error') return 'el login con Kuma falló; se reintentará.';
  if (status.lastError === 'connect_error') return 'no se puede conectar con Kuma; se reintentará.';
  if (!status.connected) return 'todavía no hay conexión con Kuma.';
  if (status.loggedIn) return 'la sesión está iniciada, pero Kuma aún no envía datos.';
  return 'iniciando sesión en Kuma.';
}

/** Normalizes text for comparisons: no accents, no case. "Corréo" and "correo" match. */
export function normalizeText(value: string): string {
  return value.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().trim();
}

/** Kuma time text (UTC, no zone marker) as {iso, local}; the raw text when it is not a valid Kuma time. */
export function timeJson(raw: string): { iso: string; local: string } | { raw: string } {
  const parsed = parseKumaTime(raw);
  return parsed ? { iso: parsed.iso, local: `${parsed.local} ${LOCAL_TIME_ZONE}` } : { raw };
}

/** Kuma time text as shown in Markdown: "dd/mm/yyyy hh:mm:ss (ISO)". */
export function timeText(raw: string): string {
  const parsed = parseKumaTime(raw);
  return parsed ? `${parsed.local} (${parsed.iso})` : raw;
}

export function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(2)} %`;
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Lists every issue message, so a bad input says exactly what to change. */
export function invalidInput(error: ZodError): ToolResult {
  return errorResult(`Parámetros no válidos: ${error.issues.map((issue) => issue.message).join('; ')}`);
}

function minutesText(minutes: number): string {
  return `${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`;
}

function staleWarning(stamp: DataStamp): string {
  const age = minutesText(stamp.ageMinutes ?? 0);
  if (stamp.reason === 'disconnected') {
    return `⚠️ Datos desactualizados: la conexión con Kuma está caída. El último dato tiene unos ${age} y puede no ser actual.`;
  }
  return `⚠️ Datos desactualizados: no llega ningún dato de Kuma desde hace unos ${age}; puede no ser actual.`;
}

function headerLine(stamp: DataStamp): string {
  return `Hora del dato: ${stamp.lastDataIso} (${stamp.localTime}, ${LOCAL_TIME_ZONE}); hace ${minutesText(stamp.ageMinutes ?? 0)}.`;
}

function dataJson(stamp: DataStamp): Record<string, unknown> {
  return {
    ultimo_dato: stamp.lastDataIso ?? null,
    hora_local: stamp.localTime ? `${stamp.localTime} ${LOCAL_TIME_ZONE}` : null,
    antiguedad_min: stamp.ageMinutes ?? null,
    desactualizado: stamp.stale,
    motivo_desactualizado: stamp.reason ?? null,
  };
}

/**
 * The shape of every tool response: a stale warning first when the data is old, then the data time,
 * then the Markdown body, then a JSON block with the same facts in structured form.
 */
export function renderReply(
  stamp: DataStamp,
  status: ConnectionStatus,
  parts: ReplyParts,
  options: ReplyOptions = {},
): ToolResult {
  const requiresData = options.requiresData ?? true;
  const lines: string[] = [];
  if (!stamp.hasData) {
    lines.push(`Todavía no hay datos de Kuma: ${noDataReason(status)}`);
  } else {
    if (stamp.stale) lines.push(staleWarning(stamp));
    lines.push(headerLine(stamp));
  }

  const showParts = stamp.hasData || !requiresData;
  if (showParts) lines.push('', ...parts.body);

  const json = { datos: dataJson(stamp), ...(showParts ? parts.json : {}) };
  lines.push('', '```json', JSON.stringify(json, null, 2), '```');
  return { content: [{ type: 'text', text: lines.join('\n') }] };
}
