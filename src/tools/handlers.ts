import { z } from 'zod';
import { sinceCurrentStatus, type Since } from '../kuma/since.js';
import { statusName, type MonitorStatus, type MonitorView } from '../kuma/state.js';
import { parseKumaTime } from '../kuma/time.js';
import type { Heartbeat } from '../kuma/types.js';
import { ESTADOS, TOOL_INPUT_SHAPES, type ToolName } from './definitions.js';
import {
  dataStamp,
  errorResult,
  invalidInput,
  normalizeText,
  percent,
  renderReply,
  timeJson,
  timeText,
  type ToolResult,
} from './format.js';
import type { KumaSource } from './source.js';

/** Heartbeats shown by kuma_detalle_monitor when the caller does not ask for a number. */
const DEFAULT_HEARTBEATS = 20;
/** Heartbeats the MCP keeps per monitor in memory; also the most kuma_detalle_monitor shows. */
const CACHED_HEARTBEATS = 100;
/** Window asked from Kuma when the cache holds fewer heartbeats than requested. */
const KUMA_WINDOW_HOURS = 24;

const EMPTY_INPUT = z.object(TOOL_INPUT_SHAPES.kuma_estado_general);
const LIST_INPUT = z.object(TOOL_INPUT_SHAPES.kuma_listar_monitores);
const DETAIL_INPUT = z.object(TOOL_INPUT_SHAPES.kuma_detalle_monitor);

/** Groups are containers, not services: they are left out of counts and of the down list. */
function services(source: KumaSource): MonitorView[] {
  return source.state.listMonitors().filter((monitor) => monitor.type !== 'group');
}

function isDown(monitor: MonitorView): boolean {
  return monitor.status === 'abajo' || monitor.status === 'pendiente';
}

function describeSince(since: Since): { text: string; json: Record<string, unknown> } {
  if (since.kind === 'none') return { text: 'sin datos', json: { desde: null } };
  const text = timeText(since.time);
  const time = timeJson(since.time);
  if (since.kind === 'exact') return { text, json: { desde: time } };
  return { text: `antes de ${text}`, json: { desde: time, desde_exacto: false } };
}

/** kuma_estado_general: totals by normalized status, groups excluded. */
export async function estadoGeneral(source: KumaSource, args: unknown): Promise<ToolResult> {
  const parsed = EMPTY_INPUT.safeParse(args ?? {});
  if (!parsed.success) return invalidInput(parsed.error);

  const stamp = dataStamp(source);
  const monitors = services(source);
  const conteos = Object.fromEntries(ESTADOS.map((estado) => [estado, 0])) as Record<MonitorStatus, number>;
  for (const monitor of monitors) conteos[monitor.status] += 1;

  const body = [
    `Monitores: ${monitors.length}.`,
    ...ESTADOS.map((estado) => `- ${estado}: ${conteos[estado]}`),
  ];
  return renderReply(stamp, source.status(), {
    body,
    json: { total: monitors.length, conteos },
  }, { requiresData: true });
}

/** kuma_monitores_caidos: monitors that are down or pending, with how long they have been in that state. */
export async function monitoresCaidos(source: KumaSource, args: unknown): Promise<ToolResult> {
  const parsed = z.object(TOOL_INPUT_SHAPES.kuma_monitores_caidos).safeParse(args ?? {});
  if (!parsed.success) return invalidInput(parsed.error);

  const stamp = dataStamp(source);
  const down = services(source).filter(isDown);
  const items: Record<string, unknown>[] = [];
  const body: string[] = [];

  for (const monitor of down) {
    const since = describeSince(await sinceCurrentStatus(monitor.id, source.state, source));
    const destino = destinationOf(monitor);
    const last = monitor.lastHeartbeat;
    items.push({
      id: monitor.id,
      nombre: monitor.name,
      tipo: monitor.type,
      destino: destino ?? null,
      estado: monitor.status,
      ...since.json,
      error: last?.msg ?? null,
      ping: last?.ping ?? null,
    });
    body.push(
      `- ${monitor.name} (${monitor.type}${destino ? `, ${destino}` : ''}): ${monitor.status} desde ${since.text}.`,
      `  Error: ${last?.msg ?? 'sin mensaje'}. Último ping: ${last?.ping !== undefined ? `${last.ping} ms` : 'sin dato'}.`,
    );
  }

  if (down.length === 0) body.push('No hay monitores caídos ni pendientes.');
  else body.unshift(`Monitores abajo o pendientes: ${down.length}.`, '');

  return renderReply(stamp, source.status(), { body, json: { caidos: items } });
}

/** kuma_listar_monitores: all monitors, optionally filtered by status and by name text. */
export async function listarMonitores(source: KumaSource, args: unknown): Promise<ToolResult> {
  const parsed = LIST_INPUT.safeParse(args ?? {});
  if (!parsed.success) return invalidInput(parsed.error);
  const { estado, texto } = parsed.data;

  const stamp = dataStamp(source);
  const needle = texto === undefined ? undefined : normalizeText(texto);
  const matches = source.state
    .listMonitors()
    .filter((monitor) => estado === undefined || monitor.status === estado)
    .filter((monitor) => needle === undefined || normalizeText(monitor.name).includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));

  const rows = matches.map((monitor) => {
    const group = groupOf(source, monitor);
    const last = monitor.lastHeartbeat;
    const uptime = monitor.uptime24h !== undefined ? percent(monitor.uptime24h) : undefined;
    return {
      json: {
        id: monitor.id,
        nombre: monitor.name,
        grupo: group ?? null,
        tipo: monitor.type,
        estado: monitor.status,
        ultima_verificacion: last ? timeJson(last.time) : null,
        uptime_24h: uptime ?? null,
      },
      line:
        `- ${monitor.name} [${monitor.status}] (${monitor.type}${group ? `, grupo ${group}` : ''}): ` +
        `${last ? `última verificación ${timeText(last.time)}` : 'sin verificaciones'}` +
        `${uptime ? `, uptime 24 h ${uptime}` : ''}.`,
    };
  });

  const body =
    rows.length === 0
      ? ['No hay monitores que coincidan con el filtro.']
      : [`Monitores: ${rows.length}.`, ...rows.map((row) => row.line)];

  return renderReply(stamp, source.status(), { body, json: { monitores: rows.map((row) => row.json) } });
}

/** kuma_detalle_monitor: one monitor by id or name, with its most recent heartbeats. */
export async function detalleMonitor(source: KumaSource, args: unknown): Promise<ToolResult> {
  const parsed = DETAIL_INPUT.safeParse(args ?? {});
  if (!parsed.success) return invalidInput(parsed.error);
  const { id, nombre, ultimos } = parsed.data;

  if ((id === undefined) === (nombre === undefined)) {
    return errorResult('Parámetros no válidos: indica el id o el nombre del monitor, pero no los dos.');
  }

  const stamp = dataStamp(source);
  const found = resolveMonitor(source, id, nombre);
  if (found.kind === 'none') {
    const query = id !== undefined ? `con id ${id}` : `con el nombre "${nombre}"`;
    return renderReply(stamp, source.status(), {
      body: [`No se encontró ningún monitor ${query}.`],
      json: { encontrado: false },
    });
  }
  if (found.kind === 'ambiguous') {
    const lista = found.matches.map((monitor) => ({ id: monitor.id, nombre: monitor.name }));
    return renderReply(stamp, source.status(), {
      body: [
        `Hay ${lista.length} monitores que coinciden con "${nombre}". Vuelve a preguntar con el id:`,
        ...lista.map((item) => `- id ${item.id}: ${item.nombre}`),
      ],
      json: { ambiguo: true, candidatos: lista },
    });
  }

  const monitor = found.monitor;
  const wanted = ultimos ?? DEFAULT_HEARTBEATS;
  const { beats, notice } = await recentBeats(source, monitor.id, wanted);
  const newestFirst = [...beats].reverse();
  const destino = destinationOf(monitor);

  const body = [
    `Monitor ${monitor.name} (id ${monitor.id}, ${monitor.type}${monitor.active ? '' : ', pausado en Kuma'}).`,
    `- Estado: ${monitor.status}`,
    `- Destino: ${destino ?? 'sin destino'}`,
    `- Grupo: ${groupOf(source, monitor) ?? 'sin grupo'}`,
    `- Uptime 24 h: ${monitor.uptime24h !== undefined ? percent(monitor.uptime24h) : 'sin dato'}`,
    `- Ping promedio: ${monitor.avgPing !== undefined && monitor.avgPing !== null ? `${monitor.avgPing} ms` : 'sin dato'}`,
    '',
    ...(notice ? [notice, ''] : []),
    `Últimos ${newestFirst.length} heartbeats (más reciente primero):`,
    ...(newestFirst.length === 0
      ? ['- Sin heartbeats.']
      : newestFirst.map((beat) => `- ${timeText(beat.time)} · ${statusName(beat.status)} · ${beat.ping !== undefined ? `${beat.ping} ms` : 'sin ping'} · ${beat.msg ?? ''}`.trimEnd())),
  ];

  return renderReply(stamp, source.status(), {
    body,
    json: {
      encontrado: true,
      monitor: {
        id: monitor.id,
        nombre: monitor.name,
        tipo: monitor.type,
        destino: destino ?? null,
        grupo: groupOf(source, monitor) ?? null,
        estado: monitor.status,
        activo: monitor.active,
        uptime_24h: monitor.uptime24h !== undefined ? percent(monitor.uptime24h) : null,
        ping_promedio: monitor.avgPing ?? null,
      },
      heartbeats: newestFirst.map((beat) => ({
        hora: timeJson(beat.time),
        estado: statusName(beat.status),
        ping: beat.ping ?? null,
        mensaje: beat.msg ?? null,
      })),
      aviso: notice ?? null,
    },
  });
}

/** kuma_salud_conexion: state of this MCP's own connection to Kuma. Shown even before any data. */
export async function saludConexion(source: KumaSource, args: unknown): Promise<ToolResult> {
  const parsed = z.object(TOOL_INPUT_SHAPES.kuma_salud_conexion).safeParse(args ?? {});
  if (!parsed.success) return invalidInput(parsed.error);

  const status = source.status();
  const stamp = dataStamp(source);
  const si = (value: boolean) => (value ? 'sí' : 'no');
  return renderReply(
    stamp,
    status,
    {
      body: [
        `- Conectado a Kuma: ${si(status.connected)}`,
        `- Sesión iniciada: ${si(status.loggedIn)}`,
        `- Estado del login: ${status.loginState}`,
        `- Último error: ${status.lastError ?? 'ninguno'}`,
        `- Reconexiones: ${status.reconnects}`,
        `- Payloads de Kuma no válidos: ${status.parseErrors}`,
      ],
      json: {
        conectado: status.connected,
        sesion_iniciada: status.loggedIn,
        estado_login: status.loginState,
        ultimo_error: status.lastError ?? null,
        reconexiones: status.reconnects,
        payloads_no_validos: status.parseErrors,
      },
    },
    { requiresData: false },
  );
}

/** Dispatch by tool name. Unknown names are errors, never a silent empty answer. */
export async function runTool(name: ToolName, args: unknown, source: KumaSource): Promise<ToolResult> {
  switch (name) {
    case 'kuma_estado_general':
      return estadoGeneral(source, args);
    case 'kuma_monitores_caidos':
      return monitoresCaidos(source, args);
    case 'kuma_listar_monitores':
      return listarMonitores(source, args);
    case 'kuma_detalle_monitor':
      return detalleMonitor(source, args);
    case 'kuma_salud_conexion':
      return saludConexion(source, args);
    default:
      return errorResult(`Herramienta desconocida: ${String(name)}`);
  }
}

/** "http" → URL; "port" → host:port; "ping" → host. Undefined when the monitor has neither. */
function destinationOf(monitor: MonitorView): string | undefined {
  if (monitor.url) return monitor.url;
  if (!monitor.hostname) return undefined;
  return monitor.port !== undefined ? `${monitor.hostname}:${monitor.port}` : monitor.hostname;
}

/** Group name of a monitor: the parent's path name, or the parent's name when there is no path. */
function groupOf(source: KumaSource, monitor: MonitorView): string | undefined {
  if (monitor.parent === undefined) return undefined;
  const parent = source.state.getMonitor(monitor.parent);
  return parent ? (parent.pathName ?? parent.name) : undefined;
}

type Resolution =
  | { kind: 'found'; monitor: MonitorView }
  | { kind: 'ambiguous'; matches: MonitorView[] }
  | { kind: 'none' };

/**
 * By id: the monitor or nothing. By name: an exact (normalized) match wins; otherwise partial matches
 * decide: one is the answer, several are ambiguous, none is not found.
 */
function resolveMonitor(source: KumaSource, id: number | undefined, nombre: string | undefined): Resolution {
  if (id !== undefined) {
    const monitor = source.state.getMonitor(id);
    return monitor ? { kind: 'found', monitor } : { kind: 'none' };
  }
  const needle = normalizeText(nombre ?? '');
  // Groups are searchable by name too: a person may ask for a group's detail.
  const all = source.state.listMonitors();
  const exact = all.filter((monitor) => normalizeText(monitor.name) === needle);
  if (exact.length === 1) return { kind: 'found', monitor: exact[0] };
  if (exact.length > 1) return { kind: 'ambiguous', matches: exact };

  const partial = all.filter((monitor) => normalizeText(monitor.name).includes(needle));
  if (partial.length === 1) return { kind: 'found', monitor: partial[0] };
  if (partial.length > 1) return { kind: 'ambiguous', matches: partial };
  return { kind: 'none' };
}

/**
 * The last `wanted` heartbeats in ascending order. The cache answers when it holds enough; otherwise
 * Kuma's last 24 h is merged with the cache (duplicates by time and status removed), so neither source
 * hides the other. If the query fails, the cache answers and the notice says so.
 */
async function recentBeats(
  source: KumaSource,
  monitorId: number,
  wanted: number,
): Promise<{ beats: Heartbeat[]; notice?: string }> {
  const cached = source.state.recentHeartbeats(monitorId, CACHED_HEARTBEATS);
  if (wanted <= cached.length) return { beats: cached.slice(cached.length - wanted) };
  try {
    const fromKuma = await source.getMonitorBeats(monitorId, KUMA_WINDOW_HOURS);
    const merged = new Map<string, Heartbeat>();
    for (const beat of [...fromKuma, ...cached]) merged.set(`${beat.time}|${beat.status}`, beat);
    const ordered = [...merged.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    return { beats: ordered.slice(Math.max(0, ordered.length - wanted)) };
  } catch {
    return {
      beats: cached,
      notice: `Aviso: no se pudo consultar Kuma; se muestran solo los ${cached.length} heartbeats que hay en caché.`,
    };
  }
}
