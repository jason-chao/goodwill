// The dashboard's pages and the parts of them that htmx fetches on their own. Signing in and out, the
// settings pages and the static files are provided elsewhere: by the time a request reaches these routes,
// a middleware has put the signed-in person in c.get("user").
import { Hono, type Context } from "hono";
import type { Config, Db, Site } from "../core/types.ts";
import type { Sites } from "../core/sites.ts";
import { local } from "../core/time.ts";
import { lastEvent, validDimension, type Stats } from "./query.ts";
import { planSummary, readEventProps, readMeasures, readMeasuresUntil, readStats, readStatsUntil } from "./summary.ts";
import { bucketOf, clock, longDate, parseFilters, parseMeasure, parsePeriod, periodQuery, previous, running, viewQuery, type View } from "./period.ts";
import { buildChart, buildPanel, cardDefs, chips, compareNote, cutOfPrevious, needsVisits, nowView, PANEL_LIMIT, realtimeView, siteCard, tiles, zoneOf, type PanelView } from "./panels.ts";
import { alone, page, panel, problemPage, props, realtimeData, realtimePage, siteHead, sitePage, sitesPage, snippet, type Markup, type Problem } from "./views.ts";

type Env = { Variables: { user: { name: string; csrf: string } } };

/** The headers every dashboard response carries. Nothing is loaded from elsewhere and nothing may frame it. */
export const DASHBOARD_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex",
  // What a page shows is for the signed-in person only, and is out of date within seconds.
  "Cache-Control": "no-store",
};

/** Whether the request was made by htmx for a part of a page, rather than by a browser for a whole one. */
export const partial = (c: Context): boolean => c.req.header("hx-request") === "true";

/**
 * The answer when a page cannot be shown. A part of a page gets a line of text, which htmx leaves
 * unshown; a browser gets a page with a way onward.
 */
export function problem(c: Context, kind: Problem, config: Config): Response | Promise<Response> {
  const status = kind === "busy" ? 503 : kind === "notfound" ? 404 : 500;
  // A database that has been asked for too much at once says so. That passes by itself.
  if (kind === "busy") c.header("Retry-After", "5");
  if (partial(c)) return c.text(kind === "busy" ? "The database is busy. Try again in a few seconds.\n" : kind === "notfound" ? "not found\n" : "internal error\n", status);
  const user = (c as Context<Env>).get("user") as Env["Variables"]["user"] | undefined;
  return c.html(problemPage(kind, config, user), status);
}

/** The answer to a request that failed: "busy" for a database that says it is overloaded, a fault otherwise. */
export function failed(err: unknown, c: Context, config: Config): Response | Promise<Response> {
  if (String((err as Error)?.message ?? err).includes("overloaded")) return problem(c, "busy", config);
  console.error("request failed:", (err as Error)?.message ?? err);
  return problem(c, "error", config);
}

/** The address visitors' browsers reach this installation at, and whether it had to be taken from this request. */
export function publicUrlOf(c: Context, config: Config): { url: string; assumed: boolean } {
  const configured = (config.publicUrl ?? "").replace(/\/+$/, "");
  return { url: configured || new URL(c.req.url).origin, assumed: !configured };
}

export function dashboardRoutes(deps: { db: Db; sites: Sites; config: Config; now(): number }): Hono<Env> {
  const { db, sites, config } = deps;
  const credit = config.locationCredit?.text ? config.locationCredit : undefined;
  const app = new Hono<Env>();

  // Named paths rather than "*": this app is mounted beside others, whose responses are theirs to decide.
  for (const path of ["/", "/sites/*"]) {
    app.use(path, async (c, next) => {
      for (const [name, value] of Object.entries(DASHBOARD_HEADERS)) c.header(name, value);
      await next();
    });
  }

  app.onError((err, c) => failed(err, c, config));

  const notFound = (c: Context<Env>) => problem(c, "notfound", config);
  const query = (c: Context<Env>) => new URL(c.req.url).searchParams;
  const numbered = (c: Context<Env>): number | null => {
    const id = c.req.param("id") ?? "";
    return /^[0-9]+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : null;
  };

  /** The site named in the URL with all the sites, which every site page lists; or null when there is no such site. */
  async function siteFor(c: Context<Env>): Promise<{ site: Site; all: Site[] } | null> {
    const id = numbered(c);
    if (id === null) return null;
    const all = await sites.list();
    const site = all.find((s) => s.id === id);
    return site ? { site, all } : null;
  }

  const viewOf = (c: Context<Env>, site: Site, now: number): View => {
    const q = query(c);
    return { p: parsePeriod(q, zoneOf(site), now), filters: parseFilters(q), measure: parseMeasure(q), event: (q.get("event") ?? "").slice(0, 200) };
  };
  const wrap = (c: Context<Env>, title: string, head: Markup, body: Markup) => c.html(page({ title, user: c.get("user"), config, head, body }));

  app.get("/", async (c) => {
    const now = deps.now();
    // One site after another: each card reads the site's events of today.
    const cards = [];
    for (const site of await sites.list()) cards.push(await siteCard(db, site, now));
    return c.html(page({ title: "Sites", user: c.get("user"), config, body: sitesPage(cards) }));
  });

  app.get("/sites/:id", async (c) => {
    const found = await siteFor(c);
    if (!found) return notFound(c);
    const { site, all } = found, now = deps.now();
    const view = viewOf(c, site, now), { p, filters } = view;
    const tz = zoneOf(site);
    // The same period and measure of another site; its filters would name things that site may not have.
    const head = siteHead(site, all, "overview", (s) => `/sites/${s.id}?${viewQuery(view, { noFilters: true, event: "" })}`);

    const current = periodQuery(p, site.id, filters);
    const before = periodQuery(previous(p), site.id, filters);
    const plan = await planSummary(db, site, current, now);
    const planBefore = await planSummary(db, site, before, now);
    const bucket = bucketOf(p), visits = needsVisits(view.measure);

    // Everything below is asked one thing after another. What is read from the daily summaries is light,
    // and what is read from the events must not pile up on the database.
    const cur = await readStats(db, current, plan);
    if (cur.views === 0 && cur.visitors === 0 && filters.length === 0 && !(await lastEvent(db, site.id))) {
      const added = local(site.createdAt, tz);
      return wrap(c, site.name, head, sitePage({
        site, view, now, clock: clock(now, tz), chips: [], tiles: [], right: { active: 0, bars: [] }, note: "", panels: [], props: null, propsUrl: "",
        chart: buildChart(p, view.measure, now, [], []),
        waiting: { snippet: snippet(site, publicUrlOf(c, config).url), added: longDate(added) },
      }));
    }
    // A period still running is compared with as much of the one before as has gone by of this one.
    const live = running(p, now), until = live ? cutOfPrevious(p, now) : before.to;
    let prev: Stats, prevSeries;
    if (live) {
      const cut = await readStatsUntil(db, site, before, planBefore, until);
      prev = cut.total;
      prevSeries = await readMeasuresUntil(db, before, bucket, visits, planBefore, until, cut);
    } else {
      prev = await readStats(db, before, planBefore);
      prevSeries = await readMeasures(db, before, bucket, visits, planBefore);
    }
    const series = await readMeasures(db, current, bucket, visits, plan);
    const right = await nowView(db, site, now);
    const panels: PanelView[] = [];
    for (const def of cardDefs) panels.push(await buildPanel(db, site, view, def.tabs[0]!.dim, PANEL_LIMIT, credit, plan));

    // The properties of the event that was asked for; otherwise those of the most common event, fetched
    // once the page is up so that the page itself stays light.
    const top = panels.find((pv) => pv.cardId === "events")?.rows[0];
    const chosen = view.event ? props(view.event, await readEventProps(db, current, view.event, 10, plan)) : null;
    if (!view.event && top) top.propsOpen = true;

    return wrap(c, site.name, head, sitePage({
      site, view, now, clock: clock(now, tz), chips: chips(site, view), tiles: tiles(site, view, cur, prev), right,
      note: compareNote(site, p, now), chart: buildChart(p, view.measure, now, series, prevSeries), panels,
      props: chosen, propsUrl: !view.event && top ? top.propsUrl : "",
    }));
  });

  app.get("/sites/:id/panel", async (c) => {
    const found = await siteFor(c);
    if (!found) return notFound(c);
    const { site, all } = found, now = deps.now();
    const q = query(c);
    const dim = q.get("dim") ?? "";
    if (dim !== "entry" && !validDimension(dim)) return c.text("unknown dimension\n", 400);
    const limit = q.get("all") === "1" ? 200 : PANEL_LIMIT;
    const view = viewOf(c, site, now);
    const plan = await planSummary(db, site, periodQuery(view.p, site.id, view.filters), now);
    const pv = await buildPanel(db, site, view, dim, limit, credit, plan);
    if (partial(c)) return c.html(panel(pv));
    return wrap(c, `${site.name} · ${pv.title}`, siteHead(site, all, "overview"), alone(site, view, now, `p-${pv.cardId}`, pv.title, panel(pv)));
  });

  app.get("/sites/:id/event", async (c) => {
    const found = await siteFor(c);
    if (!found) return notFound(c);
    const { site, all } = found, now = deps.now();
    const name = (query(c).get("name") ?? "").slice(0, 200);
    const view = viewOf(c, site, now);
    const asked = periodQuery(view.p, site.id, view.filters);
    const inside = props(name, name ? await readEventProps(db, asked, name, 10, await planSummary(db, site, asked, now)) : []);
    if (partial(c)) return c.html(inside);
    return wrap(c, `${site.name} · Event properties`, siteHead(site, all, "overview"), alone(site, { ...view, event: name }, now, "p-props", "Event properties", inside));
  });

  app.get("/sites/:id/realtime", async (c) => {
    const found = await siteFor(c);
    if (!found) return notFound(c);
    const view = await realtimeView(db, found.site, deps.now(), credit);
    return wrap(c, `${found.site.name} · Realtime`, siteHead(found.site, found.all, "realtime"), realtimePage(found.site, view));
  });

  app.get("/sites/:id/realtime/data", async (c) => {
    const id = numbered(c), site = id === null ? null : await sites.byId(id);
    if (!site) return notFound(c);
    return c.html(realtimeData(await realtimeView(db, site, deps.now(), credit)));
  });

  // Anything else under these paths.
  app.all("/sites/*", (c) => notFound(c));

  return app;
}
