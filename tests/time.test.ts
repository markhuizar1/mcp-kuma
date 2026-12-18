import { describe, expect, it } from 'vitest';
import { parseKumaTime } from '../src/kuma/time.js';

describe('parseKumaTime', () => {
  it('reads Kuma UTC text without milliseconds', () => {
    const result = parseKumaTime('2026-12-18 17:02:03');

    expect(result).toEqual({
      iso: '2026-12-18T17:02:03.000Z',
      local: '18/12/2026 11:02:03',
    });
  });

  it('reads Kuma UTC text with milliseconds', () => {
    const result = parseKumaTime('2026-12-18 17:02:03.456');

    expect(result).toEqual({
      iso: '2026-12-18T17:02:03.456Z',
      local: '18/12/2026 11:02:03',
    });
  });

  it('converts across midnight to the previous local day (Mexico City is UTC-6, no DST)', () => {
    const result = parseKumaTime('2026-12-19 03:30:00');

    expect(result?.iso).toBe('2026-12-19T03:30:00.000Z');
    expect(result?.local).toBe('18/12/2026 21:30:00');
  });

  it('returns null for text that is not Kuma time', () => {
    expect(parseKumaTime('')).toBeNull();
    expect(parseKumaTime('ayer a las 5')).toBeNull();
    expect(parseKumaTime('2026-13-45 99:00:00')).toBeNull();
  });
});
