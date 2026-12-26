import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { html } from "hono/html";
import { openDb } from "../src/core/sqlite.ts";
import { sitesOf } from "../src/core/sites.ts";
import { local } from "../src/core/time.ts";
import type { Config, Db, Param } from "../src/core/types.ts";
import { fixed, formatDuration, formatFloat, formatInt, sparkline } from "../src/dashboard/format.ts";
import { delta, filledSeries, siteCard } from "../src/dashboard/panels.ts";
import { days, encodeQuery, isoDay, parseFilters, parsePeriod, periodQuery, previous, queryString, saltNote } from "../src/dashboard/period.ts";
import { dashboardRoutes } from "../src/dashboard/routes.ts";
import { page, saltLabel } from "../src/dashboard/views.ts";

const at = (iso: string) => Date.parse(iso) / 1000;
const NOW = at("2026-06-15T13:30:00Z");

const baseConfig: Config = { version: "test", host: "server", secret: "s", secureCookies: false, eventsPerMinute: 0, maxBodyBytes: 65536 };

async function insert(db: Db, row: Record<string, string | number | null | undefined>) {
  const cols: string[] = [], params: Param[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    cols.push(k);
    params.push(k === "visitor" || k === "visit" ? Buffer.from(String(v)) : v);
  }
  await db.run(`insert into events (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`, params);
}

async function setup(config: Partial<Config> = {
  locationCredit: { text: "Geo credit", url: "https://geo.example" }, publicUrl: "https://stats.example.com/",
}) {
  const db = openDb(":memory:");
  const sites = sitesOf(db, () => NOW);
  const site = await sites.create({ name: "Demo <site>", timezone: "Europe/London", saltInterval: "day", domains: ["example.com"] });
  let ts = NOW - 600;
  const ev = async (kind: number, visitor: string, visit: string, path: string, more: Record<string, string | null> = {}) => {
    await insert(db, {
      site_id: site.id, ts, local_day: 20260615, local_hour: 14, kind, visitor, visit, path,
      country: "GB", browser: "Chrome", os: "Windows", device: "desktop", screen: "xl", lang: "en-GB", ...more,
    });
    ts += 30;
  };
  await ev(1, "A", "1", "/", { ref_host: "google.com", channel: "search" });
  await ev(1, "A", "1", "/pricing");
  await ev(2, "A", "1", "/pricing", { name: "signup", props: JSON.stringify({ plan: "<b>pro</b>", seats: 3 }) });
  await ev(1, "B", "2", "/<script>alert(1)</script>", { channel: "direct", country: null });

  const app = new Hono<{ Variables: { user: { name: string; csrf: string } } }>();
  app.use("*", async (c, next) => { c.set("user", { name: "admin <a>", csrf: "token-123" }); await next(); });
  app.route("/", dashboardRoutes({ db, sites, config: { ...baseConfig, ...config }, now: () => NOW }));
  const get = (path: string) => app.request(`http://dash.example.com${path}`);
  const body = async (path: string) => {
    const r = await get(path);
    const text = await r.text();
    expect(r.status, `${path}: ${text.slice(0, 200)}`).toBe(200);
    return text;
  };
  return { db, sites, site, get, body };
}

function has(page: string, ...wants: string[]) {
  for (const w of wants) expect(page).toContain(w);
}

describe("dashboard pages", () => {
  it("lists the sites", async () => {
    const { body } = await setup();
    const page = await body("/");
    has(page, "<title>Sites · goodwill</title>", "Demo &lt;site&gt;", "Visitors today", "<svg", "3 page views in 14 days", 'href="/sites/1"');
    // The location credit belongs beside location data, not on every page.
    expect(page).not.toContain("Geo credit");
    // The layout: who is signed in, a way to the settings, and a sign-out form that carries the session's token.
    has(page, 'href="/static/app.css"', 'src="/static/app.js"', 'src="/static/vendor/htmx.min.js"', "goodwill test",
      '<form method="post" action="/signout">', '<input type="hidden" name="csrf" value="token-123">', '<a href="/settings">Settings</a>',
      '<span class="who">admin &lt;a&gt;</span>');
  });

  it("says where to add a site when there is none", async () => {
    const db = openDb(":memory:");
    const app = new Hono<{ Variables: { user: { name: string; csrf: string } } }>();
    app.route("/", dashboardRoutes({ db, sites: sitesOf(db, () => NOW), config: baseConfig, now: () => NOW }));
    const page = await (await app.request("/")).text();
    has(page, "No sites yet", 'href="/settings"');
    // Without a signed-in person the layout shows no sign-out form.
    expect(page).not.toContain("/signout");
  });

  it("shows a site: tiles, chart, cards, filters", async () => {
    const { body } = await setup();
    let page = await body("/sites/1?period=today");
    has(page, "Demo &lt;site&gt;", '"visitors":[', '"timezone":"Europe/London"', '"hourly":true', "Bounce rate",
      "/pricing", "google.com", 'data-country="GB"', "signup", "Unknown", "Show as a table",
      'href="/sites/1?f=path%3A%2Fpricing&amp;period=today"', 'aria-current="page"', 'aria-current="true"',
      "Changes are against the day before.", "No earlier data", "Mon 15 Jun, 14:00",
      'hx-get="/sites/1/event?name=signup&amp;period=today" hx-target="#props"',
      'hx-get="/sites/1/panel?dim=entry&amp;period=today" hx-target="#card-pages" hx-swap="innerHTML"',
      'href="/sites/1?f=country%3A%28none%29&amp;period=today"');
    // Values that came from visitors are escaped wherever they appear.
    expect(page).not.toContain("<script>alert(1)</script>");
    has(page, "/&lt;script&gt;alert(1)&lt;/script&gt;");
    // Two visitors, two visits, three page views; one visit is a single page.
    has(page, '<div class="tile-value">2</div>', '<div class="tile-value">3</div>', '<div class="tile-value">50%</div>', '<div class="tile-value">30s</div>');
    // The chart's data is what static/app.js reads: one point per hour of the day, in unix seconds.
    const chart = JSON.parse(/<script type="application\/json" id="chart-data">(.*?)<\/script>/s.exec(page)![1]!);
    expect(Object.keys(chart)).toEqual(["x", "visitors", "views", "hourly", "timezone"]);
    expect(chart.x).toHaveLength(24);
    expect(chart.x[0]).toBe(at("2026-06-14T23:00:00Z"));
    expect(chart.visitors[14]).toBe(2);
    expect(chart.views[14]).toBe(3);
    expect(chart.views.reduce((a: number, b: number) => a + b, 0)).toBe(3);

    // One credit, as a link, in the Locations card only.
    expect(page.split("Geo credit")).toHaveLength(2);
    has(page, '<a href="https://geo.example" rel="noopener" target="_blank">Geo credit</a>');
    const credit = page.indexOf("Geo credit");
    expect(credit).toBeGreaterThan(page.indexOf('id="card-locations"'));
    expect(credit).toBeLessThan(page.indexOf('id="card-tech"'));

    page = await body("/sites/1?period=30d");
    has(page, "Visitors are recognised for one day at a time", "Changes are against the 30 days before.", "Mon 15 Jun 2026", '"hourly":false');
    expect(await body("/sites/1?period=today")).not.toContain("Visitors are recognised");

    page = await body("/sites/1?period=today&f=referrer:google.com&f=bogus:1");
    has(page, "Referrer: google.com", '<div class="tile-value">1</div>', '<input type="hidden" name="f" value="referrer:google.com">',
      'class="chip" href="/sites/1?period=today"', 'href="/sites/1?f=referrer%3Agoogle.com&amp;period=30d"',
      'href="/sites/1?f=referrer%3Agoogle.com&amp;f=path%3A%2Fpricing&amp;period=today"');
    expect(page).not.toContain("bogus");

    page = await body("/sites/1?period=custom&from=2026-06-01&to=2026-06-15");
    has(page, "1 Jun 2026 to 15 Jun 2026", 'value="2026-06-01"', 'value="2026-06-15"', "from=2026-06-01&amp;period=custom&amp;to=2026-06-15");
    has(await body("/sites/1?period=custom&from=2026-06-15&to=2026-06-01"), "Last 7 days");

    // A period with nothing in it points at the set-up page instead of drawing an empty chart.
    page = await body("/sites/1?period=yesterday");
    has(page, "Nothing recorded for this period yet", 'href="/sites/1/setup"');
    expect(page).not.toContain("chart-data");
  });

  it("serves the parts of a page on their own", async () => {
    const { body, get } = await setup();
    const city = await body("/sites/1/panel?dim=city&period=today");
    has(city, "Nothing recorded");
    expect(city, "an empty location breakdown carries no credit").not.toContain("Geo credit");
    expect(await body("/sites/1/panel?dim=country&period=today")).toContain("Geo credit");
    expect(await body("/sites/1/panel?dim=browser&period=today")).not.toContain("Geo credit");

    let page = await body("/sites/1/panel?dim=channel&period=today");
    has(page, "Search", "Direct", 'aria-pressed="true"', 'aria-pressed="false"', 'style="width: 100.0%"');
    expect(page, "a panel is a fragment, not a whole page").not.toContain("<html");
    has(await body("/sites/1/panel?dim=entry&period=today"), "Entry page", "Visits", 'title="Show only /"');
    has(await body("/sites/1/panel?dim=screen&period=today&all=1"), "Extra large (1280 to 1535 px)", "f=screen%3Axl");
    // Dimensions without a card of their own can still be listed.
    has(await body("/sites/1/panel?dim=host&period=today"), "Unknown");
    expect((await get("/sites/1/panel?dim=visitor")).status).toBe(400);
    expect((await get("/sites/1/panel")).status).toBe(400);

    page = await body("/sites/1/event?name=signup&period=today");
    has(page, "Properties of “signup”", "seats", "Total <strong>3</strong>", "&lt;b&gt;pro&lt;/b&gt;", "in 1 events");
    expect(page).not.toContain("<b>pro</b>");
    has(await body("/sites/1/event?name=nothing&period=today"), "This event was sent without properties in this period.");

    page = await body("/sites/1/realtime");
    has(page, "Demo &lt;site&gt; · Realtime", "Visitors in the last 5 minutes", "Latest activity", "signup", 'hx-trigger="every 5s"',
      'hx-get="/sites/1/realtime/data"', "Geo credit", '<td class="time">14:20:00</td>', "<span>14:01</span><span>14:30</span>", 'data-tip="14:20 · 2"');
    page = await body("/sites/1/realtime/data");
    has(page, "Page views and events per minute", "Busiest minute: 2.");
    expect(page).not.toContain("<html");
  });

  it("shows the tracking snippet and the site's settings", async () => {
    const { body, sites } = await setup();
    let page = await body("/sites/1/setup");
    expect(page).not.toContain("Geo credit");
    has(page, '&lt;script defer src="https://stats.example.com/script.js" data-website-id="', "One day at a time", "example.com",
      "Europe/London", "Full address and browser", "Not set", 'managed on the <a href="/settings">Settings</a> page');
    expect(page).not.toContain("goodwill site");
    expect(page).not.toContain("the address you are using now");
    await sites.newIngestKey(1);
    expect(await body("/sites/1/setup")).toContain("<td>Set</td>");

    // With no address configured, the one this request came to is offered.
    const other = await setup({});
    page = await other.body("/sites/1/setup");
    has(page, "http://dash.example.com/script.js", "<code>http://dash.example.com</code> is the address you are using now");
    expect(saltLabel("week")).toBe("One week at a time");
    expect(saltLabel("3d")).toBe("3 days at a time");
  });

  it("shows no credit when none is configured", async () => {
    const { body } = await setup({});
    expect(await body("/sites/1?period=today")).not.toContain('class="credit"');
    expect(await body("/sites/1/realtime")).not.toContain('class="credit"');
  });

  it("answers 404 for what is not there, and sets the headers", async () => {
    const { get } = await setup();
    for (const path of ["/sites/999", "/sites/abc", "/sites/1.5", "/sites/999/panel?dim=path", "/sites/999/event?name=x", "/sites/999/realtime",
      "/sites/999/realtime/data", "/sites/999/setup", "/nope", "/sites/1/nope"]) {
      expect((await get(path)).status, path).toBe(404);
    }
    const r = await get("/sites/1");
    expect(r.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Content-Type")).toBe("text/html; charset=UTF-8");
    expect((await get("/sites/1/realtime/data")).headers.get("Cache-Control")).toBe("no-store");
  });

  it("offers the layout to other pages", async () => {
    const out = String(await page({ title: "Sign <in>", config: baseConfig, body: html`<p>${"a & b"}</p>` }));
    has(out, "<!doctype html>", "<title>Sign &lt;in&gt; · goodwill</title>", "<p>a &amp; b</p>", '<a class="brand" href="/">goodwill</a>');
    expect(out).not.toContain("<form");
    // A body that is still being put together is waited for.
    const later = String(await page({ title: "t", config: baseConfig, body: Promise.resolve(html`<p>later</p>`) }));
    has(later, "<p>later</p>", "</html>");
  });
});

describe("periods", () => {
  const p = (query: string, tz = "Europe/London", now = NOW) => parsePeriod(new URLSearchParams(query), tz, now);

  it("are whole days in the site's timezone", () => {
    // 13:30 UTC is 14:30 in London, still 15 June.
    const cases: [string, string, string, number, boolean][] = [
      ["period=today", "2026-06-15", "2026-06-16", 1, true],
      ["period=yesterday", "2026-06-14", "2026-06-15", 1, true],
      ["", "2026-06-09", "2026-06-16", 7, false],
      ["period=nonsense", "2026-06-09", "2026-06-16", 7, false],
      ["period=30d", "2026-05-17", "2026-06-16", 30, false],
      ["period=90d", "2026-03-18", "2026-06-16", 90, false],
      ["period=12m", "2025-06-16", "2026-06-16", 365, false],
      ["period=custom&from=2026-03-28&to=2026-03-29", "2026-03-28", "2026-03-30", 2, true],
    ];
    for (const [query, start, end, n, hourly] of cases) {
      const got = p(query);
      expect([isoDay(got.first), isoDay(got.after), days(got), got.hourly], query).toEqual([start, end, n, hourly]);
      // Both ends are local midnight.
      for (const t of [got.start, got.end]) expect(local(t, "Europe/London"), query).toMatchObject({ hour: 0, minute: 0, second: 0 });
      expect(isoDay(local(got.start, "Europe/London"))).toBe(start);
      const prev = previous(got);
      expect(prev.end, query).toBe(got.start);
      expect(days(prev), query).toBe(days(got));
      expect(local(prev.start, "Europe/London").hour, query).toBe(0);
    }
    expect(p("").key).toBe("7d");
    expect(p("").label).toBe("Last 7 days");
    expect(p("period=today").start).toBe(at("2026-06-14T23:00:00Z"));
    // The day is the site's, not the server's: 23:30 UTC on the 15th is already the 16th in Hong Kong.
    expect(isoDay(p("period=today", "Asia/Hong_Kong", at("2026-06-15T23:30:00Z")).first)).toBe("2026-06-16");
    expect(isoDay(p("period=today", "America/New_York", at("2026-06-15T03:30:00Z")).first)).toBe("2026-06-14");
    // A year back from 29 February.
    expect(isoDay(p("period=12m", "UTC", at("2028-02-29T12:00:00Z")).first)).toBe("2027-03-02");
  });

  it("follow the clocks when they change", () => {
    // Clocks in London go forward at 01:00 UTC on 29 March 2026: that day has 23 hours.
    const spring = p("period=today", "Europe/London", at("2026-03-29T12:00:00Z"));
    expect([spring.start, spring.end]).toEqual([at("2026-03-29T00:00:00Z"), at("2026-03-29T23:00:00Z")]);
    expect([days(spring), spring.hourly]).toEqual([1, true]);
    expect([previous(spring).start, previous(spring).end]).toEqual([at("2026-03-28T00:00:00Z"), at("2026-03-29T00:00:00Z")]);

    const custom = p("period=custom&from=2026-03-28&to=2026-03-29");
    expect([custom.start, custom.end, days(custom)]).toEqual([at("2026-03-28T00:00:00Z"), at("2026-03-29T23:00:00Z"), 2]);
    expect(custom.label).toBe("28 Mar 2026 to 29 Mar 2026");

    // A week across the change is still seven days, and the week before it ends where this one starts.
    const week = p("", "Europe/London", at("2026-04-01T09:00:00Z"));
    expect([isoDay(week.first), week.start, week.end, days(week)]).toEqual(["2026-03-26", at("2026-03-26T00:00:00Z"), at("2026-04-01T23:00:00Z"), 7]);
    expect([previous(week).start, days(previous(week))]).toEqual([at("2026-03-19T00:00:00Z"), 7]);

    // They go back at 01:00 UTC on 25 October 2026: that day has 25 hours.
    const autumn = p("period=today", "Europe/London", at("2026-10-25T12:00:00Z"));
    expect([autumn.start, autumn.end, days(autumn)]).toEqual([at("2026-10-24T23:00:00Z"), at("2026-10-26T00:00:00Z"), 1]);
    expect(previous(autumn).start).toBe(at("2026-10-23T23:00:00Z"));
    // Just after midnight on the day itself.
    expect(p("period=yesterday", "Europe/London", at("2026-10-25T23:30:00Z")).end).toBe(at("2026-10-24T23:00:00Z"));
  });

  it("fill the chart with one point per hour or day across a clock change", async () => {
    const db = openDb(":memory:");
    const row = (ts: number, local_day: number, local_hour: number, visitor: string) =>
      insert(db, { site_id: 1, ts, local_day, local_hour, kind: 1, visitor, visit: visitor, path: "/" });
    await row(at("2026-03-29T00:30:00Z"), 20260329, 0, "a");
    await row(at("2026-03-29T01:30:00Z"), 20260329, 2, "b"); // 02:30 on the clock: 01:00 to 02:00 did not happen
    await row(at("2026-03-29T22:30:00Z"), 20260329, 23, "c");
    await row(at("2026-03-28T12:00:00Z"), 20260328, 12, "a");

    const spring = p("period=today", "Europe/London", at("2026-03-29T12:00:00Z"));
    let got = await filledSeries(db, periodQuery(spring, 1, []), spring);
    expect(got.chart.x).toHaveLength(23);
    expect(got.rows.map((r) => r.label).slice(0, 3)).toEqual(["Sun 29 Mar, 00:00", "Sun 29 Mar, 02:00", "Sun 29 Mar, 03:00"]);
    expect(got.rows.at(-1)!.label).toBe("Sun 29 Mar, 23:00");
    expect(got.chart.views.slice(0, 3)).toEqual([1, 1, 0]);
    expect(got.chart.views.at(-1)).toBe(1);
    expect(got.chart).toMatchObject({ hourly: true, timezone: "Europe/London" });

    const week = p("", "Europe/London", at("2026-04-01T09:00:00Z"));
    got = await filledSeries(db, periodQuery(week, 1, []), week);
    expect(got.rows.map((r) => r.label)).toEqual(["Thu 26 Mar 2026", "Fri 27 Mar 2026", "Sat 28 Mar 2026", "Sun 29 Mar 2026", "Mon 30 Mar 2026", "Tue 31 Mar 2026", "Wed 1 Apr 2026"]);
    expect(got.chart.views).toEqual([0, 0, 1, 3, 0, 0, 0]);
    expect(got.chart.visitors).toEqual([0, 0, 1, 3, 0, 0, 0]);
    // Every point is a local midnight, so one step is an hour short.
    expect(got.chart.x.map((t) => local(t, "Europe/London").hour)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(got.chart.x.slice(1).map((t, i) => t - got.chart.x[i]!)).toEqual([86400, 86400, 86400, 82800, 86400, 86400]);

    const autumn = p("period=today", "Europe/London", at("2026-10-25T12:00:00Z"));
    got = await filledSeries(db, periodQuery(autumn, 1, []), autumn);
    expect(got.chart.x).toHaveLength(25);
    expect(got.rows.map((r) => r.label).slice(0, 4)).toEqual(["Sun 25 Oct, 00:00", "Sun 25 Oct, 01:00", "Sun 25 Oct, 01:00", "Sun 25 Oct, 02:00"]);

    // The overview's two weeks of page views are counted by the same local days.
    const site = { id: 1, name: "s", timezone: "Europe/London" } as Parameters<typeof siteCard>[1];
    const card = await siteCard(db, site, at("2026-04-01T09:00:00Z"));
    expect([card.views, card.visitors, card.total]).toEqual([0, 0, 4]);
    expect(String(card.spark)).toContain("<polyline");
  });

  it("read filters and write query strings as the Go edition does", () => {
    const q = new URLSearchParams("f=path:/a+b&f=country:GB&f=path:/x&f=nope:1&f=event:&f=novalue&f=referrer:a:b");
    const filters = parseFilters(q);
    expect(filters).toEqual([{ dim: "path", value: "/a b" }, { dim: "country", value: "GB" }, { dim: "referrer", value: "a:b" }]);
    const today = p("period=today");
    expect(queryString(today, filters)).toBe("f=path%3A%2Fa+b&f=country%3AGB&f=referrer%3Aa%3Ab&period=today");
    expect(queryString(today, filters, "path", "")).toBe("f=country%3AGB&f=referrer%3Aa%3Ab&period=today");
    expect(queryString(today, filters, "country", "(none)")).toBe("f=path%3A%2Fa+b&f=referrer%3Aa%3Ab&f=country%3A%28none%29&period=today");
    expect(queryString(p("period=custom&from=2026-06-01&to=2026-06-15"), [])).toBe("from=2026-06-01&period=custom&to=2026-06-15");
    expect(encodeQuery([["period", "7d"], ["f", "path:/é'(x)*~!&=?#"]])).toBe("f=path%3A%2F%C3%A9%27%28x%29%2A~%21%26%3D%3F%23&period=7d");
  });

  it("explain how visitors add up over a long period", () => {
    const note = (saltInterval: string, query: string) => saltNote({ saltInterval }, p(query));
    expect(note("day", "period=today")).toBe("");
    expect(note("day", "")).toContain("one day at a time");
    expect(note("1d", "")).toContain("one day at a time");
    expect(note("week", "")).toBe("");
    expect(note("week", "period=30d")).toContain("one week at a time");
    expect(note("month", "period=30d")).toContain("one month at a time");
    expect(note("month", "")).toBe("");
    expect(note("3d", "")).toBe("Visitors are recognised for 3 days at a time, so someone who returns after that is counted again.");
    expect(note("30d", "period=30d")).toBe("");
  });
});

describe("formatting", () => {
  it("writes numbers as the Go edition does", () => {
    for (const [n, want] of [[0, "0"], [999, "999"], [1000, "1,000"], [1234567, "1,234,567"], [-4200, "-4,200"]] as const) expect(formatInt(n)).toBe(want);
    for (const [n, want] of [[3, "3"], [29.5, "29.5"], [1234.25, "1,234.25"], [2 / 3, "0.67"], [0.125, "0.12"], [-1234.5, "-1,234.5"]] as const) expect(formatFloat(n)).toBe(want);
    for (const [n, want] of [[0, "0s"], [59.4, "59s"], [59.5, "1m 00s"], [61, "1m 01s"], [3725, "1h 02m"]] as const) expect(formatDuration(n)).toBe(want);
    // A value exactly halfway goes to the even neighbour, as Go's %.1f does; everything else rounds to nearest.
    for (const [x, digits, want] of [[0.25, 1, "0.2"], [0.75, 1, "0.8"], [20.25, 1, "20.2"], [2.5, 0, "2"], [3.5, 0, "4"], [12.5, 0, "12"],
      [0.05, 1, "0.1"], [0.15, 1, "0.1"], [33.333333, 1, "33.3"], [100, 1, "100.0"], [66.66, 0, "67"]] as const) {
      expect(fixed(x, digits), `${x} to ${digits}`).toBe(want);
    }
  });

  it("works out the change from the period before", () => {
    expect(delta(150, 100, true)).toEqual({ delta: "50%", dir: "up", good: true });
    // A rising bounce rate is marked as bad.
    expect(delta(0.6, 0.4, false)).toEqual({ delta: "50%", dir: "up", good: false });
    expect(delta(50, 100, true)).toEqual({ delta: "50%", dir: "down", good: false });
    expect(delta(1001, 1000, true)).toEqual({ delta: "0%", dir: "flat", good: true });
    // No earlier data gives no change to show.
    expect(delta(5, 0, true).delta).toBe("");
  });

  it("draws the trend line", () => {
    const flat = String(sparkline(new Array(14).fill(0)));
    has(flat, '<svg class="spark" viewBox="0 0 120 28" width="120" height="28" aria-hidden="true">', 'points="4.0,24.0 12.6,24.0 ', '<circle cx="116.0" cy="24.0" r="4"/>');
    const rising = String(sparkline([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 16]));
    has(rising, "4.0,24.0 12.6,22.8 21.2,21.5 ", '<circle cx="116.0" cy="4.0" r="4"/>');
  });
});
