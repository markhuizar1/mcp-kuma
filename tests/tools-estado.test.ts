import { describe, expect, it } from 'vitest';
import { monitoresCaidos, estadoGeneral, saludConexion } from '../src/tools/handlers.js';
import { beat, jsonOf, load, MemorySource, monitor, textOf } from './tool-source.js';

/** 8 arriba, 1 abajo, 1 pausado, 1 recién creado (sin datos) and 1 grupo. */
function fleet(): MemorySource {
  const source = new MemorySource();
  const monitors = [
    ...Array.from({ length: 8 }, (_, i) => monitor(i + 1, `Servicio ${i + 1}`)),
    monitor(9, 'Correo', { type: 'port', hostname: 'mail.example.com', port: 587 }),
    monitor(10, 'Pausado', { active: false }),
    monitor(11, 'Nuevo'),
    monitor(20, 'Infra', { type: 'group' }),
  ];
  const beats = [
    ...Array.from({ length: 8 }, (_, i) => beat(i + 1, 1, '2026-12-18 17:09:00', { important: true })),
    beat(9, 0, '2026-12-18 17:09:30', { important: true, msg: 'connect ETIMEDOUT' }),
    beat(10, 0, '2026-12-18 17:08:00', { important: true }),
  ];
  load(source, monitors, beats);
  return source;
}

describe('kuma_estado_general', () => {
  it('counts every status, leaves groups out, and reports the data time', async () => {
    const source = fleet();

    const result = await estadoGeneral(source, {});
    const json = jsonOf(result);

    expect(json.total).toBe(11);
    expect(json.conteos).toEqual({ arriba: 8, abajo: 1, pendiente: 0, mantenimiento: 0, pausado: 1, sin_datos: 1 });
    expect(json.datos.ultimo_dato).toBeTruthy();
    expect(textOf(result)).toContain('Monitores: 11.');
  });

  it('answers zeros for an empty panel', async () => {
    const source = new MemorySource();
    source.state.monitorList([]);
    source.state.updateMonitorIntoList({ id: 1, name: 'Solo', type: 'http', active: true });

    const json = jsonOf(await estadoGeneral(source, {}));

    expect(json.total).toBe(1);
    expect(json.conteos.arriba).toBe(0);
  });
});

describe('kuma_monitores_caidos', () => {
  it('lists a down monitor with its target, the time it went down, its error and its last ping', async () => {
    const source = fleet();

    const result = await monitoresCaidos(source, {});
    const [item] = jsonOf(result).caidos;

    expect(item).toMatchObject({
      id: 9,
      nombre: 'Correo',
      tipo: 'port',
      destino: 'mail.example.com:587',
      estado: 'abajo',
      error: 'connect ETIMEDOUT',
      ping: null,
    });
    expect(item.desde.iso).toBe('2026-12-18T17:09:30.000Z');
    expect(textOf(result)).toContain('Monitores abajo o pendientes: 1.');
    expect(textOf(result)).toContain('Error: connect ETIMEDOUT');
  });

  it('uses the newest important heartbeat from Kuma when every cached beat has the same status', async () => {
    const source = fleet();
    source.kumaImportant = beat(9, 0, '2026-12-17 22:00:00', { important: true });
    // Only abajo beats are cached for monitor 9, so the change is older than the window.
    source.state.heartbeatList(9, [beat(9, 0, '2026-12-18 17:00:00'), beat(9, 0, '2026-12-18 17:05:00')], true);

    const [item] = jsonOf(await monitoresCaidos(source, {})).caidos;

    expect(source.queries).toContain('important:9');
    expect(item.desde.iso).toBe('2026-12-17T22:00:00.000Z');
    expect(item.desde_exacto).toBeUndefined();
  });

  it('answers "before" the oldest cached beat when Kuma cannot give the change', async () => {
    const source = fleet();
    source.failQueries = true;
    source.state.heartbeatList(9, [beat(9, 0, '2026-12-18 17:00:00'), beat(9, 0, '2026-12-18 17:05:00')], true);

    const result = await monitoresCaidos(source, {});
    const [item] = jsonOf(result).caidos;

    expect(item.desde_exacto).toBe(false);
    expect(item.desde.iso).toBe('2026-12-18T17:00:00.000Z');
    expect(textOf(result)).toContain('antes de ');
    expect(result.isError).toBeUndefined();
  });

  it('includes pending monitors', async () => {
    const source = new MemorySource();
    load(source, [monitor(1, 'Lento')], [beat(1, 2, '2026-12-18 17:09:00', { important: true, msg: 'timeout' })]);

    const [item] = jsonOf(await monitoresCaidos(source, {})).caidos;

    expect(item).toMatchObject({ nombre: 'Lento', estado: 'pendiente' });
  });

  it('never lists groups or paused monitors', async () => {
    const source = new MemorySource();
    load(
      source,
      [monitor(20, 'Grupo caído', { type: 'group' }), monitor(10, 'Pausado', { active: false })],
      [beat(20, 0, '2026-12-18 17:09:00'), beat(10, 0, '2026-12-18 17:09:00')],
    );

    expect(jsonOf(await monitoresCaidos(source, {})).caidos).toEqual([]);
  });

  it('says there are no down monitors, with the data time', async () => {
    const source = new MemorySource();
    load(source, [monitor(1, 'Web')], [beat(1, 1, '2026-12-18 17:09:00', { important: true })]);

    const result = await monitoresCaidos(source, {});

    expect(textOf(result)).toContain('No hay monitores caídos ni pendientes.');
    expect(textOf(result)).toContain('Hora del dato:');
    expect(jsonOf(result).caidos).toEqual([]);
  });
});

describe('kuma_salud_conexion', () => {
  it('reports the connection, the session, reconnections and the age of the last data', async () => {
    const source = fleet();
    source.setConnection({ reconnects: 0 });

    const json = jsonOf(await saludConexion(source, {}));

    expect(json).toMatchObject({
      conectado: true,
      sesion_iniciada: true,
      estado_login: 'logged_in',
      ultimo_error: null,
      reconexiones: 0,
      payloads_no_validos: 0,
    });
    expect(json.datos.ultimo_dato).toBeTruthy();
  });

  it('shows one more reconnection after Kuma restarts and the MCP reconnects by itself', async () => {
    const source = fleet();
    source.setConnection({ connected: false, loggedIn: false, loginState: 'idle', lastError: 'connect_error' });
    source.setConnection({ connected: true, loggedIn: true, loginState: 'logged_in', lastError: undefined, reconnects: 1 });

    const json = jsonOf(await saludConexion(source, {}));

    expect(json.conectado).toBe(true);
    expect(json.sesion_iniciada).toBe(true);
    expect(json.reconexiones).toBe(1);
  });

  it('reports a disconnected state with the last error code, never a message text', async () => {
    const source = fleet();
    source.setConnection({ connected: false, loggedIn: false, loginState: 'idle', lastError: 'connect_error' });

    const result = await saludConexion(source, {});

    expect(jsonOf(result)).toMatchObject({ conectado: false, ultimo_error: 'connect_error' });
    expect(textOf(result).split('\n')[0]).toMatch(/^⚠️ Datos desactualizados/);
  });
});
