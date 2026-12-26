// The dashboard's pages and the parts of them that htmx fetches on their own. Signing in and out, the
// settings page and the static files are provided elsewhere: by the time a request reaches these routes, a
// middleware has put the signed-in person in c.get("user").
import { Hono, type Context } from "hono";
import type { Config, Db, Site } from "../core/types.ts";
import type { Sites } from "../core/sites.ts";
import { validDimension, type Stats } from "./query.ts";
import { planSummary, readEventProps, readStats } from "./summary.ts";
import { encodeQuery, parseFilters, parsePeriod, periodOptions, periodQuery, previous, queryString, saltNote } from "./period.ts";
import { buildPanel, cardDefs, filledSeries, PANEL_LIMIT, previousLabel, realtimeView, siteCard, tiles, zoneOf, type PanelView } from "./panels.ts";
import { page, panel, props, realtimeData, realtimePage, setupPage, sitePage, sitesPage, type Chip, type PeriodLink } from "./views.ts";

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

  app.onError((err, c) => {
    // A database that has been asked for too much at once says so. That passes by itself, so say it
    // plainly instead of reporting a fault.
    if (String((err as Error)?.message ?? err).includes("overloaded")) {
      c.header("Retry-After", "5");
      return c.text("The database is busy. Try again in a few seconds.\n", 503);
    }
    console.error("dashboard request failed", err);
    return c.text("internal error\n", 500);
  });

  const notFound = (c: Context<Env>) => c.text("404 page not found\n", 404);
  const query = (c: Context<Env>) => new URL(c.req.url).searchParams;

  /** The site named in the URL, or null when there is none. */
  async function siteFor(c: Context<Env>): Promise<Site | null> {
    const id = c.req.param("id") ?? "";
    if (!/^[+-]?[0-9]+$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    return sites.byId(Number(id));
  }

  app.get("/", async (c) => {
    const now = deps.now();
    // One site after another: each card reads the site's events of today.
    const cards = [];
    for (const site of await sites.list()) cards.push(await siteCard(db, site, now));
    return c.html(page({ title: "Sites", user: c.get("user"), config, body: sitesPage(cards) }));
  });

  app.get("/sites/:id", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const q = query(c);
    const p = parsePeriod(q, zoneOf(site), deps.now());
    const filters = parseFilters(q);
    const current = periodQuery(p, site.id, filters);

    const before = periodQuery(previous(p), site.id, filters);
    const plan = await planSummary(db, site, current, deps.now());
    const planBefore = await planSummary(db, site, before, deps.now());

    const parts = [
      () => readStats(db, current, plan),
      () => readStats(db, before, planBefore),
      () => filledSeries(db, current, p, plan),
      ...cardDefs.map((def) => () => buildPanel(db, site, p, filters, def.tabs[0]!.dim, PANEL_LIMIT, credit, plan)),
    ] as const;
    let done: unknown[];
    if (plan && planBefore) {
      // Daily summaries answer most of it, so asking for everything at once is light.
      done = await Promise.all(parts.map((part) => part()));
    } else {
      // Every part reads all the events of the period. One after the other, so that a long or busy
      // period is a queue of work for the database rather than a pile.
      done = [];
      for (const part of parts) done.push(await part());
    }
    const [cur, prev, filled, ...panels] = done as [Stats, Stats, Awaited<ReturnType<typeof filledSeries>>, ...PanelView[]];

    const base = `/sites/${site.id}`;
    const chips: Chip[] = filters.map((f) => ({ dim: f.dim, value: f.value, removeUrl: `${base}?${queryString(p, filters, f.dim, "")}` }));
    const periods: PeriodLink[] = periodOptions.map((o) => ({
      label: o.label, active: o.key === p.key,
      url: `${base}?${encodeQuery([["period", o.key], ...filters.map((f): [string, string] => ["f", `${f.dim}:${f.value}`])])}`,
    }));
    return c.html(page({
      title: site.name, user: c.get("user"), config,
      body: sitePage({
        site, period: p, periods, previousLabel: previousLabel(p), chips, tiles: tiles(cur, prev),
        chart: filled.chart, rows: filled.rows, panels, saltNote: saltNote(site, p),
        empty: cur.views === 0 && cur.visitors === 0,
      }),
    }));
  });

  app.get("/sites/:id/panel", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const q = query(c);
    const dim = q.get("dim") ?? "";
    if (dim !== "entry" && !validDimension(dim)) return c.text("unknown dimension\n", 400);
    const limit = q.get("all") === "1" ? 200 : PANEL_LIMIT;
    const p = parsePeriod(q, zoneOf(site), deps.now());
    const filters = parseFilters(q);
    const plan = await planSummary(db, site, periodQuery(p, site.id, filters), deps.now());
    return c.html(panel(await buildPanel(db, site, p, filters, dim, limit, credit, plan)));
  });

  app.get("/sites/:id/event", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const q = query(c);
    const name = q.get("name") ?? "";
    const p = parsePeriod(q, zoneOf(site), deps.now());
    const asked = periodQuery(p, site.id, parseFilters(q));
    return c.html(props(name, await readEventProps(db, asked, name, 10, await planSummary(db, site, asked, deps.now()))));
  });

  app.get("/sites/:id/realtime", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const view = await realtimeView(db, site, deps.now(), credit);
    return c.html(page({ title: `${site.name} · Realtime`, user: c.get("user"), config, body: realtimePage(site, view) }));
  });

  app.get("/sites/:id/realtime/data", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    return c.html(realtimeData(await realtimeView(db, site, deps.now(), credit)));
  });

  app.get("/sites/:id/setup", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const configured = (config.publicUrl ?? "").replace(/\/+$/, "");
    const publicUrl = configured || new URL(c.req.url).origin;
    return c.html(page({ title: `${site.name} · Setup`, user: c.get("user"), config, body: setupPage(site, publicUrl, !configured) }));
  });

  return app;
}
