// Everything the dashboard reads from the events table. The SQL is the same as in the Go edition (both run on
// SQLite), apart from the column names given to each result: this edition reads results by name.
import type { Db, Param } from "../core/types.ts";

/** Restricts a query to events where a dimension has a given value. */
export interface Filter { dim: string; value: string }

/** A site's events in the half-open time range [from, to), in unix seconds. */
export interface Query { siteId: number; from: number; to: number; filters?: Filter[] }

/** The filter value that matches rows where the dimension is missing. */
export const NONE = "(none)";

interface Dimension {
  col: string;
  /**
   * Visit-level dimensions describe how a visit arrived or what happened in it. Filtering on one keeps every
   * event of the matching visits, rather than only the single row that carries the value.
   */
  visitLevel?: boolean;
  /** Limits which rows are listed when breaking down by this dimension. */
  cond: string;
}

// Column names and conditions reach the SQL text from this table only, never from a request.
export const dimensions: Readonly<Record<string, Dimension>> = {
  path: { col: "path", cond: "e.kind = 1" },
  host: { col: "host", cond: "e.kind = 1" },
  referrer: { col: "ref_host", visitLevel: true, cond: "e.kind = 1 and e.ref_host is not null" },
  channel: { col: "channel", visitLevel: true, cond: "e.channel is not null" },
  utm_source: { col: "utm_source", visitLevel: true, cond: "e.utm_source is not null" },
  utm_medium: { col: "utm_medium", visitLevel: true, cond: "e.utm_medium is not null" },
  utm_campaign: { col: "utm_campaign", visitLevel: true, cond: "e.utm_campaign is not null" },
  event: { col: "name", visitLevel: true, cond: "e.kind = 2" },
  country: { col: "country", cond: "e.kind in (1, 2)" },
  region: { col: "region", cond: "e.kind in (1, 2) and e.region is not null" },
  city: { col: "city", cond: "e.kind in (1, 2) and e.city is not null" },
  browser: { col: "browser", cond: "e.kind in (1, 2)" },
  os: { col: "os", cond: "e.kind in (1, 2)" },
  device: { col: "device", cond: "e.kind in (1, 2)" },
  screen: { col: "screen", cond: "e.kind in (1, 2)" },
  lang: { col: "lang", cond: "e.kind in (1, 2)" },
  tag: { col: "tag", cond: "e.kind in (1, 2) and e.tag is not null" },
  // What the host or a trusted sender said about the visitor's connection. Events from before these were
  // kept have nothing here, and are left out rather than listed as unknown.
  timezone: { col: "tz", cond: "e.kind in (1, 2) and e.tz is not null" },
  network: { col: "network", cond: "e.kind in (1, 2) and e.network is not null" },
  http: { col: "http", cond: "e.kind in (1, 2) and e.http is not null" },
  tls: { col: "tls", cond: "e.kind in (1, 2) and e.tls is not null" },
  colo: { col: "colo", cond: "e.kind in (1, 2) and e.colo is not null" },
};

/** Whether name can be used in a filter or breakdown. "entry" is a breakdown only. */
export const validDimension = (name: string): boolean => Object.hasOwn(dimensions, name);

/** The condition shared by every dashboard query. All column references use the alias e. */
function where(q: Query): { sql: string; params: Param[] } {
  let sql = "e.site_id = ? and e.ts >= ? and e.ts < ?";
  const params: Param[] = [q.siteId, q.from, q.to];
  for (const f of q.filters ?? []) {
    if (!validDimension(f.dim)) continue;
    const d = dimensions[f.dim]!;
    if (d.visitLevel) {
      sql += " and e.visit in (select s.visit from events s where s.site_id = ? and s.ts >= ? and s.ts < ? and ";
      params.push(q.siteId, q.from, q.to);
      if (f.dim === "event") sql += "s.kind = 2 and ";
      if (f.value === NONE) sql += `s.${d.col} is null)`;
      else { sql += `s.${d.col} = ?)`; params.push(f.value); }
      continue;
    }
    if (f.value === NONE) sql += ` and e.${d.col} is null`;
    else { sql += ` and e.${d.col} = ?`; params.push(f.value); }
  }
  return { sql, params };
}

/** The headline numbers for a period. */
export interface Stats {
  views: number; visitors: number; visits: number; bounces: number;
  /** Total seconds across all visits. */
  duration: number;
}

/** The share of visits with a single event, 0 to 1. */
export const bounceRate = (s: Stats): number => (s.visits === 0 ? 0 : s.bounces / s.visits);
/** The mean visit length in seconds. */
export const avgDuration = (s: Stats): number => (s.visits === 0 ? 0 : s.duration / s.visits);

/** Headline numbers. Page speed and identify records are not counted as activity. */
export async function stats(db: Db, q: Query): Promise<Stats> {
  const w = where(q);
  // One after the other: each reads every event of the period, and a busy database copes better with a
  // queue than with a crowd.
  const a = await db.first<{ views: number; visitors: number }>(`select coalesce(sum(e.kind = 1), 0) as views, count(distinct e.visitor) as visitors
		from events e where ${w.sql} and e.kind in (1, 2)`, w.params);
  const b = await db.first<{ visits: number; bounces: number; duration: number }>(`select count(*) as visits, coalesce(sum(n = 1), 0) as bounces, coalesce(sum(dur), 0) as duration from (
			select count(*) n, max(e.ts) - min(e.ts) dur
			from events e where ${w.sql} and e.kind in (1, 2) group by e.visit)`, w.params);
  return { views: a?.views ?? 0, visitors: a?.visitors ?? 0, visits: b?.visits ?? 0, bounces: b?.bounces ?? 0, duration: b?.duration ?? 0 };
}

/** One bucket of a time series. */
export interface Point {
  /** yyyymmdd */
  day: number;
  /** 0-23, or -1 for daily buckets. */
  hour: number;
  views: number; visitors: number;
}

/** Views and visitors per day, or per hour when hourly is set. Buckets without events are absent; the caller fills the gaps. */
export function series(db: Db, q: Query, hourly: boolean): Promise<Point[]> {
  const w = where(q);
  const hourCol = hourly ? "e.local_hour" : "-1";
  const group = hourly ? "e.local_day, e.local_hour" : "e.local_day";
  return db.all<Point>(`select e.local_day as day, ${hourCol} as hour, coalesce(sum(e.kind = 1), 0) as views, count(distinct e.visitor) as visitors
		from events e where ${w.sql} and e.kind in (1, 2) group by ${group} order by 1, 2`, w.params);
}

/** What a chart's bars stand for. */
export type Bucket = "hour" | "day" | "month";

/** Everything the chart can show for one bucket. day is yyyymmdd, or yyyymm00 for a month; hour is -1 unless by hour. */
export interface Measures { day: number; hour: number; views: number; visitors: number; visits: number; bounces: number; duration: number }

/**
 * Views and visitors per bucket and, when `visits` is set, visits, bounces and time spent as well. A visit
 * is counted in the bucket it began in, so the buckets of a period add up to the period's visits.
 * Buckets without events are absent.
 */
export async function measures(db: Db, q: Query, bucket: Bucket, visits: boolean): Promise<Measures[]> {
  const w = where(q);
  const day = bucket === "month" ? "e.local_day / 100 * 100" : "e.local_day";
  const hour = bucket === "hour" ? "e.local_hour" : "-1";
  const out = new Map<string, Measures>();
  const at = (r: { day: number; hour: number }) => {
    const key = `${r.day}/${r.hour}`;
    let m = out.get(key);
    if (!m) out.set(key, m = { day: r.day, hour: r.hour, views: 0, visitors: 0, visits: 0, bounces: 0, duration: 0 });
    return m;
  };
  for (const r of await db.all<Point>(`select ${day} as day, ${hour} as hour, coalesce(sum(e.kind = 1), 0) as views, count(distinct e.visitor) as visitors
		from events e where ${w.sql} and e.kind in (1, 2) group by 1, 2`, w.params)) {
    const m = at(r);
    m.views = r.views; m.visitors = r.visitors;
  }
  if (visits) {
    // b is the day and hour of the visit's first event, as one number: yyyymmddhh.
    const of = bucket === "hour" ? ["b / 100", "b % 100"] : bucket === "day" ? ["b / 100", "-1"] : ["b / 10000 * 100", "-1"];
    for (const r of await db.all<{ day: number; hour: number; visits: number; bounces: number; duration: number }>(`select ${of[0]} as day, ${of[1]} as hour,
			count(*) as visits, coalesce(sum(n = 1), 0) as bounces, coalesce(sum(dur), 0) as duration from (
			select min(e.local_day * 100 + e.local_hour) as b, count(*) n, max(e.ts) - min(e.ts) dur
			from events e where ${w.sql} and e.kind in (1, 2) group by e.visit) group by 1, 2`, w.params)) {
      const m = at(r);
      m.visits = r.visits; m.bounces = r.bounces; m.duration = r.duration;
    }
  }
  return [...out.values()].sort((a, b) => a.day - b.day || a.hour - b.hour);
}

/** One line of a breakdown. */
export interface Row {
  value: string; visitors: number;
  /** Page views, or events for the event breakdown. */
  count: number;
}

/** How a breakdown is ordered: most visitors first, then the higher count, then the value as SQLite compares text. */
export const BREAKDOWN_ORDER = "order by 2 desc, 3 desc, 1 limit ?";

/**
 * The statement that counts every value of a dimension, without order or limit, so that it can also be
 * added to figures kept elsewhere before the top values are chosen.
 */
export function breakdownSql(q: Query, dim: string): { sql: string; params: Param[] } {
  const w = where(q);
  if (dim === "entry") {
    // With a bare column next to min(), SQLite takes it from the row holding the minimum, i.e. the first
    // page view of the visit.
    return { params: w.params, sql: `select coalesce(path, '') as value, count(distinct visitor) as visitors, count(*) as count from (
				select e.visit, e.visitor, e.path, min(e.id) from events e
				where ${w.sql} and e.kind = 1 group by e.visit)
			group by 1` };
  }
  if (!validDimension(dim)) throw new Error(`unknown dimension ${JSON.stringify(dim)}`);
  const d = dimensions[dim]!;
  return { params: w.params, sql: `select coalesce(e.${d.col}, '') as value, count(distinct e.visitor) as visitors, count(*) as count
			from events e where ${w.sql} and ${d.cond}
			group by 1` };
}

/** The top values of a dimension by visitors. The dimension "entry" lists the first page of each visit. */
export async function breakdown(db: Db, q: Query, dim: string, limit: number): Promise<Row[]> {
  const all = breakdownSql(q, dim);
  return db.all<Row>(`${all.sql} ${BREAKDOWN_ORDER}`, [...all.params, limit]);
}

/** One observed value of an event property. */
export interface PropValue { value: string; count: number; visitors: number }

/** One property of a custom event, summarised. */
export interface Prop {
  key: string; count: number;
  /** Every value seen in the period was a number. */
  numeric: boolean;
  sum: number; avg: number; min: number; max: number;
  values: PropValue[];
}

// Text is ordered here as SQLite and the Go edition order it: by its bytes as UTF-8, which is the order of
// its code points. JavaScript's own comparison differs for characters outside the basic plane.
export function compareText(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** One property of an event as counted: numeric_n is how many of its values were numbers. */
export interface PropKeyRow { key: string | number; count: number; numeric_n: number; sum: number; min: number; max: number }
/** One value of one property as counted. */
export interface PropValueRow { key: string | number; value: string | null; count: number; visitors: number }

/** Counts the properties sent with the named custom event, and every value of each. */
export async function propRows(db: Db, q: Query, event: string): Promise<{ keys: PropKeyRow[]; values: PropValueRow[] }> {
  const w = where(q);
  const params = [...w.params, event];
  const numeric = "je.type in ('integer', 'real')";
  const keys = await db.all<PropKeyRow>(`select je.key as key, count(*) as count, coalesce(sum(${numeric}), 0) as numeric_n,
			coalesce(sum(case when ${numeric} then je.value end), 0) as sum,
			coalesce(min(case when ${numeric} then je.value end), 0) as min,
			coalesce(max(case when ${numeric} then je.value end), 0) as max
		from events e, json_each(e.props) je
		where ${w.sql} and e.kind = 2 and e.name = ? and e.props is not null
		group by je.key order by 2 desc, 1`, params);
  const values = await db.all<PropValueRow>(`select je.key as key, case je.type when 'true' then 'true' when 'false' then 'false'
				else cast(je.value as text) end as value, count(*) as count, count(distinct e.visitor) as visitors
		from events e, json_each(e.props) je
		where ${w.sql} and e.kind = 2 and e.name = ? and e.props is not null
		group by 1, 2`, params);
  return { keys, values };
}

/** Turns the counts into what the page shows. keys must be in order: the most often seen first, then by name. */
export function foldProps(keys: PropKeyRow[], values: PropValueRow[], valuesPerKey: number): Prop[] {
  const props: Prop[] = [];
  const index = new Map<string, Prop>();
  for (const r of keys) {
    const p: Prop = { key: String(r.key), count: r.count, numeric: false, sum: r.sum, avg: 0, min: r.min, max: r.max, values: [] };
    if (r.numeric_n > 0) {
      p.numeric = r.numeric_n === r.count;
      p.avg = r.sum / r.numeric_n;
    }
    index.set(p.key, p);
    props.push(p);
  }
  for (const r of values) index.get(String(r.key))?.values.push({ value: r.value ?? "", count: r.count, visitors: r.visitors });
  for (const p of props) {
    p.values.sort((a, b) => b.count - a.count || compareText(a.value, b.value));
    if (p.values.length > valuesPerKey) p.values.length = valuesPerKey;
  }
  return props;
}

/**
 * The properties sent with the named custom event: the most common values of each key and, for numbers,
 * their totals.
 */
export async function eventProps(db: Db, q: Query, event: string, valuesPerKey: number): Promise<Prop[]> {
  const { keys, values } = await propRows(db, q, event);
  return foldProps(keys, values, valuesPerKey);
}

/** One line of the realtime feed. */
export interface Recent { ts: number; kind: number; name: string; path: string; country: string; browser: string; refHost: string; network?: string }

/** The last few minutes of activity. */
export interface Realtime {
  /** Distinct visitors in the last 5 minutes. */
  active: number;
  /** Page views and events per unix minute. */
  minutes: Map<number, number>;
  recent: Recent[];
}

/** Reads the half hour before now. The network operator's name comes with each event only when asked for. */
export async function realtime(db: Db, siteId: number, now: number, withNetwork = false): Promise<Realtime> {
  const [active, minutes, recent] = await Promise.all([
    db.first<{ n: number }>(`select count(distinct visitor) as n from events
		where site_id = ? and ts >= ? and kind in (1, 2)`, [siteId, now - 300]),
    db.all<{ minute: number; n: number }>(`select ts / 60 as minute, count(*) as n from events
		where site_id = ? and ts >= ? and kind in (1, 2) group by 1`, [siteId, now - 1800]),
    db.all<Recent>(`select ts, kind, coalesce(name, '') as name, coalesce(path, '') as path, coalesce(country, '') as country,
			coalesce(browser, '') as browser, coalesce(ref_host, '') as refHost${withNetwork ? ", coalesce(network, '') as network" : ""}
		from events where site_id = ? and ts >= ? and kind in (1, 2) order by ts desc, id desc limit 25`, [siteId, now - 1800]),
  ]);
  return { active: active?.n ?? 0, minutes: new Map(minutes.map((r) => [r.minute, r.n])), recent };
}

/** Visitors in the last five minutes, and page views and events per unix minute over the last half hour. */
export async function rightNow(db: Db, siteId: number, now: number): Promise<{ active: number; minutes: Map<number, number> }> {
  // Both parts read only the newest end of the site's index. One statement, because the overview asks
  // this on every load.
  const rows = await db.all<{ minute: number; n: number; active: number }>(`select ts / 60 as minute, count(*) as n,
			(select count(distinct visitor) from events where site_id = ? and ts >= ? and kind in (1, 2)) as active
		from events where site_id = ? and ts >= ? and kind in (1, 2) group by 1`, [siteId, now - 300, siteId, now - 1800]);
  return { active: rows[0]?.active ?? 0, minutes: new Map(rows.map((r) => [r.minute, r.n])) };
}

/** When the site's newest event arrived and which hostname it was for, or null if it has none. Any kind of event counts. */
export async function lastEvent(db: Db, siteId: number): Promise<{ ts: number; host: string } | null> {
  return db.first<{ ts: number; host: string }>("select ts, coalesce(host, '') as host from events where site_id = ? order by ts desc limit 1", [siteId]);
}

/** A site's page views per local day (yyyymmdd) since the given time, for the two weeks of bars on the list of sites. */
export async function dailyViews(db: Db, siteId: number, since: number): Promise<Map<number, number>> {
  const rows = await db.all<{ day: number; n: number }>(`select local_day as day, count(*) as n from events
		where site_id = ? and ts >= ? and kind = 1 group by 1`, [siteId, since]);
  return new Map(rows.map((r) => [r.day, r.n]));
}

/** The total number of stored events, for diagnostics. */
export async function countEvents(db: Db): Promise<number> {
  return (await db.first<{ n: number }>("select count(*) as n from events"))?.n ?? 0;
}
