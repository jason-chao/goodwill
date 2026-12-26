// The whole program, for whichever host runs it: the public endpoints that receive events, signing in,
// the dashboard and the settings pages.
import { Hono } from "hono";
import { accessOf, type User } from "./core/access.ts";
import { identityOf } from "./core/identity.ts";
import { ingestRoutes } from "./core/ingest.ts";
import { sitesOf } from "./core/sites.ts";
import type { Host } from "./core/types.ts";
import { DASHBOARD_HEADERS, dashboardRoutes, failed, problem } from "./dashboard/routes.ts";
import { settingsRoutes, signInPage } from "./dashboard/settings.ts";

export function createApp(host: Host) {
  const { db, config } = host, now = () => host.now();
  const sites = sitesOf(db, now), access = accessOf(host);
  const app = new Hono<{ Variables: { user: User } }>();

  // The public endpoints answer programs, in a word or two; everything else answers a person, with a page.
  const forPrograms = (path: string) => path.startsWith("/api/");
  app.onError((e, c) => {
    if (forPrograms(c.req.path)) { console.error("request failed:", (e as Error).message); return c.text("internal error", 500); }
    return failed(e, c, config);
  });
  app.notFound((c) => (forPrograms(c.req.path) ? c.text("404 Not Found", 404) : problem(c, "notfound", config)));

  // Public: the tracker posts here from other websites.
  app.route("/", ingestRoutes(host, sites, identityOf(db)));

  // Everything else is for people, in a browser.
  app.use("*", async (c, next) => {
    await next();
    if (c.req.path.startsWith("/api/send") || c.req.path.startsWith("/api/batch") || c.req.path === "/api/heartbeat") return;
    for (const [k, v] of Object.entries(DASHBOARD_HEADERS)) c.res.headers.set(k, v);
  });

  app.route("/", access.routes);
  app.get("/signin", async (c) => {
    if (await access.user(c, false)) return c.redirect("/", 303);
    return c.html(signInPage(config, await access.methods(), { why: c.req.query("why") }));
  });
  app.post("/signin", async (c) => {
    if (!access.sameOrigin(c)) return c.text("cross-site request refused", 403);
    const f = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const username = typeof f.username === "string" ? f.username.trim().slice(0, 80) : "", password = typeof f.password === "string" ? f.password : "";
    const problem = await access.signIn(c, username, password);
    if (!problem) return c.redirect("/", 303);
    return c.html(signInPage(config, await access.methods(), { error: problem, username }), 401);
  });
  app.post("/signout", async (c) => {
    const user = await access.user(c, false);
    const f = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    if (!user || !access.ownForm(c, user, f.csrf)) return c.text("cross-site request refused", 403);
    await access.signOut(c);
    return c.redirect("/signin?why=out", 303);
  });

  // From here on, only for someone signed in.
  app.use("*", async (c, next) => {
    // The live view refreshes itself; that alone must not keep a session going.
    const user = await access.user(c, !c.req.path.endsWith("/realtime/data"));
    if (!user) {
      if (c.req.header("hx-request")) { c.header("HX-Redirect", "/signin"); return c.body(null, 401); }
      return c.redirect("/signin", 303);
    }
    c.set("user", user);
    await next();
  });
  app.route("/", settingsRoutes({ db, sites, access, config, now }));
  app.route("/", dashboardRoutes({ db, sites, config, now }));
  return app;
}
