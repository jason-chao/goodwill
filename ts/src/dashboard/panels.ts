// What each part of a page shows, worked out from the queries: the breakdown cards, the headline tiles, the
// chart, the realtime view and the list of sites. views.ts turns these into markup.
import type { HtmlEscapedString } from "hono/utils/html";
import { KIND, type Db, type Site } from "../core/types.ts";
import { addDays, dayKey, local, zoned } from "../core/time.ts";
import { avgDuration, bounceRate, NONE, realtime, stats, type Filter, type Point, type Query, type Stats } from "./query.ts";
import { clock, dayLabel, days, hourLabel, parsePeriod, periodQuery, queryEscape, queryString, zoneOf, type Period } from "./period.ts";
import { planSummary, readBreakdown, readDailyViews, readSeries, type Plan } from "./summary.ts";
import { fixed, formatDuration, formatInt, sparkline } from "./format.ts";

export const PANEL_LIMIT = 10;

/** The credit a source of location data asks for. Shown beside location data only. */
export type Credit = { text: string; url: string };

export { zoneOf };

export interface TabDef { dim: string; label: string }
/** One card of breakdowns on the site page. */
export interface CardDef { id: string; title: string; tabs: TabDef[] }

export const cardDefs: CardDef[] = [
  { id: "pages", title: "Pages", tabs: [{ dim: "path", label: "Pages" }, { dim: "entry", label: "Entry pages" }] },
  { id: "sources", title: "Sources", tabs: [{ dim: "referrer", label: "Referrers" }, { dim: "channel", label: "Channels" },
    { dim: "utm_source", label: "UTM source" }, { dim: "utm_medium", label: "UTM medium" }, { dim: "utm_campaign", label: "UTM campaign" }] },
  { id: "locations", title: "Locations", tabs: [{ dim: "country", label: "Countries" }, { dim: "region", label: "Regions" }, { dim: "city", label: "Cities" }] },
  { id: "tech", title: "Technology", tabs: [{ dim: "browser", label: "Browsers" }, { dim: "os", label: "Operating systems" },
    { dim: "device", label: "Devices" }, { dim: "screen", label: "Screens" }, { dim: "lang", label: "Languages" }] },
  { id: "events", title: "Events", tabs: [{ dim: "event", label: "Events" }] },
];

function cardOf(dim: string): { card: CardDef; tab: TabDef } {
  for (const card of cardDefs) for (const tab of card.tabs) if (tab.dim === dim) return { card, tab };
  // host and tag can be filtered on but have no card of their own.
  return { card: { id: "", title: "", tabs: [] }, tab: { dim: "", label: "" } };
}

const dimLabels = new Map(Object.entries({
  path: "Page", host: "Host", referrer: "Referrer", channel: "Channel", event: "Event",
  utm_source: "UTM source", utm_medium: "UTM medium", utm_campaign: "UTM campaign",
  country: "Country", region: "Region", city: "City", browser: "Browser",
  os: "Operating system", device: "Device", screen: "Screen", lang: "Language", tag: "Tag",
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

export interface TabView { label: string; url: string; active: boolean }

export interface PanelRow {
  label: string;
  /** ISO code, when the row is a country. */
  country: string;
  visitors: number;
  count: number;
  /** Width of the bar: percent of the row with the most visitors. */
  pct: number;
  url: string;
  propsUrl: string;
}

/** One breakdown: the tabs of its card and the rows of the selected tab. */
export interface PanelView {
  siteId: number;
  cardId: string;
  title: string;
  tabs: TabView[];
  header: string;
  /** Empty hides the second number. */
  countHeader: string;
  rows: PanelRow[];
  moreUrl: string;
  /** Value of the current filter on this dimension, if any. */
  active: string;
  credit?: Credit;
}

/** plan says which days can be read from the daily summaries; null reads everything from the events. */
export async function buildPanel(db: Db, site: Site, p: Period, filters: Filter[], dim: string, limit: number, credit?: Credit, plan: Plan | null = null): Promise<PanelView> {
  const { card, tab } = cardOf(dim);
  // One more than is shown, to know whether there are more.
  let rows = await readBreakdown(db, periodQuery(p, site.id, filters), dim, limit + 1, plan);
  const base = `/sites/${site.id}`;
  const qs = queryString(p, filters);
  const pv: PanelView = {
    siteId: site.id, cardId: card.id, title: card.title, header: tab.label, countHeader: "", rows: [], moreUrl: "", active: "",
    tabs: card.tabs.map((t) => ({ label: t.label, url: `${base}/panel?dim=${t.dim}&${qs}`, active: t.dim === dim })),
  };
  if (dim === "path") { pv.header = "Page"; pv.countHeader = "Views"; }
  if (dim === "entry") { pv.header = "Entry page"; pv.countHeader = "Visits"; }
  if (dim === "event") { pv.header = "Event"; pv.countHeader = "Events"; }
  if (rows.length > limit) {
    rows = rows.slice(0, limit);
    pv.moreUrl = `${base}/panel?dim=${dim}&all=1&${qs}`;
  }
  // Choosing an entry page narrows the page to that path.
  const filterDim = dim === "entry" ? "path" : dim;
  for (const f of filters) if (f.dim === filterDim) pv.active = f.value;
  const top = Math.max(0, ...rows.map((r) => r.visitors));
  if (card.id === "locations" && rows.length > 0 && credit?.text) pv.credit = credit;
  for (const r of rows) {
    const row: PanelRow = { label: r.value, country: "", visitors: r.visitors, count: r.count, pct: 0, url: "", propsUrl: "" };
    let value = r.value;
    if (value === "") { row.label = "Unknown"; value = NONE; }
    else row.label = valueLabels.get(dim)?.get(r.value) ?? r.value;
    if (dim === "country" && r.value !== "") row.country = r.value;
    if (top > 0) row.pct = (r.visitors / top) * 100;
    row.url = `${base}?${queryString(p, filters, filterDim, value)}`;
    if (dim === "event") row.propsUrl = `${base}/event?name=${queryEscape(r.value)}&${qs}`;
    pv.rows.push(row);
  }
  return pv;
}

/** One headline number with its change from the previous period. */
export interface Tile {
  label: string;
  value: string;
  /** For example "12%"; empty when there is nothing to compare with. */
  delta: string;
  dir: "up" | "down" | "flat";
  /** Whether the direction is the desirable one. */
  good: boolean;
}

export function delta(cur: number, prev: number, upIsGood: boolean): { delta: string; dir: "up" | "down" | "flat"; good: boolean } {
  if (prev === 0) return { delta: "", dir: "flat", good: true };
  const change = ((cur - prev) / prev) * 100;
  if (change >= 0.5) return { delta: fixed(change, 0) + "%", dir: "up", good: upIsGood };
  if (change <= -0.5) return { delta: fixed(-change, 0) + "%", dir: "down", good: !upIsGood };
  return { delta: "0%", dir: "flat", good: true };
}

export function tiles(cur: Stats, prev: Stats): Tile[] {
  const mk = (label: string, value: string, c: number, p: number, upIsGood: boolean): Tile => ({ label, value, ...delta(c, p, upIsGood) });
  return [
    mk("Visitors", formatInt(cur.visitors), cur.visitors, prev.visitors, true),
    mk("Visits", formatInt(cur.visits), cur.visits, prev.visits, true),
    mk("Page views", formatInt(cur.views), cur.views, prev.views, true),
    mk("Bounce rate", fixed(bounceRate(cur) * 100, 0) + "%", bounceRate(cur), bounceRate(prev), false),
    mk("Visit duration", formatDuration(avgDuration(cur)), avgDuration(cur), avgDuration(prev), true),
  ];
}

/** What the chart script reads. The names are part of its contract with static/app.js. */
export interface ChartData { x: number[]; visitors: number[]; views: number[]; hourly: boolean; timezone: string }
export interface TableRow { label: string; visitors: number; views: number }

/** The stored buckets with the gaps filled, so the chart has a point for every hour or day of the period. */
export async function filledSeries(db: Db, q: Query, p: Period, plan: Plan | null = null): Promise<{ chart: ChartData; rows: TableRow[] }> {
  const points = await readSeries(db, q, p.hourly, plan);
  const have = new Map<string, Point>();
  for (const pt of points) have.set(`${pt.day}/${pt.hour}`, pt);
  const chart: ChartData = { x: [], visitors: [], views: [], hourly: p.hourly, timezone: p.tz };
  const rows: TableRow[] = [];
  for (let i = 0; ; i++) {
    // Hours are counted on the clock that never changes; days by the calendar, so a day with a clock change
    // is still one step.
    const t = p.hourly ? p.start + i * 3600 : zoned(p.first.y, p.first.m, p.first.d + i, 0, p.tz);
    if (t >= p.end) break;
    const l = local(t, p.tz);
    const pt = have.get(`${dayKey(l)}/${p.hourly ? l.hour : -1}`);
    const visitors = pt?.visitors ?? 0, views = pt?.views ?? 0;
    chart.x.push(t);
    chart.visitors.push(visitors);
    chart.views.push(views);
    rows.push({ label: p.hourly ? hourLabel(t, p.tz) : dayLabel(t, p.tz), visitors, views });
  }
  return { chart, rows };
}

export interface MinuteBar {
  label: string;
  count: number;
  /** Percent of the tallest bar. */
  height: number;
}
export interface FeedRow { time: string; what: string; path: string; country: string; browser: string; referrer: string }
export interface RealtimeView {
  active: number; bars: MinuteBar[]; peak: number; total: number; recent: FeedRow[];
  first: string; last: string;
  credit?: Credit;
}

/** The last half hour of a site. now is in unix seconds. */
export async function realtimeView(db: Db, site: Site, now: number, credit?: Credit): Promise<RealtimeView> {
  const tz = zoneOf(site);
  const rt = await realtime(db, site.id, now);
  const bars: MinuteBar[] = [];
  let peak = 0, total = 0;
  const current = Math.floor(now / 60);
  for (let m = current - 29; m <= current; m++) {
    const n = rt.minutes.get(m) ?? 0;
    if (n > peak) peak = n;
    total += n;
    bars.push({ label: clock(m * 60, tz), count: n, height: 0 });
  }
  if (peak > 0) for (const b of bars) b.height = (b.count / peak) * 100;
  const recent = rt.recent.map((r): FeedRow => ({
    time: clock(r.ts, tz, true), what: r.kind === KIND.custom ? r.name : "Page view",
    path: r.path, country: r.country, browser: r.browser, referrer: r.refHost,
  }));
  const view: RealtimeView = { active: rt.active, bars, peak, total, recent, first: bars[0]!.label, last: bars.at(-1)!.label };
  if (credit?.text && recent.some((r) => r.country !== "")) view.credit = credit;
  return view;
}

export const SPARK_DAYS = 14;

/** One site on the overview: today's numbers and two weeks of page views. */
export interface SiteCard { site: Site; visitors: number; views: number; spark: HtmlEscapedString; total: number }

export async function siteCard(db: Db, site: Site, now: number): Promise<SiteCard> {
  const tz = zoneOf(site);
  const p = parsePeriod(new URLSearchParams({ period: "today" }), tz, now);
  const first = addDays(p.first.y, p.first.m, p.first.d, -(SPARK_DAYS - 1));
  const since = zoned(first.y, first.m, first.d, 0, tz);
  const st = await stats(db, periodQuery(p, site.id, []));
  // Today is read from the events; the days before it from the daily summaries where the site has them.
  const plan = await planSummary(db, site, { siteId: site.id, from: since, to: Infinity }, now);
  const daily = await readDailyViews(db, site.id, since, plan);
  const values: number[] = [];
  for (let i = 0; i < SPARK_DAYS; i++) values.push(daily.get(dayKey(addDays(first.y, first.m, first.d, i))) ?? 0);
  return { site, visitors: st.visitors, views: st.views, spark: sparkline(values), total: values.reduce((a, b) => a + b, 0) };
}

/** "day" or "7 days": the length of the period that the tiles are compared with. */
export const previousLabel = (p: Period): string => (days(p) > 1 ? `${days(p)} days` : "day");
