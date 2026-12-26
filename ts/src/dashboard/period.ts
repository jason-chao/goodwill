// The date range a dashboard page covers, the filters on it, and the query strings that reproduce both.
import type { Site } from "../core/types.ts";
import { addDays, local, validTimezone, zoned } from "../core/time.ts";
import { validDimension, type Filter, type Query } from "./query.ts";

export interface Day { y: number; m: number; d: number }

/** A site's timezone, or UTC when the stored one is not known to this runtime. */
export const zoneOf = (site: Pick<Site, "timezone">): string => (validTimezone(site.timezone) ? site.timezone : "UTC");

/** A date range as whole days in the site's timezone. */
export interface Period {
  key: string;
  label: string;
  tz: string;
  /** The first day, and the day after the last. */
  first: Day;
  after: Day;
  /** The first instant of each, in unix seconds. */
  start: number;
  end: number;
  hourly: boolean;
}

export const periodOptions: { key: string; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "yesterday", label: "Yesterday" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "90d", label: "Last 90 days" },
  { key: "12m", label: "Last 12 months" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n: number) => String(n).padStart(2, "0");

/** "2026-06-05", as a date field reads and writes it. The year always has four digits. */
export const isoDay = (l: Day): string => `${String(l.y).padStart(4, "0")}-${two(l.m)}-${two(l.d)}`;
/** "5 Jun 2026" */
export const longDate = (l: Day): string => `${l.d} ${MONTHS[l.m - 1]} ${String(l.y).padStart(4, "0")}`;
/** "Mon 15 Jun 2026" for the moment ts as clocks in tz show it. */
export function dayLabel(ts: number, tz: string): string {
  const l = local(ts, tz);
  return `${WEEKDAYS[l.weekday]} ${longDate(l)}`;
}
/** "Mon 15 Jun, 14:00" */
export function hourLabel(ts: number, tz: string): string {
  const l = local(ts, tz);
  return `${WEEKDAYS[l.weekday]} ${l.d} ${MONTHS[l.m - 1]}, ${two(l.hour)}:${two(l.minute)}`;
}
/** "14:05", or "14:05:09" with seconds. */
export function clock(ts: number, tz: string, seconds = false): string {
  const l = local(ts, tz);
  return `${two(l.hour)}:${two(l.minute)}${seconds ? ":" + two(l.second) : ""}`;
}

const midnight = (day: Day, tz: string) => zoned(day.y, day.m, day.d, 0, tz);

/** The number of calendar days from start to end. A day with a clock change is 23 or 25 hours long, hence the rounding. */
const daysBetween = (start: number, end: number) => Math.floor((end - start) / 86400 + 0.5);

function make(key: string, label: string, tz: string, first: Day, after: Day): Period {
  const start = midnight(first, tz), end = midnight(after, tz);
  return { key, label, tz, first, after, start, end, hourly: daysBetween(start, end) <= 2 };
}

// A date exactly as an <input type="date"> sends it. Years before 100 are refused: the runtime's date
// arithmetic reads them as 1900 to 1999.
function parseDate(s: string | null): Day | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  if (!m) return null;
  const y = +m[1]!, mo = +m[2]!, d = +m[3]!;
  if (y < 100 || mo < 1 || mo > 12 || d < 1) return null;
  const same = addDays(y, mo, d, 0);
  return same.m === mo && same.d === d ? { y, m: mo, d } : null;
}

const LONGEST_CUSTOM_SECONDS = 5 * 366 * 86400;

/** The period a request asks for. Anything missing or wrong gives the last seven days. now is in unix seconds. */
export function parsePeriod(q: URLSearchParams, tz: string, now: number): Period {
  const today: Day = local(now, tz);
  const day = (n: number) => addDays(today.y, today.m, today.d, n);
  const tomorrow = day(1);

  let key = q.get("period") ?? "";
  if (key === "custom") {
    const from = parseDate(q.get("from")), to = parseDate(q.get("to"));
    if (from && to) {
      const a = midnight(from, tz), b = midnight(to, tz);
      if (b >= a && b - a < LONGEST_CUSTOM_SECONDS) {
        return make("custom", `${longDate(from)} to ${longDate(to)}`, tz, from, addDays(to.y, to.m, to.d, 1));
      }
    }
    key = "";
  }
  let first: Day, after = tomorrow;
  switch (key) {
    case "today": first = day(0); break;
    case "yesterday": first = day(-1); after = day(0); break;
    case "30d": first = day(-29); break;
    case "90d": first = day(-89); break;
    // The day after the same date a year earlier.
    case "12m": first = addDays(today.y - 1, today.m, today.d, 1); break;
    default: key = "7d"; first = day(-6);
  }
  const label = periodOptions.find((o) => o.key === key)?.label ?? "";
  return make(key, label, tz, { y: first.y, m: first.m, d: first.d }, after);
}

/** The number of calendar days covered. */
export const days = (p: Period): number => daysBetween(p.start, p.end);

/** The period of the same length immediately before this one. */
export function previous(p: Period): Period {
  const first = addDays(p.first.y, p.first.m, p.first.d, -days(p));
  return { key: "", label: "", tz: p.tz, first, after: p.first, start: midnight(first, p.tz), end: p.start, hourly: p.hourly };
}

export const periodQuery = (p: Period, siteId: number, filters: Filter[]): Query => ({ siteId, from: p.start, to: p.end, filters });

/** The last day of the period. */
export const lastDay = (p: Period): Day => addDays(p.after.y, p.after.m, p.after.d, -1);

// Query strings are written the way the Go edition writes them, so a link is the same whichever edition made
// it: keys in alphabetical order, and everything but letters, digits and - _ . ~ escaped, with + for a space.
function escape(s: string): string {
  // A string cut in the middle of a character cannot be encoded; put the usual replacement mark there.
  const whole = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  return encodeURIComponent(whole)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}
export const queryEscape = escape;

/** Pairs as a query string. Values of the same key keep the order they were given in. */
export function encodeQuery(pairs: [string, string][]): string {
  return pairs
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (a.p[0] < b.p[0] ? -1 : a.p[0] > b.p[0] ? 1 : a.i - b.i))
    .map(({ p }) => `${escape(p[0])}=${escape(p[1])}`)
    .join("&");
}

/** The URL parameters that reproduce the period. */
export function periodValues(p: Period): [string, string][] {
  const v: [string, string][] = [["period", p.key]];
  if (p.key === "custom") v.push(["from", isoDay(p.first)], ["to", isoDay(lastDay(p))]);
  return v;
}

/** The filters a request asks for: f=dimension:value, once per dimension, unknown dimensions ignored. */
export function parseFilters(q: URLSearchParams): Filter[] {
  const out: Filter[] = [];
  const seen = new Set<string>();
  for (const raw of q.getAll("f")) {
    const cut = raw.indexOf(":");
    if (cut < 0) continue;
    const dim = raw.slice(0, cut), value = raw.slice(cut + 1);
    if (value === "" || !validDimension(dim) || seen.has(dim)) continue;
    seen.add(dim);
    out.push({ dim, value });
  }
  return out;
}

/**
 * The period and filters as a query string, optionally adding, replacing or (with an empty value) removing
 * the filter on one dimension.
 */
export function queryString(p: Period, filters: Filter[], dim = "", value = ""): string {
  const v = periodValues(p);
  for (const f of filters) if (f.dim !== dim) v.push(["f", `${f.dim}:${f.value}`]);
  if (dim !== "" && value !== "") v.push(["f", `${dim}:${value}`]);
  return encodeQuery(v);
}

/**
 * Explains how unique visitors add up when the period is longer than the interval over which a visitor can
 * be recognised. Empty when the period fits inside one interval.
 */
export function saltNote(site: Pick<Site, "saltInterval">, p: Period): string {
  const n = days(p);
  switch (site.saltInterval) {
    case "day": case "1d":
      return n > 1 ? "Visitors are recognised for one day at a time, so someone who returns on a later day is counted again." : "";
    case "week":
      return n > 7 ? "Visitors are recognised for one week at a time, so someone who returns in a later week is counted again." : "";
    case "month":
      return n > 28 ? "Visitors are recognised for one month at a time, so someone who returns in a later month is counted again." : "";
  }
  const every = /^[+-]?\d+d?$/.test(site.saltInterval) ? parseInt(site.saltInterval, 10) : 0;
  return every > 0 && n > every
    ? `Visitors are recognised for ${every} days at a time, so someone who returns after that is counted again.`
    : "";
}
