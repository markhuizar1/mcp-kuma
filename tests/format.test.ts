import { describe, expect, it } from 'vitest';
import { beat, jsonOf, load, MemorySource, monitor, NOW, textOf } from './tool-source.js';
import { detalleMonitor, estadoGeneral } from '../src/tools/handlers.js';

const BEAT_AT = Date.parse('2026-12-18T17:09:00Z');

function freshSource(): MemorySource {
  const source = new MemorySource();
  source.setNow(BEAT_AT);
  load(source, [monitor(1, 'Web')], [beat(1, 1, '2026-12-18 17:09:00', { important: true })]);
  source.setNow(NOW);
  return source;
}

describe('response header (hora del dato)', () => {
  it('puts the data time in ISO with zone and in the Mexico City local time, with its age', async () => {
    const text = textOf(await estadoGeneral(freshSource(), {}));
    const first = text.split('\n')[0];

    expect(first).toBe(
      'Hora del dato: 2026-12-18T17:09:00.000Z (18/12/2026 11:09:00, America/Mexico_City); hace 1 minuto.',
    );
    expect(text).not.toContain('Datos desactualizados');
  });

  it('starts with an explicit warning when the connection is down and the last data is 10 minutes old', async () => {
    const source = freshSource();
    source.advanceSeconds(540); // 60 s already passed before the clock moved, so 600 s in total
    source.setConnection({ connected: false, loggedIn: false, loginState: 'idle' });

    const text = textOf(await detalleMonitor(source, { id: 1 }));

    expect(text.split('\n')[0]).toMatch(/^⚠️ Datos desactualizados: la conexión con Kuma está caída/);
    expect(text.split('\n')[0]).toContain('unos 10 minutos');
    expect(jsonOf(await estadoGeneral(source, {})).datos.desactualizado).toBe(true);
  });

  it('warns when Kuma is connected but no data has arrived for longer than KUMA_STALE_SECONDS', async () => {
    const source = freshSource();
    source.advanceSeconds(540); // 60 s already passed before the clock moved, so 600 s in total

    const text = textOf(await estadoGeneral(source, {}));

    expect(text.split('\n')[0]).toBe(
      '⚠️ Datos desactualizados: no llega ningún dato de Kuma desde hace unos 10 minutos; puede no ser actual.',
    );
  });

  it('does not warn while the data is within KUMA_STALE_SECONDS', async () => {
    const source = freshSource();
    source.advanceSeconds(120);

    const text = textOf(await estadoGeneral(source, {}));

    expect(text.split('\n')[0].startsWith('Hora del dato:')).toBe(true);
  });

  it('says there is no data yet and why, from the login state, before the first event', async () => {
    const source = new MemorySource();
    source.setConnection({ connected: true, loggedIn: false, loginState: 'login_rejected', lastError: 'login_rejected' });

    const result = await estadoGeneral(source, {});
    const text = textOf(result);

    expect(text.split('\n')[0]).toBe(
      'Todavía no hay datos de Kuma: Kuma rechazó el usuario o la contraseña del MCP; se reintentará.',
    );
    expect(jsonOf(result).datos.ultimo_dato).toBeNull();
    expect(result.isError).toBeUndefined();
  });

  it('explains 2FA, rate limits and connection failures before the first event', async () => {
    const cases: [Parameters<MemorySource['setConnection']>[0], string][] = [
      [{ loginState: 'twofa_required', lastError: 'twofa_required' }, 'la cuenta de Kuma tiene 2FA'],
      [{ loginState: 'login_rate_limited', lastError: 'login_rate_limited' }, 'Kuma limitó los intentos de login'],
      [{ connected: false, loggedIn: false, loginState: 'idle', lastError: 'connect_error' }, 'no se puede conectar con Kuma'],
    ];
    for (const [patch, expected] of cases) {
      const source = new MemorySource();
      source.setConnection({ connected: true, loggedIn: false, loginState: 'idle', ...patch });
      expect(textOf(await estadoGeneral(source, {})).split('\n')[0]).toContain(expected);
    }
  });

  it('keeps connection health visible before any data, since that is what it reports', async () => {
    const { saludConexion } = await import('../src/tools/handlers.js');
    const source = new MemorySource();
    source.setConnection({ connected: true, loggedIn: false, loginState: 'login_rejected', lastError: 'login_rejected' });

    const result = await saludConexion(source, {});

    expect(textOf(result)).toContain('Estado del login: login_rejected');
    expect(jsonOf(result).estado_login).toBe('login_rejected');
  });
});
