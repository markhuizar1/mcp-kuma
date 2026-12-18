/** Time zone used for the human-readable local time shown next to every UTC value. */
export const LOCAL_TIME_ZONE = 'America/Mexico_City';

export interface KumaTime {
  /** ISO 8601 in UTC with milliseconds, e.g. 2026-12-18T17:02:03.000Z. */
  iso: string;
  /** Local time in LOCAL_TIME_ZONE, e.g. 18/12/2026 11:02:03. */
  local: string;
}

const KUMA_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

const localFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: LOCAL_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * Reads the time text Uptime Kuma 2.x stores in heartbeats: "YYYY-MM-DD HH:mm:ss" or with ".SSS",
 * always UTC and without a zone marker. Returns null when the text is not that format or is not a real date.
 */
export function parseKumaTime(raw: string): KumaTime | null {
  const match = KUMA_TIME.exec(raw);
  if (!match) return null;

  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const millis = Number((match[7] ?? '0').padEnd(3, '0'));

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  // Date.UTC silently rolls over impossible dates (month 13, day 45); reject them by round-tripping.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }

  return { iso: date.toISOString(), local: formatLocalTime(date) };
}

/** "dd/mm/yyyy hh:mm:ss" in LOCAL_TIME_ZONE for any instant. */
export function formatLocalTime(date: Date): string {
  const parts = Object.fromEntries(localFormatter.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}
