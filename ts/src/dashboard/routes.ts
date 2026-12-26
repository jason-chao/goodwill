// The dashboard's pages and the parts of them that htmx fetches on their own. Signing in and out, the
// settings page and the static files are provided elsewhere: by the time a request reaches these routes, a
// middleware has put the signed-in person in c.get("user").
import { Hono, type Context } from "hono";
import type { Config, Db, Site } from "../core/types.ts";
import type { Sites } from "../core/sites.ts";
import { eventProps, stats, validDimension } from "./query.ts";
import { encodeQuery, parseFilters, parsePeriod, periodOptions, periodQuery, previous, queryString, saltNote } from "./period.ts";
import { buildPanel, cardDefs, filledSeries, PANEL_LIMIT, previousLabel, realtimeView, siteCard, tiles, zoneOf } from "./panels.ts";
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
    const cards = await Promise.all((await sites.list()).map((site) => siteCard(db, site, now)));
    return c.html(page({ title: "Sites", user: c.get("user"), config, body: sitesPage(cards) }));
  });

  app.get("/sites/:id", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const q = query(c);
    const p = parsePeriod(q, zoneOf(site), deps.now());
    const filters = parseFilters(q);
    const current = periodQuery(p, site.id, filters);

    const [cur, prev, filled, panels] = await Promise.all([
      stats(db, current),
      stats(db, periodQuery(previous(p), site.id, filters)),
      filledSeries(db, current, p),
      Promise.all(cardDefs.map((def) => buildPanel(db, site, p, filters, def.tabs[0]!.dim, PANEL_LIMIT, credit))),
    ]);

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
    return c.html(panel(await buildPanel(db, site, p, parseFilters(q), dim, limit, credit)));
  });

  app.get("/sites/:id/event", async (c) => {
    const site = await siteFor(c);
    if (!site) return notFound(c);
    const q = query(c);
    const name = q.get("name") ?? "";
    const p = parsePeriod(q, zoneOf(site), deps.now());
    return c.html(props(name, await eventProps(db, periodQuery(p, site.id, parseFilters(q)), name, 10)));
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
