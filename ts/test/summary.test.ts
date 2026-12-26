import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/core/sqlite.ts";
import { sitesOf } from "../src/core/sites.ts";
import { zoned } from "../src/core/time.ts";
import type { Config, Db, Param, Site } from "../src/core/types.ts";
import { breakdown, dailyViews, dimensions, eventProps, measures, series, stats, type Query } from "../src/dashboard/query.ts";
import { gate, type Env } from "../src/dashboard/gate.ts";
import { someone } from "./helpers.ts";
import { dashboardRoutes, failed } from "../src/dashboard/routes.ts";
import {
  buildSummaries, clearSummaries, planSummary, readBreakdown, readDailyViews, readEventProps, readMeasures, readMeasuresUntil, readSeries, readStats, readStatsUntil,
} from "../src/dashboard/summary.ts";

const TZ = "Europe/London";
const at = (iso: string) => Date.parse(iso) / 1000;
// The events of spec/dashboard-events.json run from 27 to 31 March 2026, London time.
const AFTER = at("2026-04-02T12:00:00Z");
const MIDWAY = at("2026-03-29T12:00:00Z");
// The last day with events, at 13:00 in London: periods ending today are still running.
const LAST = at("2026-03-31T12:00:00Z");
// When the installation began to keep visitors' network details: the middle of a day with events either side.
const UPGRADED = at("2026-03-29T13:00:00Z");
const config: Config = { version: "test", host: "server", secret: "s", secureCookies: false, eventsPerMinute: 0, maxBodyBytes: 65536 };

type EventRow = Record<string, string | number | null | undefined>;
async function insert(db: Db, row: EventRow) {
  const cols: string[] = [], params: Param[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    cols.push(k === "site" ? "site_id" : k);
    params.push(k === "visitor" || k === "visit" ? Buffer.from(String(v)) : v);
  }
  await db.run(`insert into events (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`, params);
}

const specEvents: EventRow[] = JSON.parse(readFileSync(new URL("../../spec/dashboard-events.json", import.meta.url), "utf8")).events;

/**
 * The spec events on two sites: site 1 recognises visitors for a day at a time, site 2 for a week. The
 * spec's visitors and visits are given the day in their names, which is what a daily salt does to real
 * ones: nobody is the same visitor on two days, and no visit crosses midnight.
 */
async function seed(second = "week") {
  const db = openDb(":memory:");
  const sites = sitesOf(db, () => AFTER);
  const one = await sites.create({ name: "Daily", timezone: TZ, saltInterval: "day" });
  const two = await sites.create({ name: "Weekly", timezone: TZ, saltInterval: second });
  let n = 0;
  for (const e of specEvents) await insert(db, { ...e, ...connection(e, n++), visitor: `${e.visitor}@${e.local_day}`, visit: `${e.visit}@${e.local_day}` });
  return { db, sites, one, two };
}

/**
 * What an installation upgraded part-way through 29 March holds: nothing about the connection on the events
 * before then, and from then on most of it for most events, never the same parts for all of them.
 */
function connection(e: EventRow, n: number): EventRow {
  if (Number(e.ts) < UPGRADED) return {};
  const pick = <T>(list: T[], step: number) => list[Math.floor(n / step) % list.length]!;
  return {
    tz: pick(["Europe/London", "Europe/London", "Asia/Hong_Kong", null], 1), asn: 64496 + (n % 3),
    network: pick(["Example Broadband Ltd", "Example Mobile", null, "Example University Network", "Example Broadband Ltd"], 1),
    http: pick(["HTTP/2", "HTTP/3", "HTTP/3"], 2), tls: pick(["TLSv1.3", "TLSv1.3", "TLSv1.2", null], 3), colo: pick(["LHR", "HKG", "FRA", null, "LHR"], 2),
  };
}

const day = (d: number) => zoned(2026, 3, d, 0, TZ); // day 32 is 1 April
const range = (siteId: number, from: number, to: number): Query => ({ siteId, from: day(from), to: day(to) });
const tables = ["summary_days", "summary_values", "summary_props"];
const dump = async (db: Db) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await db.all(`select * from ${t} order by 1, 2, 3, 4, 5`)] as const)));
const count = async (db: Db, table: string, siteId: number) => (await db.first<{ n: number }>(`select count(*) as n from ${table} where site_id = ?`, [siteId]))!.n;

const dims = [...Object.keys(dimensions), "entry"];
const eventNames = ["signup", "download", "search", "never sent"];

/** Every unfiltered result for every range of whole days, read with summaries and from the events alone. */
async function compareEverything(db: Db, site: Site, now: number) {
  let planned = 0;
  for (let from = 25; from <= 33; from++) {
    for (let to = from + 1; to <= 34; to++) {
      const q = range(site.id, from, to);
      const plan = await planSummary(db, site, q, now);
      if (plan) planned++;
      const label = `${from} to ${to}`;
      expect(await readStats(db, q, plan), `stats ${label}`).toEqual(await stats(db, q));
      expect(await readSeries(db, q, false, plan), `series ${label}`).toEqual(await series(db, q, false));
      expect(await readSeries(db, q, true, plan), `hourly series ${label}`).toEqual(await series(db, q, true));
      for (const bucket of ["day", "month"] as const) {
        expect(await readMeasures(db, q, bucket, true, plan), `${bucket} measures ${label}`).toEqual(await measures(db, q, bucket, true));
        // Asked for less, the views and visitors are the same; the summaries give the rest for nothing.
        const light = (list: Awaited<ReturnType<typeof measures>>) => list.map((m) => [m.day, m.hour, m.views, m.visitors]);
        expect(light(await readMeasures(db, q, bucket, false, plan)), `${bucket} light measures ${label}`).toEqual(light(await measures(db, q, bucket, false)));
      }
      for (const dim of dims) {
        for (const limit of [10, 3, 1_000_000]) {
          expect(await readBreakdown(db, q, dim, limit, plan), `${dim} ${limit} ${label}`).toEqual(await breakdown(db, q, dim, limit));
        }
      }
      for (const name of eventNames) {
        for (const perKey of [10, 2]) {
          expect(await readEventProps(db, q, name, perKey, plan), `${name} ${perKey} ${label}`).toEqual(await eventProps(db, q, name, perKey));
        }
      }
    }
    const since = day(from);
    const plan = await planSummary(db, site, { siteId: site.id, from: since, to: Infinity }, now);
    expect(await readDailyViews(db, site.id, since, plan), `daily views since ${from}`).toEqual(await dailyViews(db, site.id, since));
  }
  return planned;
}

afterEach(() => { vi.restoreAllMocks(); });
// Much here is compared range by range and dimension by dimension, which is slow when other test files run beside it.
vi.setConfig({ testTimeout: 90_000 });

describe("daily summaries", () => {
  it("give exactly what the events give once every day is summarised", async () => {
    const { db, sites, one } = await seed();
    // 27 March to 1 April: six days, the last of them without events.
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: 6, remaining: 0 });
    expect(await db.all("select local_day, exact from summary_days where site_id = ? order by 1", [one.id])).toEqual(
      [20260327, 20260328, 20260329, 20260330, 20260331, 20260401].map((local_day) => ({ local_day, exact: 1 })));
    expect(await db.first("select views, visitors, visits from summary_days where local_day = 20260401")).toEqual({ views: 0, visitors: 0, visits: 0 });

    expect(await planSummary(db, one, range(one.id, 27, 32), AFTER)).toEqual({ siteId: one.id, firstDay: 20260327, lastDay: 20260331, rest: null });
    // Days before the site's first event are known to be empty; today is always read from the events.
    expect(await planSummary(db, one, range(one.id, 20, 34), AFTER)).toEqual({ siteId: one.id, firstDay: 20260320, lastDay: 20260401, rest: { from: day(33), to: day(34) } });
    expect(await planSummary(db, one, range(one.id, 33, 34), AFTER), "today alone").toBeNull();
    expect(await planSummary(db, one, { siteId: one.id, from: day(27) + 3600, to: day(32) }, AFTER), "not whole days").toBeNull();
    expect(await planSummary(db, one, { siteId: one.id, from: day(27), to: day(32) - 60 }, AFTER), "not whole days").toBeNull();

    const planned = await compareEverything(db, one, AFTER);
    expect(planned).toBe(44); // every range but the one that is today alone

    // The comparison above covered the dimensions added later, on days from before them, after them and across both.
    const perDay = async (dim: string) => Object.fromEntries((await db.all<{ local_day: number; n: number }>(
      "select local_day, count(*) as n from summary_values where site_id = ? and dim = ? group by 1", [one.id, dim])).map((r) => [r.local_day, r.n]));
    for (const dim of ["timezone", "network", "http", "tls", "colo"]) {
      const rows = await perDay(dim);
      expect(Object.keys(rows).map(Number).sort(), dim).toEqual([20260329, 20260330, 20260331]);
      expect(await readBreakdown(db, range(one.id, 27, 29), dim, 10, await planSummary(db, one, range(one.id, 27, 29), AFTER)), dim).toEqual([]);
      expect((await readBreakdown(db, range(one.id, 27, 32), dim, 10, await planSummary(db, one, range(one.id, 27, 32), AFTER))).length, dim).toBeGreaterThan(1);
    }
    expect((await perDay("network"))[20260330]).toBe(3);
  }, 30_000);

  it("need no rebuilding after an upgrade: a day summarised before it says what its events say", async () => {
    // Summaries made by the version before: no rows at all for the dimensions it did not know.
    const { db, sites, one } = await seed();
    await db.run("update events set tz = null, asn = null, network = null, http = null, tls = null, colo = null where ts < ?", [day(31)]);
    await buildSummaries(db, sites, at("2026-03-31T12:00:00Z"), 60_000);
    await db.run("delete from summary_values where dim in ('timezone', 'network', 'http', 'tls', 'colo')");
    // The next day is summarised by this version, with the new values in it.
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: 2, remaining: 0 });
    for (const dim of ["timezone", "network", "http", "tls", "colo"]) {
      for (const [from, to] of [[27, 31], [27, 32], [30, 32], [27, 34]] as const) {
        const q = range(one.id, from, to), plan = await planSummary(db, one, q, AFTER);
        expect(plan, `${from} to ${to}`).not.toBeNull();
        expect(await readBreakdown(db, q, dim, 10, plan), `${dim} ${from} to ${to}`).toEqual(await breakdown(db, q, dim, 10));
      }
      expect(await breakdown(db, range(one.id, 27, 31), dim, 10), dim).toEqual([]);
      expect((await breakdown(db, range(one.id, 27, 32), dim, 10)).length, dim).toBeGreaterThan(0);
    }
  });

  it("add today, and days not summarised yet, from the events", async () => {
    const { db, sites, one } = await seed();
    expect(await buildSummaries(db, sites, MIDWAY, 60_000)).toEqual({ built: 2, remaining: 0 });
    expect(await planSummary(db, one, range(one.id, 27, 32), MIDWAY)).toEqual({ siteId: one.id, firstDay: 20260327, lastDay: 20260328, rest: { from: day(29), to: day(32) } });
    expect(await compareEverything(db, one, MIDWAY)).toBeGreaterThan(20);

    // A day later the 29th is over but nothing has summarised it yet: it is read from the events with today.
    const later = MIDWAY + 86400;
    expect(await planSummary(db, one, range(one.id, 27, 32), later)).toMatchObject({ lastDay: 20260328, rest: { from: day(29) } });
    await compareEverything(db, one, later);
    expect(await buildSummaries(db, sites, later, 60_000)).toEqual({ built: 1, remaining: 0 });
    expect(await planSummary(db, one, range(one.id, 27, 32), later)).toMatchObject({ lastDay: 20260329, rest: { from: day(30) } });
    await compareEverything(db, one, later);
  });

  it("are kept only for sites that recognise visitors for one day, and never used with filters", async () => {
    const { db, sites, one, two } = await seed();
    await buildSummaries(db, sites, AFTER, 60_000);
    for (const t of tables) {
      expect(await count(db, t, two.id), t).toBe(0);
      expect(await count(db, t, one.id), t).toBeGreaterThan(0);
    }
    expect(await planSummary(db, two, range(two.id, 27, 32), AFTER)).toBeNull();
    expect(await planSummary(db, one, { ...range(one.id, 27, 32), filters: [{ dim: "country", value: "GB" }] }, AFTER)).toBeNull();
    // Even if rows were there, a weekly site would not read them.
    await db.run("update summary_days set site_id = ? where site_id = ?", [two.id, one.id]);
    expect(await planSummary(db, two, range(two.id, 27, 32), AFTER)).toBeNull();
  });

  it("stop when the time allowed is used, and carry on the next time", async () => {
    const { db, sites } = await seed("day");
    // Both sites start on 27 March, so each has six days to summarise up to 1 April. The clock moves on
    // ten milliseconds every time it is read.
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 10));
    const first = await buildSummaries(db, sites, AFTER, 35);
    expect(first.built).toBeGreaterThan(0);
    expect(first.remaining).toBeGreaterThan(0);
    expect(first.built + first.remaining).toBe(12);
    expect(await db.first("select min(local_day) as first, count(*) as n from summary_days")).toEqual({ first: 20260327, n: first.built });
    vi.restoreAllMocks();
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: first.remaining, remaining: 0 });
    expect(await buildSummaries(db, sites, AFTER, 0)).toEqual({ built: 0, remaining: 0 });
    // No time at all starts nothing.
    await clearSummaries(db, 1);
    expect(await buildSummaries(db, sites, AFTER, 0)).toEqual({ built: 0, remaining: 6 });
  });

  it("change nothing when built twice, and come back the same after being cleared", async () => {
    const { db, sites, one, two } = await seed("day");
    await buildSummaries(db, sites, AFTER, 60_000);
    const before = await dump(db);
    expect(before.summary_values!.length).toBeGreaterThan(100);
    expect(before.summary_props!.length).toBeGreaterThan(20);
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: 0, remaining: 0 });
    expect(await dump(db)).toEqual(before);

    await clearSummaries(db, one.id);
    for (const t of tables) {
      expect(await count(db, t, one.id), t).toBe(0);
      expect(await count(db, t, two.id), t).toBeGreaterThan(0);
    }
    expect(await planSummary(db, one, range(one.id, 27, 32), AFTER)).toBeNull();
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: 6, remaining: 0 });
    expect(await dump(db)).toEqual(before);
  });

  it("never leave a day half built", async () => {
    const { db, sites, one } = await seed();
    // The last statement of the second day fails.
    let batches = 0;
    const failing: Db = { ...db, batch: (list) => db.batch(++batches === 2 ? [...list, { sql: "insert into no_such_table values (1)" }] : list) };
    await expect(buildSummaries(failing, sites, AFTER, 60_000)).rejects.toThrow("no_such_table");
    expect(await db.all("select local_day from summary_days")).toEqual([{ local_day: 20260327 }]);
    expect(await db.all("select distinct local_day from summary_values")).toEqual([{ local_day: 20260327 }]);
    expect(await db.all("select distinct local_day from summary_props")).toEqual([{ local_day: 20260327 }]);
    // The next run starts that day again.
    expect(await buildSummaries(db, sites, AFTER, 60_000)).toEqual({ built: 5, remaining: 0 });
    await compareEverything(db, one, AFTER);
  });

  it("leave a day to the events when its events carry another day", async () => {
    const { db, sites, one } = await seed();
    // As after a change of timezone: an event in the hours of the 28th that was filed under the 27th.
    await insert(db, { site: one.id, ts: day(28) + 600, local_day: 20260327, local_hour: 23, kind: 1, visitor: "odd", visit: "odd", path: "/" });
    await buildSummaries(db, sites, AFTER, 60_000);
    expect(await db.all("select local_day from summary_days where exact = 0")).toEqual([{ local_day: 20260328 }]);
    expect(await planSummary(db, one, range(one.id, 27, 32), AFTER)).toEqual({ siteId: one.id, firstDay: 20260327, lastDay: 20260327, rest: { from: day(28), to: day(32) } });
    expect(await planSummary(db, one, range(one.id, 28, 32), AFTER)).toBeNull();
    const q = range(one.id, 27, 32);
    expect(await readStats(db, q, await planSummary(db, one, q, AFTER))).toEqual(await stats(db, q));
  });

  it("give one point for a day that arrives from both the summaries and the events", async () => {
    const { db, sites, one } = await seed();
    await buildSummaries(db, sites, AFTER, 60_000);
    const q = range(one.id, 27, 30);
    const whole = await series(db, q, false);
    expect(whole.map((p) => p.day)).toEqual([20260327, 20260328, 20260329]);
    // A plan that reads the 28th from the summaries and then again, with the 29th, from the events.
    const overlapping = { siteId: one.id, firstDay: 20260327, lastDay: 20260328, rest: { from: day(28), to: day(30) } };
    const got = await readSeries(db, q, false, overlapping);
    expect(got.map((p) => p.day)).toEqual([20260327, 20260328, 20260329]);
    expect(got[0]).toEqual(whole[0]);
    expect(got[1]).toEqual({ ...whole[1]!, views: whole[1]!.views * 2, visitors: whole[1]!.visitors * 2 });
    expect(got[2]).toEqual(whole[2]);
    // The same holds for the chart's figures, by the day and by the month.
    const twice = await readMeasures(db, q, "day", true, overlapping);
    const once = await measures(db, q, "day", true);
    expect(twice.map((m) => m.day)).toEqual([20260327, 20260328, 20260329]);
    expect(twice[1]).toEqual({ ...once[1]!, views: once[1]!.views * 2, visitors: once[1]!.visitors * 2, visits: once[1]!.visits * 2, bounces: once[1]!.bounces * 2, duration: once[1]!.duration * 2 });
    expect(await readMeasures(db, q, "month", true, overlapping)).toHaveLength(1);
  });

  it("compare a period still running with the same stretch of the one before", async () => {
    const { db, sites, one } = await seed();
    await buildSummaries(db, sites, LAST, 60_000);
    // 29 to 31 March at 13:00 on the 31st is compared with 26 March to 13:00 on the 28th.
    const before = range(one.id, 26, 29), until = day(28) + 13 * 3600;
    const plan = await planSummary(db, one, before, LAST);
    expect(plan).toEqual({ siteId: one.id, firstDay: 20260326, lastDay: 20260328, rest: null });
    const raw = await stats(db, { ...before, to: until });
    const whole = await stats(db, before);
    expect(raw.views).toBeGreaterThan(0);
    expect(raw.views, "the afternoon of the 28th is left out").toBeLessThan(whole.views);

    const seen: string[] = [];
    const watched: Db = { ...db, all: (sql, params) => { seen.push(sql); return db.all(sql, params); }, first: (sql, params) => { seen.push(sql); return db.first(sql, params); } };
    const cut = await readStatsUntil(watched, one, before, plan, until);
    expect(cut.total).toEqual(raw);
    expect(cut.partDay).toBe(20260328);
    expect(cut.part).toEqual(await stats(db, { siteId: one.id, from: day(28), to: until }));
    // Whole days from the summaries; only the part day from the events, between its midnight and the cut.
    expect(seen.filter((sql) => /\bsummary_days\b/.test(sql))).toHaveLength(1);
    expect(seen.filter((sql) => /\bevents\b/.test(sql))).toHaveLength(2);
    seen.length = 0;
    for (const bucket of ["day", "month"] as const) {
      expect(await readMeasuresUntil(watched, before, bucket, true, plan, until, cut), bucket).toEqual(await measures(db, { ...before, to: until }, bucket, true));
    }
    expect(seen.filter((sql) => /\bevents\b/.test(sql)), "the part day is not read twice").toEqual([]);
    // By the hour, and without summaries, everything is read from the events up to the cut.
    expect(await readMeasuresUntil(db, before, "hour", true, plan, until, cut)).toEqual(await measures(db, { ...before, to: until }, "hour", true));
    expect(await readStatsUntil(db, one, before, null, until)).toEqual({ total: raw, part: null, partDay: 20260328 });
    expect(await readMeasuresUntil(db, before, "day", true, null, until, { part: null, partDay: 20260328 })).toEqual(await measures(db, { ...before, to: until }, "day", true));
    // A cut on the first day of the period leaves nothing for the summaries.
    const first = await readStatsUntil(db, one, before, plan, day(26) + 3600);
    expect(first.total).toEqual(await stats(db, { ...before, to: day(26) + 3600 }));
  });

  it("orders values as the database does", async () => {
    const db = openDb(":memory:");
    const sites = sitesOf(db, () => AFTER);
    const site = await sites.create({ name: "s", timezone: TZ, saltInterval: "day" });
    // Equal counts, so only the text decides. "\u{1F600}" sorts after "\uFF5E" by its bytes, before it in JavaScript.
    const values = ["b", "B", "é", "\u{1F600}", "\uFF5E", "a b", "", "Z"];
    for (const [i, v] of values.entries()) {
      for (const d of [27, 28]) {
        await insert(db, { site: site.id, ts: day(d) + 60 + i, local_day: 20260300 + d, local_hour: 0, kind: 1, visitor: `v${i}@${d}`, visit: `v${i}@${d}`, path: v || null });
        await insert(db, { site: site.id, ts: day(d) + 90 + i, local_day: 20260300 + d, local_hour: 0, kind: 2, name: "pick", visitor: `v${i}@${d}`, visit: `v${i}@${d}`,
          props: JSON.stringify({ [v || "empty"]: 1, choice: v || "none", n: i + 0.5 }) });
      }
    }
    for (const now of [day(28) + 7200, AFTER]) {
      await buildSummaries(db, sites, now, 60_000);
      const q = range(site.id, 27, 29);
      const plan = await planSummary(db, site, q, now);
      expect(plan).not.toBeNull();
      for (const limit of [3, 100]) expect(await readBreakdown(db, q, "path", limit, plan)).toEqual(await breakdown(db, q, "path", limit));
      const props = await readEventProps(db, q, "pick", 100, plan);
      expect(props).toEqual(await eventProps(db, q, "pick", 100));
      expect(props.find((p) => p.key === "n")).toMatchObject({ numeric: true, count: 16, sum: 64, avg: 4, min: 0.5, max: 7.5 });
    }
    await expect(readBreakdown(db, range(site.id, 27, 29), "visitor", 10, await planSummary(db, site, range(site.id, 27, 29), AFTER))).rejects.toThrow("unknown dimension");
  });
});

describe("pages with daily summaries", () => {
  function appFor(db: Db, sites: ReturnType<typeof sitesOf>, now: number) {
    const app = new Hono<Env>();
    app.onError((e, c) => failed(e, c, config));
    app.use("*", async (c, next) => { c.set("user", someone()); await next(); });
    app.use("*", gate({ sites, config }));
    app.route("/", dashboardRoutes({ db, config, now: () => now }));
    return (path: string, headers: Record<string, string> = {}) => app.request(`http://dash.example.com${path}`, { headers });
  }
  const paths = ["/", "/sites/1?period=custom&from=2026-03-27&to=2026-03-31", "/sites/1?period=30d", "/sites/1?period=12m",
    "/sites/1?period=7d&measure=visits", "/sites/1?period=30d&measure=bounce", "/sites/1?period=90d&measure=duration", "/sites/1?period=12m&measure=views",
    "/sites/1?period=custom&from=2026-03-29&to=2026-03-31&measure=visits", "/sites/1?period=custom&from=2026-03-30&to=2026-03-31", "/sites/1?period=yesterday&measure=bounce",
    "/sites/1?period=30d&event=signup",
    "/sites/1/panel?dim=entry&period=30d&all=1", "/sites/1/panel?dim=city&period=90d", "/sites/1/event?name=signup&period=30d",
    "/sites/1?period=30d&f=country:GB", "/sites/1?period=today", "/sites/2?period=30d"];

  it("show the same numbers as without them", async () => {
    for (const now of [AFTER, MIDWAY, LAST]) {
      const { db, sites } = await seed();
      const get = appFor(db, sites, now);
      const before: string[] = [];
      for (const p of paths) before.push(await (await get(p)).text());
      expect(before[1]).toContain("Sat 28 Mar");
      await buildSummaries(db, sites, now, 60_000);
      for (const [i, p] of paths.entries()) {
        const r = await get(p);
        expect(r.status, p).toBe(200);
        expect(await r.text(), p).toBe(before[i]);
      }
    }
  });

  it("do not read the events for days that are over", async () => {
    const { db, sites } = await seed();
    await buildSummaries(db, sites, AFTER, 60_000);
    const seen: string[] = [];
    const watched: Db = {
      ...db,
      all: (sql, params) => { seen.push(sql); return db.all(sql, params); },
      first: (sql, params) => { seen.push(sql); return db.first(sql, params); },
    };
    const get = appFor(watched, sitesOf(watched, () => AFTER), AFTER);
    expect((await get("/sites/1?period=custom&from=2026-03-01&to=2026-04-01")).status).toBe(200);
    expect((await get("/sites/1/panel?dim=entry&period=custom&from=2026-03-01&to=2026-04-01")).status).toBe(200);
    expect((await get("/sites/1/event?name=signup&period=custom&from=2026-03-01&to=2026-04-01")).status).toBe(200);
    expect(seen.length).toBeGreaterThan(10);
    // The one thing still asked of the events is who is here right now: the newest few minutes of the
    // site's index, however long the period on show.
    const fromEvents = seen.filter((sql) => /\bevents\b/.test(sql));
    expect(fromEvents).toHaveLength(1);
    expect(fromEvents[0]).toMatch(/from events where site_id = \? and ts >= \? and kind in \(1, 2\) group by 1$/);
    expect(fromEvents[0]).not.toMatch(/local_day|json_/);
    // With a filter, everything comes from the events again.
    seen.length = 0;
    await get("/sites/1?period=custom&from=2026-03-01&to=2026-04-01&f=country:GB");
    expect(seen.filter((sql) => /\bsummary_(values|props)\b/.test(sql))).toEqual([]);
    expect(seen.filter((sql) => /\bevents\b/.test(sql)).length).toBeGreaterThan(8);
  });

  it("keep a long period that ends today to a handful of questions", async () => {
    const { db, sites } = await seed();
    await buildSummaries(db, sites, AFTER, 60_000);
    const seen: string[] = [];
    const watched: Db = { ...db, all: (sql, params) => { seen.push(sql); return db.all(sql, params); }, first: (sql, params) => { seen.push(sql); return db.first(sql, params); } };
    const get = appFor(watched, sitesOf(watched, () => AFTER), AFTER);
    const page = await get("/sites/1?period=90d");
    expect(page.status).toBe(200);
    // The sites, two plans, the headline numbers of both periods, the chart's two series, who is here
    // now, and six panels. Of the events: today, the same hours of the last day before, and right now.
    expect(seen).toHaveLength(21);
    expect(seen.filter((sql) => /\bevents\b/.test(sql))).toHaveLength(12);
    // The chart of another measure asks one more thing of today, and nothing more of the past.
    seen.length = 0;
    await get("/sites/1?period=90d&measure=bounce");
    expect(seen).toHaveLength(22);
    // The properties of the most common event are fetched by the page once it is up.
    const follow = /id="p-props"[^>]* hx-get="([^"]+)"/.exec(await page.text())![1]!.replaceAll("&amp;", "&");
    seen.length = 0;
    expect((await get(follow, { "HX-Request": "true" })).status).toBe(200);
    expect(seen.length).toBeLessThanOrEqual(8);
  });

  it("ask for one thing at a time when reading the events", async () => {
    const { db } = await seed();
    let open = 0, most = 0;
    const slow = <T>(run: () => Promise<T>) => async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 1));
      try { return await run(); } finally { open--; }
    };
    const watched: Db = { ...db, all: (sql, params) => slow(() => db.all(sql, params))() as never, first: (sql, params) => slow(() => db.first(sql, params))() as never };
    const get = appFor(watched, sitesOf(watched, () => AFTER), AFTER);
    expect((await get("/sites/1?period=30d")).status).toBe(200);
    expect(most).toBe(1);
    expect((await get("/")).status).toBe(200);
    expect(most).toBe(1);
  });

  it("say the database is busy rather than that something broke", async () => {
    const { db, sites } = await seed();
    const busy = () => Promise.reject(new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window."));
    const refusing: Db = { ...db, all: (sql, params) => (/\bevents\b/.test(sql) ? busy() : db.all(sql, params)), first: (sql, params) => (/\bevents\b/.test(sql) ? busy() : db.first(sql, params)) };
    const get = appFor(refusing, sites, AFTER);
    for (const p of ["/", "/sites/1?period=90d", "/sites/1/panel?dim=path&period=90d", "/sites/1/event?name=signup", "/sites/1/realtime", "/sites/1/realtime/data"]) {
      // A browser gets a page that says so and offers to try again.
      const r = await get(p);
      expect(r.status, p).toBe(503);
      expect(r.headers.get("Retry-After")).toBe("5");
      const page = await r.text();
      for (const want of ["<!doctype html>", '<div class="code">Busy</div>', "<h1>The database is busy</h1>", "<p>Try again in a few seconds.</p>", '<a class="btn" href="">Try again</a>', '<a href="/">Go to sites</a>']) expect(page, p).toContain(want);
      // A part of a page gets one line, which is left unshown.
      const part = await get(p, { "HX-Request": "true" });
      expect([part.status, part.headers.get("Retry-After"), await part.text()], p).toEqual([503, "5", "The database is busy. Try again in a few seconds.\n"]);
    }
    // Any other failure is still a fault.
    const broken: Db = { ...db, all: () => Promise.reject(new Error("disk I/O error")), first: () => Promise.reject(new Error("disk I/O error")) };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fault = await appFor(broken, sitesOf(broken, () => AFTER), AFTER)("/sites/1");
    expect(fault.status).toBe(500);
    const said = await fault.text();
    expect(said).toContain("<h1>Something went wrong</h1>");
    expect(said).not.toContain("disk I/O error");
  });
});
