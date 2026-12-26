import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/core/sqlite.ts";
import { sitesOf } from "../src/core/sites.ts";
import { zoned } from "../src/core/time.ts";
import type { Config, Db, Param, Site } from "../src/core/types.ts";
import { breakdown, dailyViews, dimensions, eventProps, series, stats, type Query } from "../src/dashboard/query.ts";
import { dashboardRoutes } from "../src/dashboard/routes.ts";
import { buildSummaries, clearSummaries, planSummary, readBreakdown, readDailyViews, readEventProps, readSeries, readStats } from "../src/dashboard/summary.ts";

const TZ = "Europe/London";
const at = (iso: string) => Date.parse(iso) / 1000;
// The events of spec/dashboard-events.json run from 27 to 31 March 2026, London time.
const AFTER = at("2026-04-02T12:00:00Z");
const MIDWAY = at("2026-03-29T12:00:00Z");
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
  for (const e of specEvents) await insert(db, { ...e, visitor: `${e.visitor}@${e.local_day}`, visit: `${e.visit}@${e.local_day}` });
  return { db, sites, one, two };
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
    const app = new Hono<{ Variables: { user: { name: string; csrf: string } } }>();
    app.route("/", dashboardRoutes({ db, sites, config, now: () => now }));
    return (path: string) => app.request(`http://dash.example.com${path}`);
  }
  const paths = ["/", "/sites/1?period=custom&from=2026-03-27&to=2026-03-31", "/sites/1?period=30d", "/sites/1?period=12m",
    "/sites/1/panel?dim=entry&period=30d&all=1", "/sites/1/panel?dim=city&period=90d", "/sites/1/event?name=signup&period=30d",
    "/sites/1?period=30d&f=country:GB", "/sites/1?period=today", "/sites/2?period=30d"];

  it("show the same numbers as without them", async () => {
    for (const now of [AFTER, MIDWAY]) {
      const { db, sites } = await seed();
      const get = appFor(db, sites, now);
      const before: string[] = [];
      for (const p of paths) before.push(await (await get(p)).text());
      expect(before[1]).toContain("Sat 28 Mar 2026");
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
    expect(seen.filter((sql) => /\bevents\b/.test(sql))).toEqual([]);
    // With a filter, everything comes from the events again.
    seen.length = 0;
    await get("/sites/1?period=custom&from=2026-03-01&to=2026-04-01&f=country:GB");
    expect(seen.filter((sql) => /\bsummary_(values|props)\b/.test(sql))).toEqual([]);
    expect(seen.filter((sql) => /\bevents\b/.test(sql)).length).toBeGreaterThan(8);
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
    for (const p of ["/", "/sites/1?period=90d", "/sites/1/panel?dim=path&period=90d", "/sites/1/event?name=signup", "/sites/1/realtime/data"]) {
      const r = await get(p);
      expect(r.status, p).toBe(503);
      expect(await r.text()).toBe("The database is busy. Try again in a few seconds.\n");
      expect(r.headers.get("Retry-After")).toBe("5");
    }
    // Any other failure is still a fault.
    const broken: Db = { ...db, all: () => Promise.reject(new Error("disk I/O error")), first: () => Promise.reject(new Error("disk I/O error")) };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await appFor(broken, sitesOf(broken, () => AFTER), AFTER)("/sites/1")).status).toBe(500);
  });
});
