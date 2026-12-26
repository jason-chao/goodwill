// What each part of a page shows, worked out from the queries: the breakdown panels, the headline tiles,
// the chart, the realtime view and the list of sites. views.ts turns these into markup.
import { KIND, type Db, type Site } from "../core/types.ts";
import { addDays, dayKey, local, zoned } from "../core/time.ts";
import { avgDuration, bounceRate, NONE, realtime, rightNow, stats, type Bucket, type Filter, type Measures, type Stats } from "./query.ts";
import {
  bucketOf, clock, days, monthLabel, monthName, parsePeriod, periodQuery, previous, queryEscape, rangeText, running, saltNote, shortDate, viewQuery, weekDate, zoneOf,
  type Day, type Measure, type Period, type View,
} from "./period.ts";
import { planSummary, readBreakdown, readDailyViews, type Plan } from "./summary.ts";
import { fixed, formatDuration, formatInt } from "./format.ts";

export const PANEL_LIMIT = 10;

/** The credit a source of location data asks for. Shown beside location data only. */
export type Credit = { text: string; url: string };

export { zoneOf };

export interface TabDef { dim: string; label: string }
/** One panel of breakdowns on the site page. */
export interface CardDef { id: string; title: string; tabs: TabDef[] }

export const cardDefs: CardDef[] = [
  { id: "pages", title: "Pages", tabs: [{ dim: "path", label: "Pages" }, { dim: "entry", label: "Entry pages" }] },
  { id: "sources", title: "Sources", tabs: [{ dim: "referrer", label: "Referrers" }, { dim: "channel", label: "Channels" },
    { dim: "utm_source", label: "UTM source" }, { dim: "utm_medium", label: "UTM medium" }, { dim: "utm_campaign", label: "UTM campaign" }] },
  { id: "locations", title: "Locations", tabs: [{ dim: "country", label: "Countries" }, { dim: "region", label: "Regions" }, { dim: "city", label: "Cities" },
    { dim: "timezone", label: "Timezones" }] },
  { id: "tech", title: "Technology", tabs: [{ dim: "browser", label: "Browsers" }, { dim: "os", label: "Operating systems" },
    { dim: "device", label: "Devices" }, { dim: "screen", label: "Screens" }, { dim: "lang", label: "Languages" }] },
  { id: "network", title: "Network", tabs: [{ dim: "network", label: "Operators" }, { dim: "http", label: "HTTP" }, { dim: "tls", label: "TLS" },
    { dim: "colo", label: "Data centres" }] },
  { id: "events", title: "Events", tabs: [{ dim: "event", label: "Events" }] },
];

function cardOf(dim: string): { card: CardDef; tab: TabDef } {
  for (const card of cardDefs) for (const tab of card.tabs) if (tab.dim === dim) return { card, tab };
  // host and tag can be filtered on but have no panel of their own.
  return { card: { id: dim, title: dimLabel(dim), tabs: [] }, tab: { dim, label: dimLabel(dim) } };
}

const dimLabels = new Map(Object.entries({
  path: "Page", entry: "Entry page", host: "Host", referrer: "Referrer", channel: "Channel", event: "Event",
  utm_source: "UTM source", utm_medium: "UTM medium", utm_campaign: "UTM campaign",
  country: "Country", region: "Region", city: "City", browser: "Browser",
  os: "Operating system", device: "Device", screen: "Screen", lang: "Language", tag: "Tag",
  timezone: "Timezone", network: "Network", http: "HTTP", tls: "TLS", colo: "Data centre",
}));
export const dimLabel = (dim: string): string => dimLabels.get(dim) ?? "";

// Maps, not plain objects: the values looked up here were sent by visitors' browsers.
const valueLabels = new Map<string, Map<string, string>>([
  ["screen", new Map(Object.entries({
    xs: "Extra small (under 480 px)", sm: "Small (480 to 767 px)", md: "Medium (768 to 1023 px)",
    lg: "Large (1024 to 1279 px)", xl: "Extra large (1280 to 1535 px)", "2xl": "Widest (1536 px and up)",
  }))],
  ["channel", new Map(Object.entries({
    direct: "Direct", search: "Search", social: "Social", referral: "Other sites", email: "Email",
    paid: "Paid", ai: "AI assistants", campaign: "Campaign",
  }))],
  ["device", new Map(Object.entries({ desktop: "Desktop", mobile: "Phone", tablet: "Tablet", tv: "TV" }))],
]);

let regions: { long: Intl.DisplayNames; short: Intl.DisplayNames } | null | undefined;
/** "United Kingdom" for "GB". Country codes are stored; the names are the runtime's own. */
export function countryName(code: string): string {
  if (regions === undefined) {
    try { regions = { long: new Intl.DisplayNames(["en-GB"], { type: "region" }), short: new Intl.DisplayNames(["en-GB"], { type: "region", style: "short" }) }; } catch { regions = null; }
  }
  if (!/^[A-Za-z]{2}$/.test(code) || !regions) return code;
  try {
    const name = regions.long.of(code.toUpperCase()) ?? code;
    // Two places carry a long formal suffix that a table row has no room for; their short names are the everyday ones.
    return name.endsWith(" SAR China") ? regions.short.of(code.toUpperCase()) ?? name : name;
  } catch { return code; }
}

/** A stored value as people read it: the name of a country, the words for a channel or a screen size, "Unknown" for none. */
export function valueLabel(dim: string, value: string): string {
  if (value === "" || value === NONE) return "Unknown";
  if (dim === "country") return countryName(value);
  return valueLabels.get(dim)?.get(value) ?? value;
}

export interface TabView { label: string; url: string; active: boolean }

export interface PanelRow {
  label: string;
  visitors: number;
  count: number;
  /** Width of the bar: percent of the row with the most visitors. */
  pct: number;
  /** Where choosing the row leads: the page filtered by it, or with that filter taken off when it is the one in force. */
  url: string;
  /** Whether this row is the filter in force. */
  chosen: boolean;
  /** For events: the fragment with the event's properties, and the whole page with them open. */
  propsUrl: string;
  propsPage: string;
  propsOpen: boolean;
}

/** One breakdown: the tabs of its panel and the rows of the selected tab. */
export interface PanelView {
  cardId: string;
  title: string;
  tabs: TabView[];
  header: string;
  /** Empty hides the second number. */
  countHeader: string;
  rows: PanelRow[];
  moreUrl: string;
  moreLabel: string;
  credit?: Credit;
}

/** plan says which days can be read from the daily summaries; null reads everything from the events. */
export async function buildPanel(db: Db, site: Site, view: View, dim: string, limit: number, credit?: Credit, plan: Plan | null = null): Promise<PanelView> {
  const { p, filters } = view;
  const { card, tab } = cardOf(dim);
  // One more than is shown, to know whether there are more.
  let rows = await readBreakdown(db, periodQuery(p, site.id, filters), dim, limit + 1, plan);
  const base = `/sites/${site.id}`;
  const qs = viewQuery(view);
  const pv: PanelView = {
    cardId: card.id, title: card.title, header: dimLabel(dim), countHeader: "", rows: [], moreUrl: "", moreLabel: "",
    tabs: card.tabs.map((t) => ({ label: t.label, url: `${base}/panel?dim=${t.dim}&${qs}`, active: t.dim === dim })),
  };
  if (dim === "path") pv.countHeader = "Views";
  if (dim === "entry") pv.countHeader = "Visits";
  if (dim === "event") pv.countHeader = "Events";
  if (rows.length > limit) {
    rows = rows.slice(0, limit);
    pv.moreUrl = `${base}/panel?dim=${dim}&all=1&${qs}`;
    pv.moreLabel = `Show all ${tab.label.toLowerCase()}`;
  }
  // Choosing an entry page narrows the page to that path.
  const filterDim = dim === "entry" ? "path" : dim;
  const inForce = filters.find((f) => f.dim === filterDim)?.value;
  const top = Math.max(0, ...rows.map((r) => r.visitors));
  // The timezone shares the panel but is not looked up in that data: it comes from the host or a sender.
  if (card.id === "locations" && dim !== "timezone" && rows.length > 0 && credit?.text) pv.credit = credit;
  for (const r of rows) {
    const value = r.value === "" ? NONE : r.value;
    const chosen = inForce === value;
    const row: PanelRow = {
      label: valueLabel(dim, r.value), visitors: r.visitors, count: r.count, pct: top > 0 ? (r.visitors / top) * 100 : 0, chosen,
      url: `${base}?${viewQuery(view, { dim: filterDim, value: chosen ? "" : value })}`, propsUrl: "", propsPage: "", propsOpen: false,
    };
    if (dim === "event") {
      row.propsUrl = `${base}/event?name=${queryEscape(r.value)}&${viewQuery(view, { event: "" })}`;
      row.propsPage = `${base}?${viewQuery(view, { event: r.value })}#p-props`;
      row.propsOpen = view.event === r.value;
    }
    pv.rows.push(row);
  }
  return pv;
}

/** One filter in force, named as the tables name things. */
export interface Chip { label: string; /** The value alone, for naming the link that removes it. */ name: string; removeUrl: string }
export function chips(site: Site, view: View): Chip[] {
  return view.filters.map((f) => ({
    label: `${dimLabel(f.dim)}: ${valueLabel(f.dim, f.value)}`, name: valueLabel(f.dim, f.value),
    removeUrl: `/sites/${site.id}?${viewQuery(view, { dim: f.dim, value: "" })}`,
  }));
}

// ---- Headline tiles ----

const MEASURE: Record<Measure, { label: string; unit: string; colour: "blue" | "ink" | "red" | "mid" }> = {
  visitors: { label: "Visitors", unit: "visitors", colour: "blue" },
  visits: { label: "Visits", unit: "visits", colour: "ink" },
  views: { label: "Page views", unit: "page views", colour: "red" },
  bounce: { label: "Bounce rate", unit: "bounce rate", colour: "mid" },
  duration: { label: "Visit duration", unit: "visit duration", colour: "mid" },
};

/** The value of a measure for some stretch of time, as a plain number: a count, a percentage, or seconds. */
function measureOf(m: Measure, s: Stats): number {
  switch (m) {
    case "visitors": return s.visitors;
    case "visits": return s.visits;
    case "views": return s.views;
    case "bounce": return Math.round(bounceRate(s) * 100);
    case "duration": return Math.round(avgDuration(s));
  }
}
export function showMeasure(m: Measure, v: number): string {
  return m === "bounce" ? `${v}%` : m === "duration" ? formatDuration(v) : formatInt(v);
}

/** One headline number with its change from the previous period. */
export interface Tile {
  key: Measure;
  label: string;
  value: string;
  colour: "blue" | "ink" | "red" | "neutral";
  /** "up 27%", "down 1 point", "no change", or "" when there is nothing to compare with. */
  change: string;
  dir: "up" | "down" | "flat";
  /** Said beside the change where the direction alone would mislead: more bounces are worse, longer visits better. */
  verdict: "" | "worse" | "better";
  url: string;
  chosen: boolean;
}

export function delta(cur: number, prev: number, upIsGood: boolean): { delta: string; dir: "up" | "down" | "flat"; good: boolean } {
  if (prev === 0) return { delta: "", dir: "flat", good: true };
  const change = ((cur - prev) / prev) * 100;
  if (change >= 0.5) return { delta: fixed(change, 0) + "%", dir: "up", good: upIsGood };
  if (change <= -0.5) return { delta: fixed(-change, 0) + "%", dir: "down", good: !upIsGood };
  return { delta: "0%", dir: "flat", good: true };
}

/**
 * The change in the bounce rate, in percentage points: from 40% to 41% is "up 1 point", not "up 2%",
 * which would be a percentage of a percentage.
 */
export function pointsChange(cur: Stats, prev: Stats): { change: string; dir: "up" | "down" | "flat" } {
  if (prev.visits === 0) return { change: "", dir: "flat" };
  const points = Math.round(bounceRate(cur) * 100) - Math.round(bounceRate(prev) * 100);
  if (points === 0) return { change: "no change", dir: "flat" };
  const n = Math.abs(points);
  return { change: `${points > 0 ? "up" : "down"} ${n} ${n === 1 ? "point" : "points"}`, dir: points > 0 ? "up" : "down" };
}

export function tiles(site: Site, view: View, cur: Stats, prev: Stats): Tile[] {
  const base = `/sites/${site.id}`;
  const mk = (key: Measure, colour: Tile["colour"], c: number, p: number, verdicts: boolean, upIsGood: boolean): Tile => {
    let change: string, dir: Tile["dir"];
    if (key === "bounce") ({ change, dir } = pointsChange(cur, prev));
    else {
      const d = delta(c, p, upIsGood);
      dir = d.dir;
      change = d.delta === "" ? "" : d.dir === "flat" ? "no change" : `${d.dir} ${d.delta}`;
    }
    const verdict = !verdicts || dir === "flat" ? "" : (dir === "up") === upIsGood ? "better" : "worse";
    return {
      key, label: MEASURE[key].label, value: showMeasure(key, measureOf(key, cur)), colour, change, dir, verdict,
      url: `${base}?${viewQuery(view, { measure: key })}`, chosen: view.measure === key,
    };
  };
  return [
    mk("visitors", "blue", cur.visitors, prev.visitors, false, true),
    mk("visits", "ink", cur.visits, prev.visits, false, true),
    mk("views", "red", cur.views, prev.views, false, true),
    mk("bounce", "neutral", bounceRate(cur), bounceRate(prev), true, false),
    mk("duration", "neutral", avgDuration(cur), avgDuration(prev), true, true),
  ];
}

/** "30 days", "day": the length of a period in words. */
const span = (p: Period) => (days(p) > 1 ? `${days(p)} days` : "day");

/**
 * The line under the tiles: what the changes are measured against, and how visitors add up over a period
 * longer than they are recognised for. `until` is where the previous period was cut for a running one.
 */
export function compareNote(site: Site, p: Period, now: number): string {
  let note: string;
  if (!running(p, now)) note = `Changes are against the ${span(p)} before.`;
  else if (days(p) === 1) note = `Changes are for so far today against yesterday up to ${clock(now, p.tz)}.`;
  else note = `Today is still running, so changes compare these ${span(p)} up to ${clock(now, p.tz)} with the ${span(p)} before up to the same time on their last day.`;
  const salt = saltNote(site, p);
  return salt ? `${note} ${salt}` : note;
}

/** Where the previous period is cut to match a period still running: as far into its last day as now is into today. */
export function cutOfPrevious(p: Period, now: number): number {
  const today: Day = local(now, p.tz);
  const sinceMidnight = now - zoned(today.y, today.m, today.d, 0, p.tz);
  const lastOfPrev = addDays(p.first.y, p.first.m, p.first.d, -1);
  // Never past the end of that day, which a clock change could otherwise allow.
  return Math.min(zoned(lastOfPrev.y, lastOfPrev.m, lastOfPrev.d, 0, p.tz) + sinceMidnight, p.start);
}

// ---- The chart ----

/** One bar's place in time. key matches Measures: day/hour. */
interface Slot { key: string; start: number; label: string; tick: string }

function slots(p: Period, bucket: Bucket): Slot[] {
  const out: Slot[] = [];
  const two = (n: number) => String(n).padStart(2, "0");
  if (bucket === "hour") {
    const manyDays = days(p) > 1;
    for (let t = p.start; t < p.end; t += 3600) {
      const l = local(t, p.tz), next = local(t + 3600, p.tz);
      const hours = `${two(l.hour)}:00 to ${two(next.hour)}:00`;
      out.push({ key: `${dayKey(l)}/${l.hour}`, start: t, label: manyDays ? `${weekDate(l)}, ${hours}` : hours, tick: `${two(l.hour)}:00` });
    }
  } else if (bucket === "day") {
    for (let i = 0; ; i++) {
      const day = addDays(p.first.y, p.first.m, p.first.d, i);
      const t = zoned(day.y, day.m, day.d, 0, p.tz);
      if (t >= p.end) break;
      out.push({ key: `${dayKey(day)}/-1`, start: t, label: weekDate(day), tick: shortDate(day) });
    }
  } else {
    const last = addDays(p.after.y, p.after.m, p.after.d, -1);
    for (let y = p.first.y, m = p.first.m; y < last.y || (y === last.y && m <= last.m); m === 12 ? (y++, m = 1) : m++) {
      out.push({ key: `${y * 10000 + m * 100}/-1`, start: Math.max(p.start, zoned(y, m, 1, 0, p.tz)), label: monthLabel({ y, m }), tick: monthName(m) });
    }
  }
  return out;
}

export interface ChartBar {
  label: string;
  /** The chosen measure in this period; null for a bucket that has not begun. */
  cur: number | null;
  /** The same bucket of the previous period; null when it has none. */
  prev: number | null;
  visitors: number;
  views: number;
  /** Still filling up: the bucket now is in. */
  partial: boolean;
  /** What the readout says for this bar, after its label. */
  readout: string;
  prevReadout: string;
}

export interface ChartView {
  measure: Measure;
  title: string;
  colour: "blue" | "ink" | "red" | "mid";
  unitColumn: "Hour" | "Day" | "Month";
  measureLabel: string;
  bars: ChartBar[];
  /** The top of the scale and its marks. */
  top: number;
  yTicks: { value: number; label: string }[];
  /** Labels under the bars. narrow: kept on a small screen too. strong: stands out ("now", "today"). */
  xTicks: { i: number; label: string; narrow: boolean; strong: boolean; end: boolean; now?: boolean }[];
  prevLabel: string;
  /** "today so far"; empty when every bar is complete. */
  partialLabel: string;
  /** Index of the first bar still to come, or -1; and what to write beside the line that marks it. */
  futureFrom: number;
  futureLabel: string;
  hint: string;
}

const NICE = [1, 2, 2.5, 5];
/** A step that puts at most four marks under max; whole numbers only when counting things. */
function niceStep(max: number, whole: boolean): number {
  for (let scale = whole ? 1 : 0.01; ; scale *= 10) {
    for (const k of NICE) {
      const step = k * scale;
      if (max / step <= 4 && (!whole || Number.isInteger(step))) return step;
    }
  }
}

function scale(m: Measure, max: number): { top: number; yTicks: { value: number; label: string }[] } {
  let step: number;
  if (m === "bounce") step = max > 50 ? 25 : 10;
  else if (m === "duration") step = max <= 240 ? 60 : niceStep(max / 60, true) * 60;
  else step = niceStep(Math.max(max, 4), true);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const yTicks = [];
  for (let v = 0; v <= top + step / 1000; v += step) {
    yTicks.push({ value: v, label: m === "duration" ? (v >= 3600 ? `${fixed(v / 3600, v % 3600 === 0 ? 0 : 1)}h` : `${v / 60}m`) : showMeasure(m, v) });
  }
  return { top, yTicks };
}

/**
 * Puts the figures of this period and the one before into bars. cur and prev are the buckets that have
 * something in them; every other bucket of the period is drawn empty, and those that have not begun are
 * left blank rather than drawn as nothing.
 */
export function buildChart(p: Period, measure: Measure, now: number, cur: Measures[], prev: Measures[]): ChartView {
  const bucket = bucketOf(p), before = previous(p), live = running(p, now);
  const have = new Map(cur.map((m) => [`${m.day}/${m.hour}`, m]));
  const had = new Map(prev.map((m) => [`${m.day}/${m.hour}`, m]));
  const nowSlots = slots(p, bucket), prevSlots = slots(before, bucket);
  const cut = live ? cutOfPrevious(p, now) : before.end;
  const none: Measures = { day: 0, hour: 0, views: 0, visitors: 0, visits: 0, bounces: 0, duration: 0 };
  const info = MEASURE[measure];

  const prevLabel = days(p) === 1
    ? (p.key === "today" ? (live ? `Yesterday, up to ${clock(now, p.tz)}` : "Yesterday") : "The day before")
    : `${span(p)} before`;
  let futureFrom = -1, partialLabel = "";
  const bars: ChartBar[] = nowSlots.map((s, i) => {
    const next = nowSlots[i + 1]?.start ?? p.end;
    const begun = s.start <= now;
    const partial = live && begun && now < next;
    if (!begun && futureFrom < 0) futureFrom = i;
    if (partial) partialLabel = bucket === "hour" ? "This hour so far" : bucket === "day" ? "Today so far" : "This month so far";
    const m = have.get(s.key) ?? none;
    const ps = prevSlots[i];
    const pm = ps && ps.start < cut ? had.get(ps.key) ?? none : null;
    const curValue = begun ? measureOf(measure, m) : null;
    const prevValue = pm ? measureOf(measure, pm) : null;
    let label = s.label;
    if (partial) label = bucket === "hour" ? `${s.label.slice(0, s.label.lastIndexOf(" to "))} to ${clock(now, p.tz)} (this hour, so far)` : `${s.label} (${bucket === "day" ? "today" : "this month"}, so far)`;
    const parts: string[] = [];
    if (curValue === null) parts.push("still to come");
    else {
      parts.push(`${showMeasure(measure, curValue)} ${info.unit}`);
      if (measure !== "visitors") parts.push(`${formatInt(m.visitors)} visitors`);
      if (measure !== "views") parts.push(`${formatInt(m.views)} page views`);
    }
    return {
      label, cur: curValue, prev: prevValue, visitors: m.visitors, views: m.views, partial,
      readout: parts.join(" · "), prevReadout: prevValue === null ? "" : `${prevLabel.charAt(0).toLowerCase()}${prevLabel.slice(1)}: ${showMeasure(measure, prevValue)}`,
    };
  });

  const max = Math.max(0, ...bars.map((b) => Math.max(b.cur ?? 0, b.prev ?? 0)));
  const n = bars.length;
  const xTicks: ChartView["xTicks"] = [];
  const lastPartial = n > 0 && bars[n - 1]!.partial;
  if (bucket === "hour") {
    const every = n > 25 ? 12 : 6;
    nowSlots.forEach((s, i) => {
      if (bars[i]!.partial) xTicks.push({ i, label: "now", narrow: true, strong: true, end: i === n - 1, now: true });
      else if (i % every === 0 || i === n - 1) {
        // Leave room around "now".
        if (bars[i - 1]?.partial || bars[i + 1]?.partial) return;
        xTicks.push({ i, label: s.tick, narrow: i % (every * 2) === 0 || i === n - 1, strong: false, end: i === n - 1 });
      }
    });
  } else {
    const every = bucket === "month" ? 1 : n <= 8 ? 1 : n <= 16 ? 2 : n <= 35 ? 7 : 14;
    let shown = 0;
    nowSlots.forEach((s, i) => {
      if (i === n - 1 && lastPartial) { xTicks.push({ i, label: bucket === "day" ? "today" : s.tick, narrow: true, strong: true, end: true }); return; }
      if (i % every !== 0) return;
      // The last regular label gives way to "today" when the two would touch.
      if (lastPartial && n - 1 - i < Math.max(1, every / 2)) return;
      xTicks.push({ i, label: s.tick, narrow: shown++ % 2 === 0, strong: false, end: i === n - 1 && n > 8 });
    });
  }

  const what = bucket === "hour" ? "an hour" : bucket === "day" ? "a day" : "a month";
  let hint = `${rangeText(p, now)}. Point at ${what}, or use the arrow keys, for its values.`;
  if (days(p) === 1 && live) hint = `Today up to ${clock(now, p.tz)}. Hours still to come are left blank. Point at an hour, or use the arrow keys, for its values.`;
  return {
    measure, title: `${info.label} per ${bucket}`, colour: info.colour, unitColumn: bucket === "hour" ? "Hour" : bucket === "day" ? "Day" : "Month",
    measureLabel: info.label, bars, ...scale(measure, max), xTicks, prevLabel, partialLabel, futureFrom,
    futureLabel: futureFrom < 0 ? "" : bucket === "hour" ? `${nowSlots[futureFrom]!.tick} onwards: still to come` : "Still to come",
    hint,
  };
}

/** Whether a measure needs visits counted per bucket, beyond views and visitors. */
export const needsVisits = (m: Measure): boolean => m === "visits" || m === "bounce" || m === "duration";

// ---- Right now, and the realtime page ----

export interface MinuteBar {
  label: string;
  count: number;
  /** Percent of the tallest bar. */
  height: number;
}

function minuteBars(minutes: Map<number, number>, now: number, tz: string): { bars: MinuteBar[]; peak: number; total: number } {
  const bars: MinuteBar[] = [];
  let peak = 0, total = 0;
  const current = Math.floor(now / 60);
  for (let m = current - 29; m <= current; m++) {
    const n = minutes.get(m) ?? 0;
    if (n > peak) peak = n;
    total += n;
    bars.push({ label: clock(m * 60, tz), count: n, height: 0 });
  }
  if (peak > 0) for (const b of bars) b.height = (b.count / peak) * 100;
  return { bars, peak, total };
}

/** The yellow tile on the overview: visitors in the last five minutes over a strip of the last half hour. */
export interface NowView { active: number; bars: MinuteBar[] }
export async function nowView(db: Db, site: Site, now: number): Promise<NowView> {
  const r = await rightNow(db, site.id, now);
  return { active: r.active, bars: minuteBars(r.minutes, now, zoneOf(site)).bars };
}

export interface FeedRow { time: string; what: string; path: string; country: string; browser: string; referrer: string; network: string }
export interface RealtimeView {
  active: number; bars: MinuteBar[]; peak: number; total: number; recent: FeedRow[];
  first: string; last: string;
  /** When this was read, as the site's clocks show it. */
  at: string;
  credit?: Credit;
}

/** The last half hour of a site. now is in unix seconds. */
export async function realtimeView(db: Db, site: Site, now: number, credit?: Credit): Promise<RealtimeView> {
  const tz = zoneOf(site);
  const rt = await realtime(db, site.id, now, true);
  const { bars, peak, total } = minuteBars(rt.minutes, now, tz);
  const recent = rt.recent.map((r): FeedRow => ({
    time: clock(r.ts, tz, true), what: r.kind === KIND.custom ? `Event: ${r.name}` : "Page view",
    path: r.path, country: r.country ? countryName(r.country) : "", browser: r.browser, referrer: r.refHost || "Direct", network: r.network ?? "",
  }));
  const view: RealtimeView = { active: rt.active, bars, peak, total, recent, first: bars[0]!.label, last: bars.at(-1)!.label, at: clock(now, tz, true) };
  if (credit?.text && recent.some((r) => r.country !== "")) view.credit = credit;
  return view;
}

// ---- The list of sites ----

export const SPARK_DAYS = 14;

/** One site on the list: today's numbers and two weeks of page views, the last of them today's so far. */
export interface SiteCard { site: Site; visitors: number; views: number; days: { count: number; height: number }[]; total: number; since: string }

export async function siteCard(db: Db, site: Site, now: number): Promise<SiteCard> {
  const tz = zoneOf(site);
  const p = parsePeriod(new URLSearchParams({ period: "today" }), tz, now);
  const first = addDays(p.first.y, p.first.m, p.first.d, -(SPARK_DAYS - 1));
  const since = zoned(first.y, first.m, first.d, 0, tz);
  const st = await stats(db, periodQuery(p, site.id, []));
  // Today is read from the events; the days before it from the daily summaries where the site has them.
  const plan = await planSummary(db, site, { siteId: site.id, from: since, to: Infinity }, now);
  const daily = await readDailyViews(db, site.id, since, plan);
  const counts: number[] = [];
  for (let i = 0; i < SPARK_DAYS; i++) counts.push(daily.get(dayKey(addDays(first.y, first.m, first.d, i))) ?? 0);
  const peak = Math.max(0, ...counts);
  return {
    site, visitors: st.visitors, views: st.views, total: counts.reduce((a, b) => a + b, 0), since: shortDate(first),
    days: counts.map((count) => ({ count, height: peak > 0 ? (count / peak) * 100 : 0 })),
  };
}

export type { Filter };
