// Signing in, staying signed in, and the settings pages, through the whole program as a browser would use it.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { checkIngestKey, sitesOf } from "../src/core/sites.ts";
import { BROWSER, testHost } from "./helpers.ts";
import { CLIENT_ID, CLIENT_SECRET, provider } from "./provider.ts";

let p: Awaited<ReturnType<typeof provider>>;
beforeAll(async () => { p = await provider(); });
afterAll(() => { p.close(); });
beforeEach(() => { Object.assign(p, { claims: {}, refuse: false, wrongKey: false, down: false }); vi.spyOn(console, "error").mockImplementation(() => {}); });

const SITE = "https://stats.example.com", SECRET = "emergency-secret-for-tests";
function make(opts: { service?: boolean; adminSecret?: string | null } = {}) {
  const t = testHost({ config: {
    publicUrl: SITE, secureCookies: true, adminSecret: opts.adminSecret === null ? undefined : opts.adminSecret ?? SECRET,
    oidc: opts.service ? { issuer: p.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, name: "Test Sign-in" } : undefined,
  } });
  t.state.now = Math.floor(Date.now() / 1000);          // the sign-in library checks tokens against the real clock
  const app = createApp(t.host), jar: Record<string, string> = {}, set: string[] = [];
  const go = async (at: string, init: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}) => {
    const r = await app.request(at.startsWith("http") ? at : SITE + at, {
      method: init.method ?? (init.form ? "POST" : "GET"), redirect: "manual",
      body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "), "User-Agent": BROWSER, ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE } : {}), ...init.headers },
    });
    for (const c of r.headers.getSetCookie()) { set.push(c); const [k, v] = c.split(";")[0]!.split(/=(.*)/s) as [string, string]; if (v && !/max-age=0/i.test(c)) jar[k] = v; else delete jar[k]; }
    return r;
  };
  const loc = (r: Response) => r.headers.get("location")!;
  const csrf = async () => /name="csrf" value="([0-9a-f]+)"/.exec(await (await go("/settings")).text())![1]!;
  const emergency = async () => go("/signin", { form: { username: "admin", password: SECRET } });
  /** Off to the service and back; returns where the person ends up. */
  const away = async () => loc(await fetch(loc(await go("/api/signin/start")), { redirect: "manual" }));
  const viaService = async () => loc(await go(await away()));
  return { ...t, app, go, loc, jar, set, csrf, emergency, away, viaService, sites: sitesOf(t.db, t.host.now) };
}

describe("the dashboard is for people who have signed in", () => {
  it("sends everyone else to the sign-in page, and leaves the public endpoints open", async () => {
    const w = make();
    for (const at of ["/", "/settings", "/sites/1", "/sites/1/realtime", "/settings/sites/1"]) {
      const r = await w.go(at);
      expect([r.status, w.loc(r)], at).toEqual([303, "/signin"]);
    }
    const partial = await w.go("/sites/1/panel?dim=path", { headers: { "HX-Request": "true" } });
    expect([partial.status, partial.headers.get("HX-Redirect")]).toEqual([401, "/signin"]);
    expect((await w.go("/settings/sites", { form: { name: "x", timezone: "UTC", csrf: "guess" } })).status).toBe(303);
    expect((await w.sites.list()).length).toBe(0);
    expect((await w.go("/api/heartbeat")).status).toBe(200);
    const page = await w.go("/signin");
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("X-Robots-Tag")).toBe("noindex");
  });

  it("offers only the ways in that are set up", async () => {
    expect(await (await make({ adminSecret: null }).go("/signin")).text()).toContain("Nobody can sign in yet");
    const both = await (await make({ service: true }).go("/signin")).text();
    expect(both).toContain("Sign in with Test Sign-in"); expect(both).toContain('name="password"');
    const service = await (await make({ service: true, adminSecret: null }).go("/signin")).text();
    expect(service).toContain("Sign in with Test Sign-in"); expect(service).not.toContain('name="password"');
  });
});

describe("the emergency secret", () => {
  it("lets admin in for an hour, and stops working when it is taken away", async () => {
    const w = make();
    expect((await w.go("/signin", { form: { username: "admin", password: "wrong" } })).status).toBe(401);
    expect((await w.go("/signin", { form: { username: "someone", password: SECRET } })).status).toBe(401);
    expect((await w.go("/signin", { form: { username: "admin", password: SECRET }, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    const r = await w.emergency();
    expect([r.status, w.loc(r)]).toEqual([303, "/"]);
    expect(w.set.find((c) => /^gw_s=./.test(c))).toMatch(/Max-Age=3600; Path=\/; HttpOnly; Secure; SameSite=Lax/i);
    expect((await w.db.first<{ id: string }>("select id from sessions"))!.id).not.toContain(w.jar.gw_s);      // the cookie's value is not kept
    const home = await w.go("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("admin (emergency access)");
    expect(await (await w.go("/settings")).text()).toContain("Emergency access is switched on");
    w.state.now += 3601;
    expect((await w.go("/")).status).toBe(303);
    w.state.now -= 3601;
    expect((await w.go("/")).status).toBe(200);
    w.host.config.adminSecret = undefined;
    expect((await w.go("/")).status).toBe(303);
  });

  it("slows down someone guessing", async () => {
    const w = make();
    w.state.signInLimit = 3;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await w.go("/signin", { form: { username: "admin", password: i === 4 ? SECRET : "guess" } })).status);
    expect(codes).toEqual([401, 401, 401, 401, 401]);
    expect(Object.keys(w.jar)).toEqual([]);
  });
});

describe("settings", () => {
  it("adds and changes a site, and issues an ingest key that is shown once", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf();
    const added = await w.go("/settings/sites", { form: { csrf, name: "Shop", domains: "example.com, www.example.org", timezone: "Europe/London" } });
    expect([added.status, w.loc(added)]).toEqual([303, "/settings/sites/1"]);
    const bad = await w.go("/settings/sites", { form: { csrf, name: "Other", timezone: "Nowhere/Land" } });
    expect(bad.status).toBe(400); expect(await bad.text()).toContain("unknown timezone");

    const saved = await w.go("/settings/sites/1", { form: { csrf, name: "Shop 2", domains: "example.com", timezone: "Europe/London", salt_interval: "week", location: "region", ip_mode: "masked",
      collect_referrer: "on", collect_props: "on", ignore_ips: "192.0.2.10 2001:db8::/32", trusted_sources: "", keep_query: "page" } });
    expect(saved.status).toBe(200);
    const site = (await w.sites.byId(1))!;
    expect(site).toMatchObject({ name: "Shop 2", domains: ["example.com"], saltInterval: "week" });
    expect(site.settings).toEqual({ collect: { referrer: true, user_agent: false, screen: false, language: false, utm: false, props: true, identify: false, performance: false, location: "region" },
      ip_mode: "masked", ignore_ips: ["192.0.2.10", "2001:db8::/32"], trusted_sources: [], keep_query: ["page"] });
    const refused = await w.go("/settings/sites/1", { form: { csrf, name: "Shop", domains: "", timezone: "Europe/London", salt_interval: "fortnight", location: "country", ip_mode: "full" } });
    expect(refused.status).toBe(400);
    expect((await w.sites.byId(1))!.saltInterval).toBe("week");

    const issued = await (await w.go("/settings/sites/1/key", { form: { csrf } })).text();
    const key = /gw_[0-9a-f]{48}/.exec(issued)![0];
    expect(await checkIngestKey((await w.sites.byId(1))!, key)).toBe(true);
    expect(await (await w.go("/settings/sites/1")).text()).not.toContain(key);
    await w.go("/settings/sites/1/key/remove", { form: { csrf } });
    expect(await checkIngestKey((await w.sites.byId(1))!, key)).toBe(false);

    expect((await w.go("/sites/1")).status).toBe(200);
    expect((await w.go("/sites/1/setup")).status).toBe(200);
    expect((await w.go("/settings/sites/99")).status).toBe(404);
  });

  it("refuses a form that did not come from its own pages", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf(), form = { name: "Shop", timezone: "UTC" };
    expect((await w.go("/settings/sites", { form: { ...form, csrf: "0".repeat(64) } })).status).toBe(403);
    expect((await w.go("/settings/sites", { form })).status).toBe(403);
    expect((await w.go("/settings/sites", { form: { ...form, csrf }, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await w.go("/signout", { form: { csrf: "nope" } })).status).toBe(403);
    expect((await w.sites.list()).length).toBe(0);
  });

  it("keeps accounts with passwords, and signs them out when the password changes or they are removed", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf();
    expect((await w.go("/settings/accounts", { form: { csrf, username: "ada", password: "short" } })).status).toBe(400);
    expect((await w.go("/settings/accounts", { form: { csrf, username: "Not A Name", password: "long enough password" } })).status).toBe(400);
    expect((await w.go("/settings/accounts", { form: { csrf, username: "admin", password: "long enough password" } })).status).toBe(400);
    expect((await w.go("/settings/accounts", { form: { csrf, username: "ada", password: "long enough password" } })).status).toBe(200);
    expect((await w.db.first<{ password_hash: string }>("select password_hash from users"))!.password_hash).not.toContain("long enough");

    // A second browser, using the same installation.
    const other = { jar: {} as Record<string, string> };
    const as = async (at: string, form?: Record<string, string>) => {
      const r = await w.app.request(SITE + at, { method: form ? "POST" : "GET", redirect: "manual", body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { cookie: Object.entries(other.jar).map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE } : {}) } });
      for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(";")[0]!.split(/=(.*)/s) as [string, string]; if (v && !/max-age=0/i.test(c)) other.jar[k] = v; else delete other.jar[k]; }
      return r;
    };
    expect((await as("/signin", { username: "ada", password: "wrong password!" })).status).toBe(401);
    expect((await as("/signin", { username: "ADA", password: "long enough password" })).status).toBe(303);
    expect(await (await as("/")).text()).toContain("ada");
    expect(await (await w.go("/settings")).text()).toContain("password, 1 session");
    await w.go("/settings/accounts", { form: { csrf, username: "ada", password: "another long password" } });
    expect((await as("/")).status).toBe(303);
    expect((await as("/signin", { username: "ada", password: "another long password" })).status).toBe(303);
    const id = (await w.db.first<{ id: number }>("select id from users"))!.id;
    await w.go(`/settings/accounts/${id}/remove`, { form: { csrf } });
    expect((await as("/")).status).toBe(303);
    expect((await as("/signin", { username: "ada", password: "another long password" })).status).toBe(401);
  });

  it("does without accounts kept here when they are switched off", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf();
    await w.go("/settings/accounts", { form: { csrf, username: "ada", password: "long enough password" } });
    w.host.config.noAccounts = true;
    expect(await (await w.go("/settings")).text()).not.toContain("Accounts kept here");
    expect((await w.go("/settings/accounts", { form: { csrf, username: "bob", password: "long enough password" } })).status).toBe(400);
    expect((await w.db.all("select 1 from users")).length).toBe(1);
    await w.go("/signout", { form: { csrf } });
    // The account that already exists is not let in, though the emergency secret still is.
    expect((await w.go("/signin", { form: { username: "ada", password: "long enough password" } })).status).toBe(401);
    expect((await w.emergency()).status).toBe(303);
    // With no emergency secret either, the sign-in page asks for no username or password.
    const only = make({ service: true, adminSecret: null });
    await only.db.run("insert into users (username, password_hash, created_at) values ('ada', 'x', 0)");
    expect(await (await only.go("/signin")).text()).toContain('name="password"');
    only.host.config.noAccounts = true;
    const page = await (await only.go("/signin")).text();
    expect(page).toContain("/api/signin/start");
    expect(page).not.toContain('name="password"');
  });

  it("signs out", async () => {
    const w = make(); await w.emergency();
    const out = await w.go("/signout", { form: { csrf: await w.csrf() } });
    expect([out.status, w.loc(out)]).toEqual([303, "/signin?why=out"]);
    expect((await w.go("/")).status).toBe(303);
    expect((await w.db.first<{ n: number }>("select count(*) n from sessions"))!.n).toBe(0);
  });
});

describe("signing in through a central service", () => {
  it("lets in whoever the service lets in, under the name the service vouches for", async () => {
    const w = make({ service: true, adminSecret: null });
    const to = new URL(w.loc(await w.go("/api/signin/start")));
    expect(to.searchParams.get("redirect_uri")).toBe(`${SITE}/api/signin/callback`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(await w.viaService()).toBe("/");
    expect(await (await w.go("/")).text()).toContain("Chan Tai Man");
    expect(w.set.find((c) => /^gw_o=./.test(c))).toMatch(/HttpOnly; Secure; SameSite=Lax/i);
    expect(w.set.find((c) => /^gw_s=./.test(c))).toMatch(/HttpOnly; Secure; SameSite=Lax/i);
    p.claims = { record_name: undefined };
    const own = make({ service: true }); await own.viaService();
    expect(await (await own.go("/")).text()).toContain("Sunny");
  });

  it("ends the session when the service says, however active the person is", async () => {
    const w = make({ service: true });
    p.claims = { session_expiry: Math.floor(Date.now() / 1000) + 600 };
    await w.viaService();
    expect((await w.go("/")).status).toBe(200);
    w.state.now += 599; expect((await w.go("/")).status).toBe(200);
    w.state.now += 2; expect((await w.go("/")).status).toBe(303);
  });

  it("ends a session left idle for an hour, and the live view does not keep it alive", async () => {
    const w = make({ service: true });
    p.claims = { session_expiry: Math.floor(Date.now() / 1000) + 86400 * 3 };
    await w.viaService();
    await w.sites.create({ name: "x", timezone: "UTC" });
    for (let i = 0; i < 7; i++) { w.state.now += 590; expect((await w.go("/sites/1/realtime/data")).status, `poll ${i}`).toBe(i < 6 ? 200 : 303); }
    const again = make({ service: true }); p.claims = { session_expiry: Math.floor(Date.now() / 1000) + 86400 * 3 };
    await again.viaService();
    for (let i = 0; i < 7; i++) { again.state.now += 590; expect((await again.go("/")).status).toBe(200); }
    again.state.now += 86400; expect((await again.go("/")).status).toBe(303);      // a day at most, whatever the service allows
  });

  it("lets nobody in when the service refuses, is unreachable, or the answer is not genuine", async () => {
    p.refuse = true; const refused = make({ service: true });
    expect(await refused.viaService()).toBe("/signin?why=refused");
    p.refuse = false; p.wrongKey = true; const forged = make({ service: true });
    expect(await forged.viaService()).toBe("/signin?why=again");
    p.wrongKey = false; p.down = true; const down = make({ service: true });
    expect(down.loc(await down.go("/api/signin/start"))).toBe("/signin?why=down");
    p.down = false;
    // Someone who did not start a sign-in here, or replays another person's answer.
    const stranger = make({ service: true });
    expect(stranger.loc(await stranger.go("/api/signin/callback?code=x&state=y"))).toBe("/signin?why=again");
    const victim = make({ service: true }), answer = await victim.away();
    expect(stranger.loc(await stranger.go(answer))).toBe("/signin?why=again");
    for (const w of [refused, forged, down, stranger]) expect((await w.go("/")).status).toBe(303);
    expect((await make({ service: false }).go("/api/signin/start")).status).toBe(404);
  });

  it("ends a person's sessions when the service says they have signed out", async () => {
    const w = make({ service: true }); await w.viaService();
    const post = (token: string) => w.app.request(`${SITE}/api/signin/logout`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ logout_token: token }).toString() });
    for (const bad of [p.logoutToken({}, { wrongKey: true }), p.logoutToken({ aud: "another-app" }), p.logoutToken({ nonce: "n" }), p.logoutToken({ events: {} }), p.logoutToken({ sub: undefined }), p.logoutToken({}, { typ: "JWT" }), "nonsense"]) {
      expect((await post(bad)).status).toBe(400);
    }
    expect((await w.go("/")).status).toBe(200);
    expect((await post(p.logoutToken({ sub: "someone-else" }))).status).toBe(204);
    expect((await w.go("/")).status).toBe(200);
    expect((await post(p.logoutToken())).status).toBe(204);
    expect((await w.go("/")).status).toBe(303);
  });
});
