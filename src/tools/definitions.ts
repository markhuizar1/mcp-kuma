import { z } from 'zod';

/** Normalized monitor states. Every tool reports one of these. */
export const ESTADOS = ['arriba', 'abajo', 'pendiente', 'mantenimiento', 'pausado', 'sin_datos'] as const;

export const TOOL_NAMES = [
  'kuma_estado_general',
  'kuma_monitores_caidos',
  'kuma_listar_monitores',
  'kuma_detalle_monitor',
  'kuma_salud_conexion',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const estadoSchema = z.enum(ESTADOS, {
  error: `estado debe ser uno de: ${ESTADOS.join(', ')}`,
});

/** Input schema of each tool, as zod raw shapes (what the MCP SDK expects). */
export const TOOL_INPUT_SHAPES = {
  kuma_estado_general: {},
  kuma_monitores_caidos: {},
  kuma_listar_monitores: {
    estado: estadoSchema
      .optional()
      .describe('Solo los monitores en este estado. Uno de: ' + ESTADOS.join(', ') + '.'),
    texto: z
      .string()
      .optional()
      .describe('Solo los monitores cuyo nombre contiene este texto. No distingue mayúsculas ni acentos.'),
  },
  kuma_detalle_monitor: {
    id: z.number().int().positive().optional().describe('Id del monitor en Kuma. Indica id o nombre, no los dos.'),
    nombre: z
      .string()
      .min(1)
      .optional()
      .describe('Nombre del monitor. Si hay varios que coinciden, la respuesta los lista con su id.'),
    ultimos: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Cuántos heartbeats recientes mostrar, de 1 a 100. Por defecto 20.'),
  },
  kuma_salud_conexion: {},
} satisfies Record<ToolName, z.ZodRawShape>;

export interface ToolDefinition {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** The five read-only tools exposed over MCP. Nothing here changes Uptime Kuma. */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'kuma_estado_general',
    title: 'Estado general de Kuma',
    description:
      'Resumen del panel de Uptime Kuma de DTEC: cuántos monitores hay y cuántos están arriba, abajo, pendientes, en mantenimiento, pausados o sin datos. Los grupos no se cuentan. Responde con la hora del último dato.',
    inputSchema: TOOL_INPUT_SHAPES.kuma_estado_general,
    annotations: READ_ONLY,
  },
  {
    name: 'kuma_monitores_caidos',
    title: 'Monitores caídos',
    description:
      'Lista los monitores de Uptime Kuma que están abajo o pendientes, con nombre, tipo, destino, desde cuándo están en ese estado, último mensaje de error y último ping. Úsala para saber qué servicios fallan ahora.',
    inputSchema: TOOL_INPUT_SHAPES.kuma_monitores_caidos,
    annotations: READ_ONLY,
  },
  {
    name: 'kuma_listar_monitores',
    title: 'Listar monitores',
    description:
      'Lista todos los monitores de Uptime Kuma con nombre, grupo, tipo, estado actual, hora de la última verificación y uptime de 24 h. Acepta filtro opcional por estado y por texto en el nombre.',
    inputSchema: TOOL_INPUT_SHAPES.kuma_listar_monitores,
    annotations: READ_ONLY,
  },
  {
    name: 'kuma_detalle_monitor',
    title: 'Detalle de un monitor',
    description:
      'Muestra un monitor de Uptime Kuma buscado por id o por nombre, con sus datos y sus últimos heartbeats (por defecto 20) para ver si está intermitente. Si el nombre coincide con varios, lista sus ids.',
    inputSchema: TOOL_INPUT_SHAPES.kuma_detalle_monitor,
    annotations: READ_ONLY,
  },
  {
    name: 'kuma_salud_conexion',
    title: 'Salud de la conexión con Kuma',
    description:
      'Indica si este MCP está conectado y con sesión iniciada en Uptime Kuma, el estado del login, el último error, cuántas veces se reconectó y la antigüedad del último dato. Úsala si otras respuestas parecen desactualizadas.',
    inputSchema: TOOL_INPUT_SHAPES.kuma_salud_conexion,
    annotations: READ_ONLY,
  },
];
