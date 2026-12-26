import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/core/sqlite.ts";
import type { Db, Param } from "../src/core/types.ts";
import {
  avgDuration, bounceRate, breakdown, countEvents, dailyViews, eventProps, NONE, realtime, series, stats, validDimension,
  type Filter, type Query,
} from "../src/dashboard/query.ts";

type EventRow = Record<string, string | number | null | undefined>;

/** Inserts one row of the events table. visitor and visit are given as text and stored as its bytes. */
async function insert(db: Db, row: EventRow) {
  const cols: string[] = [], params: Param[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    cols.push(k === "site" ? "site_id" : k);
    params.push(k === "visitor" || k === "visit" ? Buffer.from(String(v)) : v);
  }
  await db.run(`insert into events (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`, params);
}

// A small, hand-checkable dataset on site 1:
//
//   visitor A, visit 1 (day 1): / (from google, search) -> /pricing -> signup{plan:pro, seats:3, revenue:29}
//   visitor B, visit 2 (day 1): /pricing (direct)                      bounce
//   visitor C, visit 3 (day 2): /docs (from t.co, social) -> /         -> signup{plan:free, seats:1}
//   visitor D, visit 4 (day 2): /                                      bounce (A again, new salt)
//   a performance record and an identify record, which must not count as activity
const DAY1 = 1000000, DAY2 = 1086400;
async function seed() {
  const db = openDb(":memory:");
  const ev: EventRow[] = [
    { ts: DAY1 + 10, local_day: 20260101, local_hour: 9, kind: 1, visitor: "A", visit: "1", path: "/", ref_host: "google.com", channel: "search", country: "GB", browser: "Chrome" },
    { ts: DAY1 + 70, local_day: 20260101, local_hour: 9, kind: 1, visitor: "A", visit: "1", path: "/pricing", country: "GB", browser: "Chrome" },
    { ts: DAY1 + 130, local_day: 20260101, local_hour: 9, kind: 2, name: "signup", visitor: "A", visit: "1", path: "/pricing", country: "GB", browser: "Chrome",
      props: JSON.stringify({ plan: "pro", seats: 3, revenue: 29, trial: true }) },
    { ts: DAY1 + 500, local_day: 20260101, local_hour: 10, kind: 1, visitor: "B", visit: "2", path: "/pricing", channel: "direct", country: "US", browser: "Safari" },
    { ts: DAY1 + 501, local_day: 20260101, local_hour: 10, kind: 3, visitor: "B", visit: "2", path: "/pricing", country: "US", browser: "Safari", lcp: 1200 },
    { ts: DAY2 + 10, local_day: 20260102, local_hour: 9, kind: 1, visitor: "C", visit: "3", path: "/docs", ref_host: "t.co", channel: "social", country: "US", browser: "Chrome" },
    { ts: DAY2 + 40, local_day: 20260102, local_hour: 9, kind: 1, visitor: "C", visit: "3", path: "/", country: "US", browser: "Chrome" },
    { ts: DAY2 + 50, local_day: 20260102, local_hour: 9, kind: 2, name: "signup", visitor: "C", visit: "3", path: "/", country: "US", browser: "Chrome",
      props: JSON.stringify({ plan: "free", seats: 1, trial: false }) },
    { ts: DAY2 + 51, local_day: 20260102, local_hour: 9, kind: 4, visitor: "C", visit: "3", country: "US", browser: "Chrome", props: JSON.stringify({ tier: "x" }) },
    { ts: DAY2 + 900, local_day: 20260102, local_hour: 9, kind: 1, visitor: "D", visit: "4", path: "/", channel: "direct", browser: "Chrome" },
  ];
  for (const e of ev) await insert(db, { site: 1, ...e });
  // Another site's traffic must never leak into the first site's numbers.
  await insert(db, { site: 2, ts: DAY1 + 5, local_day: 20260101, local_hour: 0, kind: 1, visitor: "Z", visit: "9", path: "/other" });
  return db;
}

const all = (...filters: Filter[]): Query => ({ siteId: 1, from: 0, to: 2000000, filters });
const f = (dim: string, value: string): Filter => ({ dim, value });
const st = (views = 0, visitors = 0, visits = 0, bounces = 0, duration = 0) => ({ views, visitors, visits, bounces, duration });

describe("dashboard queries on a hand-checked data set", () => {
  it("counts the headline numbers", async () => {
    const db = await seed();
    const cases: [string, Query, ReturnType<typeof st>][] = [
      ["everything", all(), st(6, 4, 4, 2, 120 + 0 + 40 + 0)],
      ["day one only", { siteId: 1, from: 1000000, to: 1086400 }, st(3, 2, 2, 1, 120)],
      ["country US", all(f("country", "US")), st(3, 2, 2, 1, 40)],
      ["unknown country", all(f("country", NONE)), st(1, 1, 1, 1)],
      // A visit-level filter keeps every event of the visits that match.
      ["came from google", all(f("referrer", "google.com")), st(2, 1, 1, 0, 120)],
      ["fired signup", all(f("event", "signup")), st(4, 2, 2, 0, 160)],
      ["channel direct", all(f("channel", "direct")), st(2, 2, 2, 2)],
      // A page filter keeps only that page's rows.
      ["page /pricing", all(f("path", "/pricing")), st(2, 2, 2, 1, 60)],
      ["two filters", all(f("country", "US"), f("browser", "Chrome")), st(2, 1, 1, 0, 40)],
      ["no match", all(f("country", "FR")), st()],
      ["a dimension that does not exist is ignored", all(f("visitor", "A")), st(6, 4, 4, 2, 160)],
      ["another site", { siteId: 2, from: 0, to: 2000000 }, st(1, 1, 1, 1)],
    ];
    for (const [name, q, want] of cases) expect(await stats(db, q), name).toEqual(want);

    const s = st(0, 0, 4, 2, 160);
    expect([bounceRate(s), avgDuration(s)]).toEqual([0.5, 40]);
    expect([bounceRate(st()), avgDuration(st())]).toEqual([0, 0]);
    expect(await countEvents(db)).toBe(11);
  });

  it("groups by day and by hour", async () => {
    const db = await seed();
    expect(await series(db, all(), false)).toEqual([
      { day: 20260101, hour: -1, views: 3, visitors: 2 }, { day: 20260102, hour: -1, views: 3, visitors: 2 },
    ]);
    expect(await series(db, all(), true)).toEqual([
      { day: 20260101, hour: 9, views: 2, visitors: 1 }, { day: 20260101, hour: 10, views: 1, visitors: 1 },
      { day: 20260102, hour: 9, views: 3, visitors: 2 },
    ]);
  });

  it("breaks down by each dimension, entry pages included", async () => {
    const db = await seed();
    const cases: [string, Query, [string, number, number][]][] = [
      ["path", all(), [["/", 3, 3], ["/pricing", 2, 2], ["/docs", 1, 1]]],
      ["entry", all(), [["/", 2, 2], ["/docs", 1, 1], ["/pricing", 1, 1]]],
      ["referrer", all(), [["google.com", 1, 1], ["t.co", 1, 1]]],
      ["channel", all(), [["direct", 2, 2], ["search", 1, 1], ["social", 1, 1]]],
      ["country", all(), [["US", 2, 4], ["GB", 1, 3], ["", 1, 1]]],
      ["browser", all(), [["Chrome", 3, 7], ["Safari", 1, 1]]],
      ["event", all(), [["signup", 2, 2]]],
      ["path", all(f("event", "signup")), [["/", 2, 2], ["/docs", 1, 1], ["/pricing", 1, 1]]],
      ["region", all(), []],
    ];
    for (const [dim, q, want] of cases) {
      expect(await breakdown(db, q, dim, 10), `${dim} ${JSON.stringify(q.filters)}`)
        .toEqual(want.map(([value, visitors, count]) => ({ value, visitors, count })));
    }
    expect(await breakdown(db, all(), "path", 2)).toHaveLength(2);
    await expect(breakdown(db, all(), "visitor; drop table events", 10)).rejects.toThrow("unknown dimension");
    expect(validDimension("path")).toBe(true);
    for (const name of ["entry", "visitor", "toString", "__proto__", ""]) expect(validDimension(name), name).toBe(false);
  });

  it("summarises the properties of an event", async () => {
    const db = await seed();
    const props = await eventProps(db, all(), "signup", 10);
    expect(props.map((p) => p.key).sort()).toEqual(["plan", "revenue", "seats", "trial"]);
    const by = (key: string) => props.find((p) => p.key === key)!;
    expect(by("seats")).toMatchObject({ numeric: true, count: 2, sum: 4, avg: 2, min: 1, max: 3 });
    expect(by("revenue")).toMatchObject({ numeric: true, count: 1, sum: 29 });
    expect(by("plan").numeric).toBe(false);
    expect(by("plan").values).toEqual([{ value: "free", count: 1, visitors: 1 }, { value: "pro", count: 1, visitors: 1 }]);
    expect(by("trial").values).toEqual([{ value: "false", count: 1, visitors: 1 }, { value: "true", count: 1, visitors: 1 }]);

    const gb = await eventProps(db, all(f("country", "GB")), "signup", 10);
    expect(gb).toHaveLength(4);
    expect(gb[0]!.count).toBe(1);
    expect(await eventProps(db, all(), "missing", 10)).toEqual([]);
    expect((await eventProps(db, all(), "signup", 1)).every((p) => p.values.length === 1)).toBe(true);
  });

  it("reads the last half hour and the daily page views", async () => {
    const db = await seed();
    const rt = await realtime(db, 1, DAY2 + 960);
    // In the 5 minutes before: only visitor D. In the 30 before: C's three events and D's one; the identify
    // record does not count.
    expect(rt.active).toBe(1);
    expect(rt.recent).toHaveLength(4);
    expect(rt.recent[0]).toMatchObject({ path: "/", ts: DAY2 + 900, kind: 1, name: "", country: "", refHost: "" });
    expect([...rt.minutes.values()].reduce((a, b) => a + b, 0)).toBe(4);
    expect(rt.minutes.get(Math.floor((DAY2 + 900) / 60))).toBe(1);
    expect(await dailyViews(db, 1, 0)).toEqual(new Map([[20260101, 3], [20260102, 3]]));
    expect(await dailyViews(db, 1, DAY2)).toEqual(new Map([[20260102, 3]]));
  });
});

// The same events and the same answers as the Go edition is tested with: see spec/README.md.
interface SpecCase {
  name: string; call: string; site: number; from?: number; to?: number; filters?: Filter[]; hourly?: boolean; dim?: string; limit?: number;
  event?: string; valuesPerKey?: number; now?: number; since?: number; want: unknown;
}
const spec = (name: string) => JSON.parse(readFileSync(new URL(`../../spec/${name}`, import.meta.url), "utf8"));

describe("dashboard queries give the answers shared with the Go edition", async () => {
  const events: EventRow[] = spec("dashboard-events.json").events;
  const cases: SpecCase[] = spec("dashboard-results.json").cases;
  const db = openDb(":memory:");
  for (const e of events) await insert(db, e);

  async function run(c: SpecCase): Promise<unknown> {
    const q: Query = { siteId: c.site, from: c.from ?? 0, to: c.to ?? 0, filters: c.filters };
    switch (c.call) {
      case "stats": return stats(db, q);
      case "series": return series(db, q, c.hourly === true);
      case "breakdown": return breakdown(db, q, c.dim!, c.limit!);
      case "eventProps": return eventProps(db, q, c.event!, c.valuesPerKey!);
      case "realtime": {
        const rt = await realtime(db, c.site, c.now!);
        return { active: rt.active, minutes: Object.fromEntries(rt.minutes), recent: rt.recent };
      }
      case "dailyViews": return Object.fromEntries(await dailyViews(db, c.site, c.since ?? 0));
    }
    throw new Error(`unknown call ${c.call}`);
  }

  it("has a useful number of events and cases", () => {
    expect(events.length).toBeGreaterThan(150);
    expect(cases.length).toBeGreaterThan(50);
  });
  it.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    expect(await run(c)).toEqual(c.want);
  });
});
