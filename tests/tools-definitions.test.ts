import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ESTADOS, TOOL_DEFINITIONS, TOOL_NAMES, TOOL_INPUT_SHAPES } from '../src/tools/definitions.js';

describe('tool definitions', () => {
  it('lists exactly the five tools, all read-only', () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      'kuma_estado_general',
      'kuma_monitores_caidos',
      'kuma_listar_monitores',
      'kuma_detalle_monitor',
      'kuma_salud_conexion',
    ]);
    expect(TOOL_DEFINITIONS).toHaveLength(5);
    expect(TOOL_NAMES).toHaveLength(5);

    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it('describes every tool in Spanish, with a non-empty title and description', () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.title.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(40);
    }
  });

  it('accepts only the six normalized states as estado', () => {
    const schema = z.object(TOOL_INPUT_SHAPES.kuma_listar_monitores);
    for (const estado of ESTADOS) expect(schema.safeParse({ estado }).success).toBe(true);
    expect(schema.safeParse({ estado: 'caido' }).success).toBe(false);
  });

  it('bounds ultimos between 1 and 100', () => {
    const schema = z.object(TOOL_INPUT_SHAPES.kuma_detalle_monitor);
    expect(schema.safeParse({ id: 1, ultimos: 1 }).success).toBe(true);
    expect(schema.safeParse({ id: 1, ultimos: 100 }).success).toBe(true);
    expect(schema.safeParse({ id: 1, ultimos: 0 }).success).toBe(false);
    expect(schema.safeParse({ id: 1, ultimos: 101 }).success).toBe(false);
  });
});
