import { describe, expect, it } from 'vitest';
import { detalleMonitor, listarMonitores } from '../src/tools/handlers.js';
import { ESTADOS } from '../src/tools/definitions.js';
import { beat, jsonOf, load, MemorySource, monitor, textOf } from './tool-source.js';

function panel(): MemorySource {
  const source = new MemorySource();
  load(
    source,
    [
      monitor(1, 'Web'),
      monitor(2, 'Correo SMTP', { type: 'port', hostname: 'mail.example.com', port: 587, parent: 20 }),
      monitor(3, 'Correo IMAP', { type: 'port', hostname: 'mail.example.com', port: 993, parent: 20, uptime24h: undefined }),
      monitor(4, 'Pausado', { active: false }),
      monitor(20, 'Infra', { type: 'group', pathName: 'Infra' }),
    ],
    [
      beat(1, 1, '2026-12-18 17:09:00', { important: true }),
      beat(2, 0, '2026-12-18 17:09:30', { important: true, msg: 'connect ETIMEDOUT' }),
      beat(3, 1, '2026-12-18 17:09:40'),
      beat(4, 0, '2026-12-18 17:08:00'),
    ],
  );
  source.state.setUptime(1, 24, 0.9925);
  return source;
}

describe('kuma_listar_monitores', () => {
  it('lists every monitor with name, group, type, status, last check and 24 h uptime', async () => {
    const source = panel();
    source.state.setUptime(1, 24, 0.9925);

    const rows = jsonOf(await listarMonitores(source, {})).monitores;
    const web = rows.find((row: { nombre: string }) => row.nombre === 'Web');
    const smtp = rows.find((row: { nombre: string }) => row.nombre === 'Correo SMTP');

    expect(rows).toHaveLength(5);
    expect(web).toMatchObject({ estado: 'arriba', tipo: 'http', grupo: null, uptime_24h: '99.25 %' });
    expect(web.ultima_verificacion.iso).toBe('2026-12-18T17:09:00.000Z');
    expect(smtp).toMatchObject({ grupo: 'Infra', estado: 'abajo' });
  });

  it('filters by name without regard to case or accents', async () => {
    for (const texto of ['correo', 'CORREO', 'Corréo']) {
      const rows = jsonOf(await listarMonitores(panel(), { texto })).monitores;
      expect(rows.map((row: { nombre: string }) => row.nombre)).toEqual(['Correo IMAP', 'Correo SMTP']);
    }
  });

  it('filters by normalized status', async () => {
    const rows = jsonOf(await listarMonitores(panel(), { estado: 'pausado' })).monitores;
    expect(rows.map((row: { nombre: string }) => row.nombre)).toEqual(['Pausado']);
  });

  it('answers a validation error that lists the valid states when the status is unknown', async () => {
    const result = await listarMonitores(panel(), { estado: 'caido' });

    expect(result.isError).toBe(true);
    for (const estado of ESTADOS) expect(textOf(result)).toContain(estado);
  });

  it('says so when nothing matches the filter', async () => {
    const result = await listarMonitores(panel(), { texto: 'nada-asi' });
    expect(textOf(result)).toContain('No hay monitores que coincidan con el filtro.');
    expect(jsonOf(result).monitores).toEqual([]);
  });
});

describe('kuma_detalle_monitor', () => {
  it('finds a monitor by id and shows its newest heartbeats first, 20 by default', async () => {
    const source = new MemorySource();
    const beats = Array.from({ length: 25 }, (_, i) =>
      beat(1, i === 24 ? 0 : 1, `2026-12-18 16:${String(i).padStart(2, '0')}:00`, { msg: `m${i}` }),
    );
    load(source, [monitor(1, 'Web')], beats);

    const json = jsonOf(await detalleMonitor(source, { id: 1 }));

    expect(json.encontrado).toBe(true);
    expect(json.monitor.nombre).toBe('Web');
    expect(json.heartbeats).toHaveLength(20);
    expect(json.heartbeats[0].mensaje).toBe('m24');
    expect(json.heartbeats[0].estado).toBe('abajo');
  });

  it('accepts up to 100 heartbeats and rejects more', async () => {
    const source = panel();
    const accepted = await detalleMonitor(source, { id: 1, ultimos: 100 });
    expect(accepted.isError).toBeUndefined();

    const tooMany = await detalleMonitor(source, { id: 1, ultimos: 101 });
    expect(tooMany.isError).toBe(true);
  });

  it('prefers the exact name over partial matches', async () => {
    const source = new MemorySource();
    load(source, [monitor(1, 'Web'), monitor(2, 'Web interna')]);

    const json = jsonOf(await detalleMonitor(source, { nombre: 'web' }));

    expect(json.monitor.id).toBe(1);
  });

  it('lists the ids when a partial name matches more than one monitor', async () => {
    const result = await detalleMonitor(panel(), { nombre: 'correo' });
    const json = jsonOf(result);

    expect(json.ambiguo).toBe(true);
    expect(json.candidatos).toEqual([
      { id: 2, nombre: 'Correo SMTP' },
      { id: 3, nombre: 'Correo IMAP' },
    ]);
    expect(textOf(result)).toContain('- id 2: Correo SMTP');
    expect(result.isError).toBeUndefined();
  });

  it('answers "not found" without an error when there is no such id or name', async () => {
    const byId = await detalleMonitor(panel(), { id: 999 });
    const byName = await detalleMonitor(panel(), { nombre: 'Inexistente' });

    expect(textOf(byId)).toContain('No se encontró ningún monitor con id 999.');
    expect(textOf(byName)).toContain('No se encontró ningún monitor con el nombre "Inexistente".');
    expect(byId.isError).toBeUndefined();
    expect(byName.isError).toBeUndefined();
  });

  it('needs exactly one of id or name', async () => {
    expect((await detalleMonitor(panel(), {})).isError).toBe(true);
    expect((await detalleMonitor(panel(), { id: 1, nombre: 'Web' })).isError).toBe(true);
  });

  it('asks Kuma for the last 24 h when more heartbeats are wanted than the cache holds', async () => {
    const source = panel();
    source.kumaBeats = Array.from({ length: 30 }, (_, i) =>
      beat(1, 1, `2026-12-18 15:${String(i).padStart(2, '0')}:00`, { msg: `k${i}` }),
    );

    const json = jsonOf(await detalleMonitor(source, { id: 1, ultimos: 10 }));

    expect(source.queries).toContain('beats:1:24');
    // The cached beat (17:09) is newer than all of Kuma's (15:xx), so it leads the merged list.
    expect(json.heartbeats).toHaveLength(10);
    expect(json.heartbeats[0].hora.iso).toBe('2026-12-18T17:09:00.000Z');
    expect(json.heartbeats[1].mensaje).toBe('k29');
    expect(json.aviso).toBeNull();
  });

  it('falls back to the cache and says so when Kuma cannot answer the extra query', async () => {
    const source = panel();
    source.failQueries = true;

    const result = await detalleMonitor(source, { id: 1, ultimos: 10 });
    const json = jsonOf(result);

    expect(json.heartbeats).toHaveLength(1);
    expect(json.aviso).toContain('no se pudo consultar Kuma');
    expect(textOf(result)).toContain('no se pudo consultar Kuma');
    expect(result.isError).toBeUndefined();
  });

  it('keeps the cached heartbeats when Kuma answers with fewer and merges the two without duplicates', async () => {
    const source = panel();
    // Kuma's 24 h has one beat that is also in the cache (same time and status) and one older beat.
    source.kumaBeats = [beat(1, 1, '2026-12-18 17:09:00'), beat(1, 1, '2026-12-18 15:00:00', { msg: 'old' })];

    const json = jsonOf(await detalleMonitor(source, { id: 1, ultimos: 10 }));

    expect(json.heartbeats).toHaveLength(2);
    expect(json.heartbeats.map((h: { hora: { iso: string } }) => h.hora.iso)).toEqual([
      '2026-12-18T17:09:00.000Z',
      '2026-12-18T15:00:00.000Z',
    ]);
    expect(json.aviso).toBeNull();
  });

  it('does not query Kuma when the cache already has what was asked', async () => {
    const source = panel();

    await detalleMonitor(source, { id: 1, ultimos: 1 });

    expect(source.queries).toEqual([]);
  });
});
