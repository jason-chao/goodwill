// Local time in a site's timezone, without a date library: the runtime's own timezone data is used.

const formats = new Map<string, Intl.DateTimeFormat>();
function format(tz: string) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    formats.set(tz, f);
  }
  return f;
}
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function validTimezone(tz: string): boolean {
  if (!tz) return false;
  try { format(tz); return true; } catch { return false; }
}

export interface Local { y: number; m: number; d: number; hour: number; minute: number; second: number; weekday: number }

/** The wall-clock time in tz at unix second ts. weekday: 0 is Sunday. */
export function local(ts: number, tz: string): Local {
  const p: Record<string, string> = {};
  for (const part of format(tz).formatToParts(new Date(ts * 1000))) p[part.type] = part.value;
  return { y: +p.year!, m: +p.month!, d: +p.day!, hour: +p.hour!, minute: +p.minute!, second: +p.second!, weekday: DAYS.indexOf(p.weekday!) };
}

const offset = (ts: number, tz: string) => {
  const l = local(ts, tz);
  return Date.UTC(l.y, l.m - 1, l.d, l.hour, l.minute, l.second) / 1000 - ts;
};

/** The unix second at which clocks in tz show the given date and hour. Month and day may run over (day 32, month 13). */
export function zoned(y: number, m: number, d: number, hour: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, hour) / 1000;
  const first = wall - offset(wall, tz);
  return wall - offset(first, tz);
}

/** 20260615 for 15 June 2026. */
export const dayKey = (l: { y: number; m: number; d: number }) => l.y * 10000 + l.m * 100 + l.d;

/** The calendar date n days after the given one. */
export function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number } {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const pad = (n: number) => String(n).padStart(2, "0");
export const isoDate = (l: { y: number; m: number; d: number }) => `${l.y}-${pad(l.m)}-${pad(l.d)}`;
