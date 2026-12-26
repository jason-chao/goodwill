// Daily summaries: each finished day of a site is counted once and the counts are kept, so that a page
// covering months adds up a few hundred rows instead of reading every event.
//
// This is exact, not an estimate, for sites whose visitors are recognised for one day at a time. Such a site
// gets a new salt at its local midnight, so no visitor is recognised on two days, and visits still open at
// that moment are closed, so no visit spans two days. Visitors, visits, bounces, time spent and every
// per-value count for a range of whole days are then the sums of the figures of its days. A day that is
// over does not change: events can only be dated back within the current salt's day.
//
// Other sites, filtered pages and hourly charts are always read from the events.
import type { Db, Site, Statement } from "../core/types.ts";
import type { Sites } from "../core/sites.ts";
import { addDays, dayKey, local, zoned } from "../core/time.ts";
import { zoneOf, type Day } from "./period.ts";
import {
  BREAKDOWN_ORDER, breakdown, breakdownSql, compareText, dailyViews, dimensions, eventProps, foldProps, measures, propRows, series, stats,
  type Bucket, type Measures, type Point, type Prop, type PropKeyRow, type PropValueRow, type Query, type Row, type Stats,
} from "./query.ts";

const nextDay = (day: Day): Day => addDays(day.y, day.m, day.d, 1);
const startOf = (day: Day, tz: string) => zoned(day.y, day.m, day.d, 0, tz);

/** Whether a site's days can be summarised at all. */
export const summarised = (site: Pick<Site, "saltInterval">): boolean => site.saltInterval === "day";

// ---- Building ----

// The values of every dimension in one pass over the day's events: each event is paired with each
// dimension's name, and counted under those whose condition it meets. "cross join" keeps the events on the
// outside, so they are read once rather than once per dimension. The names come as a JSON list because
// some hosts allow only a few "union" terms in one statement.
const names = Object.keys(dimensions);
const VALUES_SQL = `insert or replace into summary_values (site_id, dim, local_day, value, visitors, count)
	select ?, d.value, ?, coalesce(case d.value ${names.map((n) => `when '${n}' then e.${dimensions[n]!.col}`).join(" ")} end, ''),
		count(distinct e.visitor), count(*)
	from events e cross join json_each('${JSON.stringify(names)}') d
	where e.site_id = ? and e.ts >= ? and e.ts < ? and e.local_day = ?
		and case d.value ${names.map((n) => `when '${n}' then (${dimensions[n]!.cond})`).join(" ")} end
	group by 2, 4`;

// The first page of each visit, found as the breakdown by entry page finds it.
const ENTRY_SQL = `insert or replace into summary_values (site_id, dim, local_day, value, visitors, count)
	select ?, 'entry', ?, coalesce(path, ''), count(distinct visitor), count(*) from (
		select e.visit, e.visitor, e.path, min(e.id) from events e
		where e.site_id = ? and e.ts >= ? and e.ts < ? and e.local_day = ? and e.kind = 1 group by e.visit)
	group by 4`;

const NUMERIC = "je.type in ('integer', 'real')";
const PROPS_SQL = `insert or replace into summary_props (site_id, event, local_day, key, value, count, visitors, numeric_n, num_sum, num_min, num_max)
	select ?, e.name, ?, je.key, coalesce(case je.type when 'true' then 'true' when 'false' then 'false' else cast(je.value as text) end, ''),
		count(*), count(distinct e.visitor), coalesce(sum(${NUMERIC}), 0),
		sum(case when ${NUMERIC} then je.value end), min(case when ${NUMERIC} then je.value end), max(case when ${NUMERIC} then je.value end)
	from events e, json_each(e.props) je
	where e.site_id = ? and e.ts >= ? and e.ts < ? and e.local_day = ? and e.kind = 2 and e.name is not null and e.props is not null
	group by e.name, je.key, 5`;

// The headline numbers, and with them the mark that the day is done. "odd" counts events that fall in the
// day's hours but carry another day; with any of those the day's figures would not match what the events
// say for the same hours, so the day is marked as not exact and never read from here.
const DAY_SQL = `insert or replace into summary_days (site_id, local_day, views, visitors, visits, bounces, duration, exact, built_at)
	select ?, ?, a.views, a.visitors, b.visits, b.bounces, b.duration, a.odd = 0, ?
	from (select coalesce(sum(e.kind = 1 and e.local_day = ?), 0) as views,
			count(distinct case when e.kind in (1, 2) and e.local_day = ? then e.visitor end) as visitors,
			coalesce(sum(e.local_day != ?), 0) as odd
		from events e where e.site_id = ? and e.ts >= ? and e.ts < ?) a,
		(select count(*) as visits, coalesce(sum(n = 1), 0) as bounces, coalesce(sum(dur), 0) as duration from (
			select count(*) n, max(e.ts) - min(e.ts) dur
			from events e where e.site_id = ? and e.ts >= ? and e.ts < ? and e.local_day = ? and e.kind in (1, 2) group by e.visit)) b`;

/** Everything that summarises one day of one site. Run together, so a day is either done or not started. */
function dayStatements(siteId: number, day: Day, tz: string, now: number): Statement[] {
  const key = dayKey(day), from = startOf(day, tz), to = startOf(nextDay(day), tz);
  const events = [siteId, from, to, key];
  return [
    { sql: VALUES_SQL, params: [siteId, key, ...events] },
    { sql: ENTRY_SQL, params: [siteId, key, ...events] },
    { sql: PROPS_SQL, params: [siteId, key, ...events] },
    { sql: DAY_SQL, params: [siteId, key, now, key, key, key, siteId, from, to, ...events] },
  ];
}

/**
 * Summarises days that are over and not yet summarised: for every site that can be, from the day of its
 * first event to yesterday in its timezone, the oldest first. now is in unix seconds. No new day is started
 * once budgetMs milliseconds have passed, so a caller with little time can come back for the rest:
 * remaining says how many days are left.
 */
export async function buildSummaries(db: Db, sites: Sites, now: number, budgetMs: number): Promise<{ built: number; remaining: number }> {
  const began = Date.now();
  let built = 0, remaining = 0;
  for (const site of await sites.list()) {
    if (!summarised(site)) continue;
    const tz = zoneOf(site);
    const first = await db.first<{ ts: number | null }>("select min(ts) as ts from events where site_id = ?", [site.id]);
    if (first?.ts == null) continue;
    const today = dayKey(local(now, tz));
    const done = new Set((await db.all<{ local_day: number }>("select local_day from summary_days where site_id = ?", [site.id])).map((r) => r.local_day));
    const start = local(first.ts, tz);
    for (let day: Day = { y: start.y, m: start.m, d: start.d }; dayKey(day) < today; day = nextDay(day)) {
      if (done.has(dayKey(day))) continue;
      if (Date.now() - began >= budgetMs) { remaining++; continue; }
      await db.batch(dayStatements(site.id, day, tz, now));
      built++;
    }
  }
  return { built, remaining };
}

/**
 * Forgets a site's summaries; they are built again from its events. For use after events have been brought
 * in from elsewhere, and when the site's timezone or the time its visitors are recognised for changes.
 */
export async function clearSummaries(db: Db, siteId: number): Promise<void> {
  await db.batch(["summary_days", "summary_values", "summary_props"].map((table) => ({ sql: `delete from ${table} where site_id = ?`, params: [siteId] })));
}

// ---- Reading ----

/**
 * How one range of time is read: the days firstDay to lastDay (as yyyymmdd) from the summaries, and the
 * rest, if any, from the events.
 */
export interface Plan {
  siteId: number;
  firstDay: number;
  lastDay: number;
  /** The part after lastDay: today, and any day before it not summarised yet. to is Infinity for "no end". */
  rest: { from: number; to: number } | null;
}

/**
 * Decides whether a query can be answered from the summaries, and returns null when it has to be answered
 * from the events: when it has filters, when the site is not summarised, when it does not start and end at
 * a local midnight, or when its first day is not summarised yet. q.to may be Infinity. now is in unix seconds.
 *
 * Summaries are used for the unbroken run of summarised days the range starts with. Whatever follows is
 * read from the events, which is exact too, because no visitor or visit is on both sides of a midnight.
 */
export async function planSummary(db: Db, site: Site, q: Query, now: number): Promise<Plan | null> {
  if ((q.filters?.length ?? 0) > 0 || !summarised(site)) return null;
  const tz = zoneOf(site);
  const first: Day = local(q.from, tz);
  if (startOf(first, tz) !== q.from) return null;
  const today: Day = local(now, tz);
  let end = today;
  if (q.to !== Infinity) {
    const last = local(q.to, tz);
    if (startOf(last, tz) !== q.to) return null;
    if (dayKey(last) < dayKey(today)) end = last;
  }
  // Days from first up to, not including, end are over and may have summaries.
  const firstKey = dayKey(first), endKey = dayKey(end);
  if (firstKey >= endKey) return null;
  // Summarising starts at the day of the site's first event, so the days before the earliest summary are
  // known to be empty.
  const earliest = (await db.first<{ day: number | null }>("select min(local_day) as day from summary_days where site_id = ?", [site.id]))?.day;
  if (earliest == null) return null;
  const have = new Set((await db.all<{ local_day: number }>(
    "select local_day from summary_days where site_id = ? and local_day >= ? and local_day < ? and exact = 1", [site.id, firstKey, endKey])).map((r) => r.local_day));
  let lastKey = 0, day = first;
  while (dayKey(day) < endKey && (dayKey(day) < earliest || have.has(dayKey(day)))) { lastKey = dayKey(day); day = nextDay(day); }
  if (lastKey === 0) return null;
  const from = startOf(day, tz);
  return { siteId: site.id, firstDay: firstKey, lastDay: lastKey, rest: from < q.to ? { from, to: q.to } : null };
}

const restOf = (plan: Plan): Query => ({ siteId: plan.siteId, from: plan.rest!.from, to: plan.rest!.to });
const daysOf = (plan: Plan) => [plan.siteId, plan.firstDay, plan.lastDay];

/** stats(), from the summaries where the plan allows. */
export async function readStats(db: Db, q: Query, plan: Plan | null): Promise<Stats> {
  if (!plan) return stats(db, q);
  const s = (await db.first<Stats>(`select coalesce(sum(views), 0) as views, coalesce(sum(visitors), 0) as visitors, coalesce(sum(visits), 0) as visits,
			coalesce(sum(bounces), 0) as bounces, coalesce(sum(duration), 0) as duration
		from summary_days where site_id = ? and local_day >= ? and local_day <= ?`, daysOf(plan)))!;
  if (!plan.rest) return s;
  const r = await stats(db, restOf(plan));
  return add(s, r);
}

/** series(), from the summaries where the plan allows. Hours are always read from the events. */
export async function readSeries(db: Db, q: Query, hourly: boolean, plan: Plan | null): Promise<Point[]> {
  if (!plan || hourly) return series(db, q, hourly);
  // A day appears only if something happened on it, as when the events are grouped by day.
  const points = await db.all<Point>(`select local_day as day, -1 as hour, views, visitors
		from summary_days where site_id = ? and local_day >= ? and local_day <= ? and visitors > 0 order by 1`, daysOf(plan));
  if (!plan.rest) return points;
  // The rest normally starts where the summaries end. Should a day ever come from both, it is one point
  // with the two added, never two points.
  const byDay = new Map(points.map((p) => [p.day, p]));
  for (const r of await series(db, restOf(plan), false)) {
    const p = byDay.get(r.day);
    if (p) { p.views += r.views; p.visitors += r.visitors; } else byDay.set(r.day, r);
  }
  return [...byDay.values()].sort((a, b) => a.day - b.day);
}

/**
 * measures(), from the summaries where the plan allows: a day's, or a month's, views, visitors, visits,
 * bounces and time spent. Hours are always read from the events. A month partly summarised and partly not
 * is one bucket, with the two parts added.
 */
export async function readMeasures(db: Db, q: Query, bucket: Bucket, visits: boolean, plan: Plan | null): Promise<Measures[]> {
  if (!plan || bucket === "hour") return measures(db, q, bucket, visits);
  const kept = await db.all<Measures>(`select ${bucket === "month" ? "local_day / 100 * 100" : "local_day"} as day, -1 as hour, sum(views) as views, sum(visitors) as visitors,
			sum(visits) as visits, sum(bounces) as bounces, sum(duration) as duration
		from summary_days where site_id = ? and local_day >= ? and local_day <= ? and visitors > 0 group by 1 order by 1`, daysOf(plan));
  if (!plan.rest) return kept;
  const byDay = new Map(kept.map((m) => [m.day, m]));
  for (const r of await measures(db, restOf(plan), bucket, visits)) {
    const m = byDay.get(r.day);
    if (!m) { byDay.set(r.day, r); continue; }
    m.views += r.views; m.visitors += r.visitors; m.visits += r.visits; m.bounces += r.bounces; m.duration += r.duration;
  }
  return [...byDay.values()].sort((a, b) => a.day - b.day);
}

const add = (a: Stats, b: Stats): Stats => ({
  views: a.views + b.views, visitors: a.visitors + b.visitors, visits: a.visits + b.visits, bounces: a.bounces + b.bounces, duration: a.duration + b.duration,
});

/**
 * The headline numbers of a period cut short at `until`, for comparing a period that is still running
 * with the same stretch of the one before. q and plan are for the whole period. The days before the one
 * `until` falls in come from the summaries when all of them are there; that last, part day is read from
 * the events and also returned on its own (null when the whole stretch had to be read from the events).
 */
export async function readStatsUntil(db: Db, site: Site, q: Query, plan: Plan | null, until: number): Promise<{ total: Stats; part: Stats | null; partDay: number }> {
  const cut: Query = { ...q, to: until };
  const tz = zoneOf(site);
  const day: Day = local(until, tz);
  const dayStart = startOf(day, tz), partDay = dayKey(day);
  if (!plan || plan.rest) return { total: await stats(db, cut), part: null, partDay };
  if (dayStart <= q.from) { const only = await stats(db, cut); return { total: only, part: only, partDay }; }
  const head = (await db.first<Stats>(`select coalesce(sum(views), 0) as views, coalesce(sum(visitors), 0) as visitors, coalesce(sum(visits), 0) as visits,
			coalesce(sum(bounces), 0) as bounces, coalesce(sum(duration), 0) as duration
		from summary_days where site_id = ? and local_day >= ? and local_day < ?`, [plan.siteId, plan.firstDay, partDay]))!;
  const part = await stats(db, { siteId: q.siteId, from: dayStart, to: until });
  return { total: add(head, part), part, partDay };
}

/** breakdown(), from the summaries where the plan allows. */
export async function readBreakdown(db: Db, q: Query, dim: string, limit: number, plan: Plan | null): Promise<Row[]> {
  if (!plan) return breakdown(db, q, dim, limit);
  breakdownSql(q, dim); // refuses a dimension that does not exist, as the events would
  const kept = "select value, visitors, count from summary_values where site_id = ? and dim = ? and local_day >= ? and local_day <= ?";
  const keptParams = [plan.siteId, dim, plan.firstDay, plan.lastDay];
  // The counts kept and the counts of the rest are added before the top values are chosen, by the database,
  // so order and limit are exactly those of a breakdown read from the events.
  const rest = plan.rest ? breakdownSql(restOf(plan), dim) : null;
  const sql = `select value, sum(visitors) as visitors, sum(count) as count from (${kept}${rest ? ` union all ${rest.sql}` : ""}) group by 1 ${BREAKDOWN_ORDER}`;
  return db.all<Row>(sql, [...keptParams, ...(rest?.params ?? []), limit]);
}

/** eventProps(), from the summaries where the plan allows. */
export async function readEventProps(db: Db, q: Query, event: string, valuesPerKey: number, plan: Plan | null): Promise<Prop[]> {
  if (!plan) return eventProps(db, q, event, valuesPerKey);
  const params = [plan.siteId, event, plan.firstDay, plan.lastDay];
  const keys = await db.all<PropKeyRow & { key: string }>(`select key, sum(count) as count, sum(numeric_n) as numeric_n, coalesce(sum(num_sum), 0) as sum,
			coalesce(min(num_min), 0) as min, coalesce(max(num_max), 0) as max
		from summary_props where site_id = ? and event = ? and local_day >= ? and local_day <= ? group by key`, params);
  const values = await db.all<PropValueRow & { key: string; value: string }>(`select key, value, sum(count) as count, sum(visitors) as visitors
		from summary_props where site_id = ? and event = ? and local_day >= ? and local_day <= ? group by key, value`, params);
  if (plan.rest) {
    const rest = await propRows(db, restOf(plan), event);
    const keyOf = new Map(keys.map((k) => [k.key, k]));
    for (const r of rest.keys) {
      const k = keyOf.get(String(r.key));
      if (!k) { const added = { ...r, key: String(r.key) }; keys.push(added); keyOf.set(added.key, added); continue; }
      // Lowest and highest are of the numbers only; a side without numbers has none to offer.
      if (r.numeric_n > 0) {
        k.min = k.numeric_n > 0 ? Math.min(k.min, r.min) : r.min;
        k.max = k.numeric_n > 0 ? Math.max(k.max, r.max) : r.max;
      }
      k.count += r.count; k.numeric_n += r.numeric_n; k.sum += r.sum;
    }
    const valueOf = new Map(values.map((v) => [`${v.key}\u0000${v.value}`, v]));
    for (const r of rest.values) {
      const key = String(r.key), value = r.value ?? "";
      const v = valueOf.get(`${key}\u0000${value}`);
      if (v) { v.count += r.count; v.visitors += r.visitors; }
      else { const added = { key, value, count: r.count, visitors: r.visitors }; values.push(added); valueOf.set(`${key}\u0000${value}`, added); }
    }
  }
  // The order the events would give: the property seen most often first, then by name as SQLite compares text.
  keys.sort((a, b) => b.count - a.count || compareText(a.key, b.key));
  return foldProps(keys, values, valuesPerKey);
}

/** dailyViews(), from the summaries where the plan allows. The plan is for a query from `since` with no end. */
export async function readDailyViews(db: Db, siteId: number, since: number, plan: Plan | null): Promise<Map<number, number>> {
  if (!plan) return dailyViews(db, siteId, since);
  const rows = await db.all<{ day: number; n: number }>(
    "select local_day as day, views as n from summary_days where site_id = ? and local_day >= ? and local_day <= ? and views > 0", daysOf(plan));
  const out = new Map(rows.map((r) => [r.day, r.n]));
  if (plan.rest) for (const [day, n] of await dailyViews(db, siteId, plan.rest.from)) out.set(day, (out.get(day) ?? 0) + n);
  return out;
}

/**
 * readMeasures() for a period cut short at `until`, to draw beside one that is still running. cut is what
 * readStatsUntil found for the same stretch: with its part day in hand the whole days before come from
 * the summaries and nothing more is read from the events.
 */
export async function readMeasuresUntil(db: Db, q: Query, bucket: Bucket, visits: boolean, plan: Plan | null, until: number, cut: { part: Stats | null; partDay: number }): Promise<Measures[]> {
  if (!plan || bucket === "hour") return measures(db, { ...q, to: until }, bucket, visits);
  // Summaries that stop short of the part day leave more to read than that day. The whole days are then
  // shown as they are: the last of them a little taller than the same hours would be.
  if (plan.rest || !cut.part) return readMeasures(db, q, bucket, visits, plan);
  const out = cut.partDay > plan.firstDay ? await readMeasures(db, q, bucket, visits, { ...plan, lastDay: cut.partDay - 1, rest: null }) : [];
  const day = bucket === "month" ? Math.floor(cut.partDay / 100) * 100 : cut.partDay;
  const m = out.find((x) => x.day === day);
  if (m) { m.views += cut.part.views; m.visitors += cut.part.visitors; m.visits += cut.part.visits; m.bounces += cut.part.bounces; m.duration += cut.part.duration; }
  else if (cut.part.visitors > 0) out.push({ day, hour: -1, ...cut.part });
  return out;
}
