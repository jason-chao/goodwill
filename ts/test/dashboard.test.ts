import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { html } from "hono/html";
import { openDb } from "../src/core/sqlite.ts";
import { sitesOf } from "../src/core/sites.ts";
import { local } from "../src/core/time.ts";
import type { Config, Db, Param, Site } from "../src/core/types.ts";
import { fixed, formatDuration, formatFloat, formatInt } from "../src/dashboard/format.ts";
import { buildChart, delta, pointsChange, siteCard, tiles, valueLabel } from "../src/dashboard/panels.ts";
import {
  bucketOf, days, encodeQuery, isoDay, parseFilters, parseMeasure, parsePeriod, periodQuery, previous, rangeText, running, saltNote, viewQuery,
  type Measure, type Period, type View,
} from "../src/dashboard/period.ts";
import { measures } from "../src/dashboard/query.ts";
import { gate, type Env } from "../src/dashboard/gate.ts";
import { someone } from "./helpers.ts";
import { DASHBOARD_HEADERS, dashboardRoutes, failed } from "../src/dashboard/routes.ts";
import { page } from "../src/dashboard/views.ts";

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

  const app = new Hono<Env>();
  // As the whole program does around these routes: its headers on every answer, its page for a failure, someone signed in, and the gate.
  app.use("*", async (c, next) => { await next(); for (const [k, v] of Object.entries(DASHBOARD_HEADERS)) c.res.headers.set(k, v); });
  app.onError((e, c) => failed(e, c, { ...baseConfig, ...config }));
  app.use("*", async (c, next) => { c.set("user", someone("admin <a>")); await next(); });
  app.use("*", gate({ sites, config: { ...baseConfig, ...config } }));
  app.route("/", dashboardRoutes({ db, config: { ...baseConfig, ...config }, now: () => NOW }));
  const get = (path: string, headers: Record<string, string> = {}) => app.request(`http://dash.example.com${path}`, { headers });
  const body = async (path: string) => {
    const r = await get(path);
    const text = await r.text();
    expect(r.status, `${path}: ${text.slice(0, 200)}`).toBe(200);
    return text;
  };
  /** As htmx asks for a part of a page. */
  const part = async (path: string) => {
    const r = await get(path, { "HX-Request": "true" });
    const text = await r.text();
    expect(r.status, `${path}: ${text.slice(0, 200)}`).toBe(200);
    return text;
  };
  return { db, sites, site, get, body, part };
}

function has(page: string, ...wants: string[]) {
  for (const w of wants) expect(page).toContain(w);
}

describe("dashboard pages", () => {
  it("lists the sites", async () => {
    const { body } = await setup();
    const page = await body("/");
    has(page, "<title>Sites · goodwill</title>", "Demo &lt;site&gt;", "Visitors today", "Page views today", '<b class="num">3</b> in 14 days',
      "Page views, 2 Jun to today", 'href="/sites/1"', "<small>example.com</small>", 'href="/settings#add"');
    // Fourteen days of bars, the last of them today's, which is still filling up.
    expect(page.match(/<b[^>]* style="height:/g)).toHaveLength(14);
    has(page, '<b class="hatch" style="height:100.0%"></b></div>');
    // The location credit belongs beside location data, not on every page.
    expect(page).not.toContain("Geo credit");
    // The layout: who is signed in, a way to the settings, and a sign-out form that carries the session's token.
    has(page, 'href="/static/app.css?v=test"', 'src="/static/app.js?v=test"', 'src="/static/vendor/htmx.min.js"', "<span>goodwill test</span>",
      '<form method="post" action="/signout"><input type="hidden" name="csrf" value="token-123">', '<a href="/settings">Settings</a>',
      '<span class="who">admin &lt;a&gt;</span>', '<span class="me">Signed in as admin &lt;a&gt;</span>');
    // Nothing is loaded that the content policy would refuse: no script in the page itself, no chart library.
    expect(page).not.toMatch(/<script(?![^>]* src="\/static\/)/);
    expect(page).not.toContain("uplot");
  });

  it("says where to add a site when there is none", async () => {
    const db = openDb(":memory:");
    const app = new Hono<Env>();
    let user = someone();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.use("*", gate({ sites: sitesOf(db, () => NOW), config: baseConfig }));
    app.route("/", dashboardRoutes({ db, config: baseConfig, now: () => NOW }));
    let page = await (await app.request("/")).text();
    has(page, "No sites yet", 'href="/settings#add"', '<a href="/settings">Settings</a>');
    // Someone who has been given nothing is told whom to ask, and shown no way to add or to settings.
    user = someone("Jo Lindqvist", {});
    page = await (await app.request("/")).text();
    has(page, '<div class="none"><h1 class="huge">No sites yet</h1><p>Ask an administrator for access.</p></div>', '<span class="who">Jo Lindqvist</span>');
    for (const absent of ["/settings", "Add a site"]) expect(page, absent).not.toContain(absent);
    // Should a request ever arrive here with nobody signed in, it is given nothing, and the layout shows no sign-out form.
    user = undefined as never;
    const nobody = await app.request("/");
    expect(nobody.status).toBe(404);
    expect(await nobody.text()).not.toContain("/signout");
  });

  it("shows a site: sites and sections, period, tiles, panels", async () => {
    const { body, sites } = await setup();
    await sites.create({ name: "Other", timezone: "UTC" });
    let page = await body("/sites/1?period=today");
    // Every site in a row, this one marked, the others leading to the same view of themselves.
    has(page, '<a href="/sites/1?period=today" aria-current="true">Demo &lt;site&gt;</a>', '<a href="/sites/2?period=today">Other</a>',
      '<a href="/" class="add">All sites</a>', '<p class="domain">example.com</p>',
      '<a href="/sites/1" aria-current="page">Overview</a>', '<a href="/sites/1/realtime">Realtime</a>', '<a href="/sites/1/setup">Setup and settings</a>');
    // The periods, with the dates they come to; the date fields only for a custom range.
    has(page, '<a href="/sites/1?period=today" aria-current="true">Today</a>', '<a href="/sites/1?period=12m">Last 12 months</a>',
      '<a href="/sites/1?from=2026-06-15&amp;period=custom&amp;to=2026-06-15">Custom range</a>', '<span class="range num">Mon 15 Jun 2026, up to 14:30</span>');
    expect(page).not.toContain('type="date"');
    has(page, "No filters. Choose any row below to filter the whole page by it.");
    // Two visitors, two visits, three page views; one visit is a single page.
    const values = [...page.matchAll(/<span class="v num">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(values).toEqual(["2", "2", "3", "50%", "30s", "0"]);
    has(page, "no earlier figures", "Changes are for so far today against yesterday up to 14:30.",
      '<a class="tile yellow" href="/sites/1/realtime"><span class="t">Right now</span>', "visitors, last 5 minutes");
    // Rows are links that filter the page; values that came from visitors are escaped wherever they appear.
    has(page, '<a class="row" href="/sites/1?f=path%3A%2Fpricing&amp;period=today"><span class="lab">/pricing<small>filter by this</small></span>',
      "google.com", "United Kingdom", "Unknown", 'href="/sites/1?f=country%3A%28none%29&amp;period=today"',
      '<button type="button" role="tab" aria-selected="false" tabindex="-1" hx-get="/sites/1/panel?dim=entry&amp;period=today" hx-target="#p-pages" hx-swap="innerHTML">Entry pages</button>',
      '<div class="pivot" role="tablist" aria-label="Pages">', 'role="tabpanel"');
    expect(page).not.toContain("<script>alert(1)</script>");
    has(page, "/&lt;script&gt;alert(1)&lt;/script&gt;");
    // The panels in their order, and the properties of the most common event fetched once the page is up.
    const order = [...page.matchAll(/<section class="panel" id="p-([a-z]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["pages", "sources", "locations", "tech", "network", "events", "props"]);
    has(page, '<a class="props" href="/sites/1?event=signup&amp;period=today#p-props" hx-get="/sites/1/event?name=signup&amp;period=today" hx-target="#p-props" hx-swap="innerHTML" aria-current="true">Properties<span class="sr"> of signup</span></a>',
      '<section class="panel" id="p-props" aria-label="Event properties" hx-get="/sites/1/event?name=signup&amp;period=today" hx-trigger="load" hx-swap="innerHTML">');

    // One credit, as a link, in the Locations panel only.
    expect(page.split("Geo credit")).toHaveLength(2);
    has(page, '<a href="https://geo.example" rel="noopener" target="_blank">Geo credit</a>');
    const credit = page.indexOf("Geo credit");
    expect(credit).toBeGreaterThan(page.indexOf('id="p-locations"'));
    expect(credit).toBeLessThan(page.indexOf('id="p-tech"'));

    page = await body("/sites/1?period=30d");
    has(page, "Visitors are recognised for one day at a time", '<span class="range num">17 May to 15 Jun 2026</span>',
      "Today is still running, so changes compare these 30 days up to 14:30 with the 30 days before up to the same time on their last day.");
    expect(await body("/sites/1?period=today")).not.toContain("Visitors are recognised");
    has(await body("/sites/1?period=yesterday"), "Changes are against the day before.", '<span class="range num">Sun 14 Jun 2026</span>', "Nothing recorded in this period.");

    page = await body("/sites/1?period=today&f=referrer:google.com&f=country:GB&f=bogus:1");
    // Filters are named as the tables name things, and each can be taken off by a link that says what it does.
    has(page, '<span class="hint">Showing only</span>', '<span class="chip"><span>Referrer: google.com</span><a href="/sites/1?f=country%3AGB&amp;period=today" aria-label="Remove google.com filter">×</a></span>',
      '<span>Country: United Kingdom</span><a href="/sites/1?f=referrer%3Agoogle.com&amp;period=today" aria-label="Remove United Kingdom filter">×</a>',
      '<a class="linkbtn" href="/sites/1?period=today">Clear all</a>', 'href="/sites/1?f=referrer%3Agoogle.com&amp;f=country%3AGB&amp;period=30d"',
      'href="/sites/1?f=referrer%3Agoogle.com&amp;f=country%3AGB&amp;f=path%3A%2Fpricing&amp;period=today"',
      // The row that is the filter takes it off again.
      '<a class="row" href="/sites/1?f=referrer%3Agoogle.com&amp;period=today" aria-current="true"><span class="lab">United Kingdom<small>remove filter</small></span>',
      // Another site is offered without filters that name this site's things.
      '<a href="/sites/2?period=today">Other</a>');
    expect([...page.matchAll(/<span class="v num">([^<]*)<\/span>/g)][0]![1]).toBe("1");
    expect(page).not.toContain("bogus");

    page = await body("/sites/1?period=custom&from=2026-06-01&to=2026-06-15&f=country:GB&measure=views");
    has(page, '<span class="range num">1 to 15 Jun 2026</span>', '<input type="date" name="from" value="2026-06-01" required>', '<input type="date" name="to" value="2026-06-15" required>',
      '<input type="hidden" name="f" value="country:GB">', '<input type="hidden" name="measure" value="views">', "from=2026-06-01&amp;measure=views&amp;period=custom&amp;to=2026-06-15",
      '<a href="/sites/1?f=country%3AGB&amp;from=2026-06-01&amp;measure=views&amp;period=custom&amp;to=2026-06-15" aria-current="true">Custom range</a>');
    has(await body("/sites/1?period=custom&from=2026-06-15&to=2026-06-01"), '<a href="/sites/1?period=7d" aria-current="true">Last 7 days</a>');
  });

  it("charts the measure that is chosen", async () => {
    const { body } = await setup();
    let page = await body("/sites/1?period=today");
    // Visitors unless another is asked for; each of the five tiles is a link that chooses its own.
    has(page, '<a class="tile blue" href="/sites/1?period=today" aria-current="true">', '<h2 id="chart-title">Visitors per hour</h2>', '<i class="c-blue"></i>This period',
      '<a class="tile ink" href="/sites/1?measure=visits&amp;period=today">', '<a class="tile red" href="/sites/1?measure=views&amp;period=today">',
      '<a class="tile neutral" href="/sites/1?measure=bounce&amp;period=today">', '<a class="tile neutral" href="/sites/1?measure=duration&amp;period=today">');
    expect(page.match(/class="tile [a-z]+" href="[^"]*" aria-current/g)).toHaveLength(1);
    for (const [measure, title, colour, value] of [["visits", "Visits per hour", "ink", "2 visits"], ["views", "Page views per hour", "red", "3 page views"],
      ["bounce", "Bounce rate per hour", "mid", "50% bounce rate"], ["duration", "Visit duration per hour", "mid", "30s visit duration"]] as const) {
      page = await body(`/sites/1?period=today&measure=${measure}`);
      has(page, `<h2 id="chart-title">${title}</h2>`, `<i class="c-${colour}"></i>This period`, `<pattern id="h-${colour}"`, `data-now="${value}`);
      expect(page.match(/class="tile [a-z]+" href="[^"]*" aria-current/g), measure).toEqual([`class="tile ${measure === "visits" ? "ink" : measure === "views" ? "red" : "neutral"}" href="/sites/1?measure=${measure}&amp;period=today" aria-current`]);
      // The choice is carried by every link that keeps the view.
      has(page, `href="/sites/1?measure=${measure}&amp;period=30d"`, `f=path%3A%2Fpricing&amp;measure=${measure}&amp;period=today`, `hx-get="/sites/1/panel?dim=entry&amp;measure=${measure}&amp;period=today"`);
    }
    has(await body("/sites/1?period=today&measure=nonsense"), '<h2 id="chart-title">Visitors per hour</h2>');
  });

  it("draws the chart without script, with its figures as a table", async () => {
    const { body } = await setup();
    const page = await body("/sites/1?period=today");
    // One place for each hour of the day. Those to come are left blank, and said to be so.
    expect(page.match(/<rect class="slot"/g)).toHaveLength(24);
    has(page, 'data-label="14:00 to 14:30 (this hour, so far)" data-now="2 visitors · 3 page views" data-prev="yesterday, up to 14:30: 0"',
      'data-label="15:00 to 16:00" data-now="still to come" data-prev=""', "15:00 onwards: still to come", '<line class="future"',
      "Today up to 14:30. Hours still to come are left blank. Point at an hour, or use the arrow keys, for its values.",
      "<span><i class=\"prev\"></i>Yesterday, up to 14:30</span>", '<span><i class="hatch c-blue"></i>This hour so far</span>');
    // One bar is drawn: the hour that has something in it, hatched because it is not over.
    expect(page.match(/<rect class="cur [^"]*"/g)).toEqual(['<rect class="cur h-blue"']);
    has(page, 'style="fill:url(#h-blue)"', 'id="chart" tabindex="0" role="group"');
    // The same figures as a table, behind a control that needs no script.
    has(page, '<details class="astable"><summary><span class="closed">Show as a table</span>', '<th scope="col">Hour</th><th scope="col" class="r">Visitors, this period</th><th scope="col" class="r">Visitors, yesterday, up to 14:30</th>',
      '<tr><td>14:00 to 14:30 (this hour, so far)</td><td class="r num">2</td><td class="r num">0</td></tr>',
      '<tr><td>23:00 to 00:00</td><td class="r num">still to come</td><td class="r num"></td></tr>');
    expect(page.match(/<tr><td>\d\d:00 to /g)).toHaveLength(24);

    const week = await body("/sites/1");
    has(week, '<h2 id="chart-title">Visitors per day</h2>', 'data-label="Mon 15 Jun (today, so far)"', "<span><i class=\"prev\"></i>7 days before</span>", "Today so far",
      '<th scope="col">Day</th>', "9 to 15 Jun 2026. Point at a day, or use the arrow keys, for its values.");
    expect(week.match(/<rect class="slot"/g)).toHaveLength(7);
    const year = await body("/sites/1?period=12m");
    has(year, '<h2 id="chart-title">Visitors per month</h2>', 'data-label="Jun 2026 (this month, so far)"', '<th scope="col">Month</th>');
    expect(year.match(/<rect class="slot"/g)).toHaveLength(13);
  });

  it("serves the parts of a page on their own to htmx, and as whole pages to a browser", async () => {
    const { body, get, part } = await setup();
    const city = await part("/sites/1/panel?dim=city&period=today");
    has(city, "Nothing recorded in this period.");
    expect(city, "an empty location breakdown carries no credit").not.toContain("Geo credit");
    expect(await part("/sites/1/panel?dim=country&period=today")).toContain("Geo credit");
    expect(await part("/sites/1/panel?dim=browser&period=today")).not.toContain("Geo credit");

    let page = await part("/sites/1/panel?dim=channel&period=today");
    has(page, "Search", "Direct", 'aria-selected="true" tabindex="0" hx-get="/sites/1/panel?dim=channel&amp;period=today"', 'aria-selected="false"', 'style="width:100.0%"');
    expect(page, "a panel is a fragment, not a whole page").not.toContain("<html");
    has(await part("/sites/1/panel?dim=entry&period=today"), "<span>Entry page</span><span>Visitors</span><span>Visits</span>", 'href="/sites/1?f=path%3A%2F&amp;period=today"');
    has(await part("/sites/1/panel?dim=screen&period=today&all=1"), "Extra large (1280 to 1535 px)", "f=screen%3Axl");
    // Dimensions without a panel of their own can still be listed.
    has(await part("/sites/1/panel?dim=host&period=today"), "Unknown");
    expect((await get("/sites/1/panel?dim=visitor")).status).toBe(400);
    expect((await get("/sites/1/panel")).status).toBe(400);
    // Opened in a browser, the same address is a page.
    page = await body("/sites/1/panel?dim=channel&period=today");
    has(page, "<!doctype html>", "<title>Demo &lt;site&gt; · Sources · goodwill</title>", '<section class="panel solo" id="p-sources"', "Search", 'href="/sites/1?period=today">Back to the overview</a>');

    page = await part("/sites/1/event?name=signup&period=today");
    has(page, "<h2>Event properties</h2>", "Sent with “signup”.", '<h3>seats <span class="sub">a number, in 1 event</span></h3>', '<b class="num">3</b><span>Total</span>',
      '<h3>plan <span class="sub">in 1 event</span></h3>', '<span class="lab">&lt;b&gt;pro&lt;/b&gt;</span>');
    expect(page).not.toContain("<b>pro</b>");
    expect(page).not.toContain("<html");
    has(await part("/sites/1/event?name=nothing&period=today"), "This event was sent without properties in this period.");
    // The address of an event's properties, opened directly, is a whole page in the same dress.
    page = await body("/sites/1/event?name=signup&period=today");
    has(page, "<!doctype html>", 'href="/static/app.css?v=test"', "<title>Demo &lt;site&gt; · Event properties · goodwill</title>", '<section class="panel solo" id="p-props" aria-label="Event properties">',
      "Sent with “signup”.", '<b class="num">3</b><span>Total</span>', 'href="/sites/1?event=signup&amp;period=today">Back to the overview</a>', '<a href="/sites/1" aria-current="page">Overview</a>');
    // On the overview, asking for an event puts its properties in the page and marks its button.
    page = await body("/sites/1?period=today&event=signup");
    has(page, '<section class="panel" id="p-props" aria-label="Event properties"><h2>Event properties</h2>', "Sent with “signup”.", '<b class="num">3</b><span>Total</span>',
      'hx-swap="innerHTML" aria-current="true">Properties<span class="sr"> of signup</span>');
    expect(page).not.toContain('hx-trigger="load"');
  });

  it("shows the last half hour, and refreshes its parts", async () => {
    const { body, part } = await setup();
    let page = await body("/sites/1/realtime");
    has(page, "<title>Demo &lt;site&gt; · Realtime · goodwill</title>", '<a href="/sites/1/realtime" aria-current="page">Realtime</a>',
      "Updates every 5 seconds", 'Last updated <span class="num" id="rt-clock">14:30:00</span>', 'id="rt-pause" aria-pressed="false" data-script hidden>Pause</button>',
      '<div id="rt-poll" hx-get="/sites/1/realtime/data" hx-trigger="every 5s" hx-swap="none"></div>',
      '<span class="t">Visitors</span><span class="v num">0</span><span class="c">in the last 5 minutes</span>',
      '<span class="t">Page views and events</span><span class="v num">4</span><span class="c">in the last 30 minutes</span>',
      "at most 2 in a minute", "<span>14:01</span><span>tallest bar: 2</span><span>14:30, now</span>", "Latest activity",
      '<span class="num">14:21:00</span><span>Event: signup</span><span>/pricing</span><span class="d">United Kingdom</span>', "<span>Page view</span>", "Geo credit",
      // The same figures as a table.
      '<tr><td class="num">14:20</td><td class="r num">2</td></tr>', '<details class="astable">');
    expect(page.match(/<div class="bars" role="img"[^>]*>(<b[^>]*><\/b>){30}<\/div>/)).not.toBeNull();
    // What is fetched every few seconds replaces each part by its id, and is not a page.
    page = await part("/sites/1/realtime/data");
    for (const id of ["rt-tiles", "rt-chart", "rt-table", "rt-act", "rt-clock"]) has(page, `id="${id}"`);
    expect(page.match(/hx-swap-oob="true"/g)).toHaveLength(5);
    expect(page).not.toContain("<html");
    expect(page).not.toContain("rt-pause");
  });

  it("shows visitors' networks and connections: panels, tabs, filters and the latest activity", async () => {
    const { db, body, part } = await setup();
    const more = (visitor: string, network: string | null, rest: Record<string, string | number | null>) => insert(db, {
      site_id: 1, ts: NOW - 120, local_day: 20260615, local_hour: 14, kind: 1, visitor, visit: visitor, path: "/", country: "GB", browser: "Firefox", network, ...rest });
    await more("N1", "Example Broadband Ltd", { tz: "Europe/London", asn: 64496, http: "HTTP/3", tls: "TLSv1.3", colo: "LHR" });
    await more("N2", "Example Broadband Ltd", { tz: "Europe/London", asn: 64496, http: "HTTP/2", tls: "TLSv1.3", colo: "LHR" });
    await more("N3", "Example <b>Mobile</b> & Co", { tz: "Asia/Hong_Kong", asn: 64497, http: "HTTP/3", tls: "TLSv1.2", colo: "HKG" });

    let page = await body("/sites/1?period=today");
    // The network panel sits between technology and events, and lists operators first.
    const network = page.slice(page.indexOf('id="p-network"'), page.indexOf('id="p-events"'));
    has(network, "<h2>Network</h2>", '<div class="pivot" role="tablist" aria-label="Network">',
      '<span>Network</span><span>Visitors</span>', "Example Broadband Ltd", "Example &lt;b&gt;Mobile&lt;/b&gt; &amp; Co",
      'href="/sites/1?f=network%3AExample+Broadband+Ltd&amp;period=today"');
    expect([...network.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["Operators", "HTTP", "TLS", "Data centres"]);
    // Events from before these were kept are left out, not listed as unknown; the number is shown nowhere.
    expect(network).not.toContain("Unknown");
    expect(page).not.toContain("64496");
    const locations = page.slice(page.indexOf('id="p-locations"'), page.indexOf('id="p-tech"'));
    expect([...locations.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["Countries", "Regions", "Cities", "Timezones"]);

    // Each of the others as its own tab.
    has(await part("/sites/1/panel?dim=timezone&period=today"), "<span>Timezone</span><span>Visitors</span>", "Europe/London", "Asia/Hong_Kong", "f=timezone%3AEurope%2FLondon",
      'aria-selected="true" tabindex="0" hx-get="/sites/1/panel?dim=timezone&amp;period=today"');
    has(await part("/sites/1/panel?dim=http&period=today"), "<span>HTTP</span><span>Visitors</span>", "HTTP/3", "HTTP/2", "f=http%3AHTTP%2F3");
    has(await part("/sites/1/panel?dim=tls&period=today"), "<span>TLS</span><span>Visitors</span>", "TLSv1.3", "TLSv1.2", "f=tls%3ATLSv1.3");
    has(await part("/sites/1/panel?dim=colo&period=today"), "<span>Data centre</span><span>Visitors</span>", "LHR", "HKG", "f=colo%3ALHR");
    for (const dim of ["timezone", "network", "http", "tls", "colo"]) expect(await part(`/sites/1/panel?dim=${dim}&period=today`), dim).not.toContain("Geo credit");
    expect((await part("/sites/1/panel?dim=asn&period=today").catch(() => "refused"))).toBe("refused");

    // As filters, with their names on the chips.
    page = await body("/sites/1?period=today&f=network:Example+Broadband+Ltd&f=timezone:Europe/London&f=http:HTTP/3&f=tls:TLSv1.3&f=colo:LHR");
    for (const chip of ["Network: Example Broadband Ltd", "Timezone: Europe/London", "HTTP: HTTP/3", "TLS: TLSv1.3", "Data centre: LHR"]) has(page, `<span class="chip"><span>${chip}</span>`);
    const visitors = (text: string) => [...text.matchAll(/<span class="v num">([^<]*)<\/span>/g)][0]![1];
    has(page, 'aria-label="Remove Example Broadband Ltd filter"');
    expect(visitors(page)).toBe("1");
    page = await body("/sites/1?period=today&f=network:Example+Broadband+Ltd");
    expect(visitors(page)).toBe("2");
    expect(page.slice(page.indexOf('id="p-network"'), page.indexOf('id="p-events"'))).not.toContain("Mobile");

    // The latest activity names the network, and leaves the place empty where it is not known.
    page = await body("/sites/1/realtime");
    has(page, "<span>Browser</span><span>Came from</span><span>Network</span></li>",
      '<span class="d">Firefox</span><span class="d">Direct</span><span class="d">Example Broadband Ltd</span></li>',
      '<span class="d">Chrome</span><span class="d">google.com</span><span class="d"></span></li>');
  });

  it("gives the properties of an event a row of their own, side by side", async () => {
    const { part } = await setup();
    const page = await part("/sites/1/event?name=signup&period=today");
    has(page, '<div class="propgrid"><div><h3>plan ', "</div><div><h3>seats ");
    expect(page.match(/<div><h3>/g)).toHaveLength(2);
  });

  it("waits for the first visit of a site that has had none", async () => {
    const { body, sites, db } = await setup();
    const fresh = await sites.create({ name: "Fresh", timezone: "UTC", domains: ["fresh.example.com"] });
    let page = await body(`/sites/${fresh.id}?period=30d`);
    has(page, "<h2>Waiting for the first visit</h2>", "Fresh was added on 15 Jun 2026 and nothing has been recorded yet.", "every page of fresh.example.com",
      "No events have arrived yet. Last checked at 13:30.", `<a class="btn" href="/sites/${fresh.id}">Check again</a>`, `<a href="/sites/${fresh.id}/setup">Open setup and settings</a>`,
      `&lt;script defer src=&quot;https://stats.example.com/script.js&quot; data-website-id=&quot;${fresh.publicId}&quot;&gt;&lt;/script&gt;`, 'data-copy="snippet" hidden>Copy</button>',
      `<a href="/sites/${fresh.id}?period=30d" aria-current="true">Fresh</a>`);
    for (const absent of ['class="tiles"', 'id="chart"', 'class="panels"', "No filters"]) expect(page, absent).not.toContain(absent);
    // One event, however old, and the page is the usual one: a period with nothing in it says so panel by panel.
    await insert(db, { site_id: fresh.id, ts: NOW - 90 * 86400, local_day: 20260317, local_hour: 13, kind: 1, visitor: "x", visit: "x", path: "/" });
    page = await body(`/sites/${fresh.id}?period=30d`);
    expect(page).not.toContain("Waiting for the first visit");
    has(page, 'class="tiles"', 'id="chart"');
    expect(page.split("Nothing recorded in this period.")).toHaveLength(7);
    has(page, "Choose “Properties” beside an event to see what was sent with it.");
  });

  it("shows no credit when none is configured", async () => {
    const { body } = await setup({});
    expect(await body("/sites/1?period=today")).not.toContain('class="credit"');
    expect(await body("/sites/1/realtime")).not.toContain('class="credit"');
  });

  it("answers 404 with a page for what is not there, and sets the headers", async () => {
    const { get } = await setup();
    for (const path of ["/sites/999", "/sites/abc", "/sites/1.5", "/sites/999/panel?dim=path", "/sites/999/event?name=x", "/sites/999/realtime",
      "/sites/999/realtime/data", "/sites/1/nope"]) {
      expect((await get(path)).status, path).toBe(404);
    }
    const missing = await get("/sites/999");
    const page = await missing.text();
    has(page, "<!doctype html>", '<div class="code">Not found</div>', "<h1>There is nothing at this address</h1>", "The page may have moved, or the site may have been removed.",
      '<a class="btn" href="/">Go to sites</a>', "Signed in as admin");
    expect(page).not.toContain("Try again");
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    // A part of a page that is not there is a word, not a page inside a page.
    const partial = await get("/sites/999/panel?dim=path", { "HX-Request": "true" });
    expect([partial.status, await partial.text()]).toEqual([404, "not found\n"]);
    const r = await get("/sites/1");
    expect(r.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Content-Type")).toBe("text/html; charset=UTF-8");
    expect((await get("/sites/1/realtime/data")).headers.get("Cache-Control")).toBe("no-store");
  });

  it("offers the layout to other pages", async () => {
    const out = String(await page({ title: "Sign <in>", config: baseConfig, body: html`<p>${"a & b"}</p>` }));
    has(out, "<!doctype html>", "<title>Sign &lt;in&gt; · goodwill</title>", "<p>a &amp; b</p>", '<a class="brand" href="/"><i></i>goodwill</a>', '<main>\n<div class="wrap">');
    // Without anyone signed in the only form is the footer's choice of theme.
    expect(out.match(/<form /g)).toEqual(['<form ']);
    has(out, '<form class="themes" method="post" action="/theme">');
    expect(out).not.toContain("Signed in as");
    // A body that is still being put together is waited for.
    const later = String(await page({ title: "t", config: baseConfig, body: Promise.resolve(html`<p>later</p>`) }));
    has(later, "<p>later</p>", "</html>");
    // A page that fills the window has no top bar and lays itself out.
    const bleed = String(await page({ title: "t", config: baseConfig, bleed: true, body: html`<p>all</p>` }));
    has(bleed, "<main>\n<p>all</p>");
    expect(bleed).not.toContain('class="brand"');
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

  it("fill the chart with one bar per hour or day across a clock change", async () => {
    const db = openDb(":memory:");
    const row = (ts: number, local_day: number, local_hour: number, visitor: string) =>
      insert(db, { site_id: 1, ts, local_day, local_hour, kind: 1, visitor, visit: visitor, path: "/" });
    await row(at("2026-03-29T00:30:00Z"), 20260329, 0, "a");
    await row(at("2026-03-29T01:30:00Z"), 20260329, 2, "b"); // 02:30 on the clock: 01:00 to 02:00 did not happen
    await row(at("2026-03-29T22:30:00Z"), 20260329, 23, "c");
    await row(at("2026-03-28T12:00:00Z"), 20260328, 12, "a");
    const chartOf = async (period: Period, now: number, measure: Measure = "views") =>
      buildChart(period, measure, now, await measures(db, periodQuery(period, 1, []), bucketOf(period), true), []);

    const spring = p("period=today", "Europe/London", at("2026-03-29T12:00:00Z"));
    let got = await chartOf(spring, at("2026-03-30T12:00:00Z"));
    expect(got.bars).toHaveLength(23);
    expect(got.bars.map((b) => b.label).slice(0, 3)).toEqual(["00:00 to 02:00", "02:00 to 03:00", "03:00 to 04:00"]);
    expect(got.bars.at(-1)!.label).toBe("23:00 to 00:00");
    expect(got.bars.map((b) => b.cur).slice(0, 3)).toEqual([1, 1, 0]);
    expect(got.bars.at(-1)!.cur).toBe(1);
    expect([got.title, got.unitColumn, got.futureFrom, got.partialLabel]).toEqual(["Page views per hour", "Hour", -1, ""]);

    const week = p("", "Europe/London", at("2026-04-01T09:00:00Z"));
    got = await chartOf(week, at("2026-04-02T09:00:00Z"));
    expect(got.bars.map((b) => b.label)).toEqual(["Thu 26 Mar", "Fri 27 Mar", "Sat 28 Mar", "Sun 29 Mar", "Mon 30 Mar", "Tue 31 Mar", "Wed 1 Apr"]);
    expect(got.bars.map((b) => b.cur)).toEqual([0, 0, 1, 3, 0, 0, 0]);
    expect((await chartOf(week, at("2026-04-02T09:00:00Z"), "visitors")).bars.map((b) => b.cur)).toEqual([0, 0, 1, 3, 0, 0, 0]);
    expect(got.xTicks.map((t) => t.label)).toEqual(["26 Mar", "27 Mar", "28 Mar", "29 Mar", "30 Mar", "31 Mar", "1 Apr"]);

    const autumn = p("period=today", "Europe/London", at("2026-10-25T12:00:00Z"));
    got = await chartOf(autumn, at("2026-10-26T12:00:00Z"));
    expect(got.bars).toHaveLength(25);
    expect(got.bars.map((b) => b.label).slice(0, 4)).toEqual(["00:00 to 01:00", "01:00 to 01:00", "01:00 to 02:00", "02:00 to 03:00"]);

    // Two days by the hour say which day each hour belongs to.
    const two = p("period=custom&from=2026-03-28&to=2026-03-29", "Europe/London", at("2026-04-01T09:00:00Z"));
    got = await chartOf(two, at("2026-04-01T09:00:00Z"));
    expect(got.bars).toHaveLength(47);
    expect([got.bars[12]!.label, got.bars[12]!.cur]).toEqual(["Sat 28 Mar, 12:00 to 13:00", 1]);

    // The list of sites counts its two weeks of page views by the same local days.
    const site = { id: 1, name: "s", timezone: "Europe/London" } as Parameters<typeof siteCard>[1];
    const card = await siteCard(db, site, at("2026-04-01T09:00:00Z"));
    expect([card.views, card.visitors, card.total, card.since]).toEqual([0, 0, 4, "19 Mar"]);
    expect(card.days.map((d) => d.count)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3, 0, 0, 0]);
    expect(card.days[10]!.height).toBe(100);
  });

  it("leave hours and days that have not begun blank, and mark the one still filling", () => {
    const today = p("period=today");
    const some = [{ day: 20260615, hour: 9, views: 5, visitors: 4, visits: 4, bounces: 1, duration: 120 }];
    const before = [{ day: 20260614, hour: 9, views: 2, visitors: 2, visits: 2, bounces: 2, duration: 0 }, { day: 20260614, hour: 20, views: 9, visitors: 9, visits: 9, bounces: 0, duration: 0 }];
    let c = buildChart(today, "visitors", NOW, some, before);
    // It is 14:30: hours up to 14:00 have a figure, even if it is nothing; later ones have none at all.
    expect(c.bars.map((b) => b.cur)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, ...new Array(9).fill(null)]);
    expect(c.bars.map((b) => b.partial).indexOf(true)).toBe(14);
    expect([c.futureFrom, c.futureLabel, c.partialLabel, c.prevLabel]).toEqual([15, "15:00 onwards: still to come", "This hour so far", "Yesterday, up to 14:30"]);
    // Yesterday is shown only as far as today has got: its evening is left out, not drawn as nothing.
    expect(c.bars.map((b) => b.prev)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, ...new Array(9).fill(null)]);
    expect(c.bars[20]!.readout).toBe("still to come");
    expect(c.xTicks.filter((t) => t.strong).map((t) => [t.i, t.label])).toEqual([[14, "now"]]);
    // A day that is over has every hour, and the whole of the day before beside it.
    c = buildChart(p("period=yesterday"), "visitors", NOW, before, []);
    expect(c.bars.every((b) => b.cur !== null && b.prev !== null && !b.partial)).toBe(true);
    expect([c.futureFrom, c.partialLabel, c.prevLabel, c.bars[20]!.cur]).toEqual([-1, "", "The day before", 9]);
    // By the day: today is the bar still filling, and nothing is to come.
    c = buildChart(p("period=30d"), "bounce", NOW, [{ day: 20260615, hour: -1, views: 5, visitors: 4, visits: 4, bounces: 1, duration: 120 }], []);
    expect(c.bars).toHaveLength(30);
    expect([c.bars[29]!.partial, c.bars[29]!.cur, c.bars[29]!.readout, c.futureFrom, c.partialLabel]).toEqual([true, 25, "25% bounce rate · 4 visitors · 5 page views", -1, "Today so far"]);
    expect([c.top, c.yTicks.map((t) => t.label)]).toEqual([30, ["0%", "10%", "20%", "30%"]]);
    // Time is marked in minutes, counts in round numbers.
    c = buildChart(p("period=30d"), "duration", NOW, [{ day: 20260615, hour: -1, views: 5, visitors: 4, visits: 4, bounces: 1, duration: 600 }], []);
    expect([c.bars[29]!.cur, c.yTicks.map((t) => t.label)]).toEqual([150, ["0m", "1m", "2m", "3m"]]);
    c = buildChart(p("period=30d"), "views", NOW, [{ day: 20260610, hour: -1, views: 1730, visitors: 4, visits: 4, bounces: 1, duration: 600 }], []);
    expect([c.top, c.yTicks.map((t) => t.label)]).toEqual([2000, ["0", "500", "1,000", "1,500", "2,000"]]);
    // More than a quarter is drawn by the month, in the months of the calendar.
    expect(bucketOf(p("period=90d"))).toBe("day");
    c = buildChart(p("period=12m"), "views", NOW, [{ day: 20260600, hour: -1, views: 7, visitors: 4, visits: 4, bounces: 1, duration: 600 }], [{ day: 20250600, hour: -1, views: 3, visitors: 1, visits: 1, bounces: 1, duration: 0 }]);
    expect(c.bars.map((b) => b.label)).toEqual(["Jun 2025", "Jul 2025", "Aug 2025", "Sep 2025", "Oct 2025", "Nov 2025", "Dec 2025", "Jan 2026", "Feb 2026", "Mar 2026", "Apr 2026", "May 2026", "Jun 2026 (this month, so far)"]);
    expect([c.bars[12]!.cur, c.bars[12]!.prev, c.bars[12]!.partial]).toEqual([7, 3, true]);
  });

  it("say what dates they cover", () => {
    expect(rangeText(p("period=today"), NOW)).toBe("Mon 15 Jun 2026, up to 14:30");
    expect(rangeText(p("period=yesterday"), NOW)).toBe("Sun 14 Jun 2026");
    expect(rangeText(p("period=30d"), NOW)).toBe("17 May to 15 Jun 2026");
    expect(rangeText(p("period=custom&from=2026-06-01&to=2026-06-09"), NOW)).toBe("1 to 9 Jun 2026");
    expect(rangeText(p("period=12m"), NOW)).toBe("16 Jun 2025 to 15 Jun 2026");
    expect([running(p("period=today"), NOW), running(p("period=30d"), NOW), running(p("period=yesterday"), NOW)]).toEqual([true, true, false]);
  });

  it("read filters and write query strings as the Go edition does", () => {
    const q = new URLSearchParams("f=path:/a+b&f=country:GB&f=path:/x&f=nope:1&f=event:&f=novalue&f=referrer:a:b");
    const filters = parseFilters(q);
    expect(filters).toEqual([{ dim: "path", value: "/a b" }, { dim: "country", value: "GB" }, { dim: "referrer", value: "a:b" }]);
    const view: View = { p: p("period=today"), filters, measure: "visitors", event: "" };
    expect(viewQuery(view)).toBe("f=path%3A%2Fa+b&f=country%3AGB&f=referrer%3Aa%3Ab&period=today");
    expect(viewQuery(view, { dim: "path", value: "" })).toBe("f=country%3AGB&f=referrer%3Aa%3Ab&period=today");
    expect(viewQuery(view, { dim: "country", value: "(none)" })).toBe("f=path%3A%2Fa+b&f=referrer%3Aa%3Ab&f=country%3A%28none%29&period=today");
    expect(viewQuery(view, { noFilters: true })).toBe("period=today");
    // The measure and the event whose properties are open travel with the rest, unless they are the usual ones.
    expect(viewQuery({ ...view, filters: [], measure: "bounce", event: "sign up" })).toBe("event=sign+up&measure=bounce&period=today");
    expect(viewQuery({ ...view, filters: [], measure: "bounce", event: "x" }, { measure: "visitors", event: "" })).toBe("period=today");
    expect(viewQuery({ ...view, filters: [], p: p("period=custom&from=2026-06-01&to=2026-06-15") })).toBe("from=2026-06-01&period=custom&to=2026-06-15");
    expect(encodeQuery([["period", "7d"], ["f", "path:/é'(x)*~!&=?#"]])).toBe("f=path%3A%2F%C3%A9%27%28x%29%2A~%21%26%3D%3F%23&period=7d");
    expect(parseMeasure(new URLSearchParams("measure=duration"))).toBe("duration");
    expect(parseMeasure(new URLSearchParams("measure=toString"))).toBe("visitors");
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

  it("says how the headline numbers changed, and whether that is for the better", () => {
    const site = { id: 1 } as Site;
    const view: View = { p: parsePeriod(new URLSearchParams("period=30d"), "UTC", NOW), filters: [], measure: "views", event: "" };
    const cur = { views: 300, visitors: 127, visits: 100, bounces: 41, duration: 5000 };
    const prev = { views: 200, visitors: 100, visits: 100, bounces: 40, duration: 6000 };
    const got = tiles(site, view, cur, prev);
    expect(got.map((t) => [t.key, t.value, t.change, t.dir, t.verdict])).toEqual([
      ["visitors", "127", "up 27%", "up", ""], ["visits", "100", "no change", "flat", ""], ["views", "300", "up 50%", "up", ""],
      // More bounces are worse though the number went up; shorter visits are worse.
      ["bounce", "41%", "up 1 point", "up", "worse"], ["duration", "50s", "down 17%", "down", "worse"],
    ]);
    expect(got.map((t) => t.chosen)).toEqual([false, false, true, false, false]);
    expect(got.map((t) => t.colour)).toEqual(["blue", "ink", "red", "neutral", "neutral"]);
    const better = tiles(site, view, { ...cur, bounces: 30, duration: 9000 }, prev);
    expect(better.slice(3).map((t) => [t.change, t.verdict])).toEqual([["down 10 points", "better"], ["up 50%", "better"]]);
    // The bounce rate changes by points, not by a percentage of a percentage.
    expect(pointsChange({ ...cur, bounces: 40 }, prev)).toEqual({ change: "no change", dir: "flat" });
    // Nothing before, nothing to compare with.
    expect(tiles(site, view, cur, { views: 0, visitors: 0, visits: 0, bounces: 0, duration: 0 }).map((t) => t.change)).toEqual(["", "", "", "", ""]);
    expect(valueLabel("country", "GB")).toBe("United Kingdom");
    expect(valueLabel("country", "HK")).toBe("Hong Kong");
    expect(valueLabel("country", "not a country")).toBe("not a country");
    expect(valueLabel("device", "mobile")).toBe("Phone");
    expect(valueLabel("path", "")).toBe("Unknown");
  });
});
