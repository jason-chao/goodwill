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
// Unless a test says otherwise, whoever signs in first is the administrator: most of what follows is about signing in, not about who may see what.
function make(opts: { service?: boolean; adminSecret?: string | null; firstAdmin?: boolean } = {}) {
  const t = testHost({ config: {
    firstAdmin: opts.firstAdmin ?? true,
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

  it("dresses the sign-in page, and says what went wrong", async () => {
    const w = make({ service: true });
    let page = await (await w.go("/signin")).text();
    for (const want of ['<div class="signin">', '<div class="w">goodwill</div>', "<h1>Sign in</h1>", '<a class="btn wide" href="/api/signin/start" rel="nofollow">Sign in with Test Sign-in</a>',
      '<p class="or">Or with a username and password kept here</p>', '<input id="username" type="text" name="username" autocomplete="username" value="" required>',
      '<input id="password" type="password" name="password" autocomplete="current-password" required>', '<button class="btn ghost" type="submit">Sign in</button>', "<span>goodwill test</span>"]) expect(page, want).toContain(want);
    // Nobody is signed in, so there is no top bar and no error.
    for (const absent of ['class="top', "Signed in as", 'role="alert"', "/signout"]) expect(page, absent).not.toContain(absent);
    const wrong = await w.go("/signin", { form: { username: "ada <b>", password: "not the password" } });
    page = await wrong.text();
    expect(wrong.status).toBe(401);
    expect(page).toMatch(/<p class="error" role="alert">[^<]+<\/p>\s*<label class="field"><span>Username<\/span><input id="username" type="text" name="username" autocomplete="username" value="ada &lt;b&gt;" required>/);
    expect(await (await w.go("/signin?why=refused")).text()).toContain('<p class="error" role="alert">The sign-in service did not let you in.');
    expect(await (await w.go("/signin?why=out")).text()).toContain('<p class="error plain" role="status">You have signed out.</p>');
    // With the password form alone, it is the main thing on the page.
    page = await (await make().go("/signin")).text();
    expect(page).toContain('<button class="btn" type="submit">Sign in</button>'); expect(page).not.toContain('class="or"'); expect(page).toContain("required autofocus>");
  });

  it("answers a signed-in person with a page when something is missing, busy or broken", async () => {
    const w = make(); await w.emergency();
    for (const at of ["/nowhere", "/settings/nothing", "/sites/1", "/sites/1/setup", "/static/missing.css"]) {
      const r = await w.go(at), page = await r.text();
      expect(r.status, at).toBe(404);
      for (const want of ['<div class="code">Not found</div>', "<h1>There is nothing at this address</h1>", '<a class="btn" href="/">Go to sites</a>', "Signed in as admin", 'action="/signout"']) expect(page, at).toContain(want);
      expect(r.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    }
    // The public endpoints answer programs, and stay as they were.
    const api = await w.go("/api/nothing");
    expect([api.status, await api.text()]).toEqual([404, "404 Not Found"]);

    await w.go("/settings/sites", { form: { csrf: await w.csrf(), name: "Shop", timezone: "UTC" } });
    const all = w.db.all.bind(w.db), first = w.db.first.bind(w.db);
    const failing = (message: string) => {
      w.db.all = ((sql: string, params?: never) => (/\b(events|from sites)\b/.test(sql) ? Promise.reject(new Error(message)) : all(sql, params))) as never;
      w.db.first = ((sql: string, params?: never) => (/\b(events|from sites)\b/.test(sql) ? Promise.reject(new Error(message)) : first(sql, params))) as never;
    };
    failing("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    for (const at of ["/", "/sites/1", "/sites/1/setup", "/settings"]) {
      const r = await w.go(at), page = await r.text();
      expect([r.status, r.headers.get("Retry-After")], at).toEqual([503, "5"]);
      for (const want of ['<div class="code">Busy</div>', "<h1>The database is busy</h1>", "Try again in a few seconds.", '<a class="btn" href="">Try again</a>', '<a href="/">Go to sites</a>']) expect(page, at).toContain(want);
    }
    const part = await w.go("/sites/1/panel?dim=path", { headers: { "HX-Request": "true" } });
    expect([part.status, await part.text()]).toEqual([503, "The database is busy. Try again in a few seconds.\n"]);
    failing("disk I/O error");
    const broken = await w.go("/settings"), said = await broken.text();
    expect(broken.status).toBe(500);
    expect(said).toContain("<h1>Something went wrong</h1>"); expect(said).not.toContain("disk I/O");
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
    expect(await (await w.go("/settings/signin")).text()).toContain("Emergency access is switched on");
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
    expect([added.status, w.loc(added)]).toEqual([303, "/sites/1/setup"]);
    const bad = await w.go("/settings/sites", { form: { csrf, name: "Other", timezone: "Nowhere/Land" } });
    expect(bad.status).toBe(400); expect(await bad.text()).toContain("unknown timezone");

    const saved = await w.go("/sites/1/setup", { form: { csrf, name: "Shop 2", domains: "example.com", timezone: "Europe/London", recognise: "week", recognise_days: "3", location: "region", ip_mode: "masked",
      collect_referrer: "on", collect_props: "on", ignore_ips: "192.0.2.10\n2001:db8::/32", trusted_sources: "", keep_query: "page" } });
    expect(saved.status).toBe(200);
    const after = await saved.text();
    expect(after).toMatch(/<div class="savebar" id="saved">.*<span class="saved" role="status"><i><\/i>Saved at \d\d:\d\d<\/span>/);
    const site = (await w.sites.byId(1))!;
    expect(site).toMatchObject({ name: "Shop 2", domains: ["example.com"], saltInterval: "week" });
    expect(site.settings).toEqual({ collect: { referrer: true, user_agent: false, screen: false, language: false, utm: false, props: true, identify: false, performance: false, location: "region" },
      ip_mode: "masked", ignore_ips: ["192.0.2.10", "2001:db8::/32"], trusted_sources: [], keep_query: ["page"] });
    // The page shows what was saved, as the choices it offers.
    for (const want of ['name="recognise" value="week" checked', 'name="location" value="region" checked', 'name="ip_mode" value="masked" checked',
      'name="collect_referrer" checked', '<option selected>Europe/London</option>', "192.0.2.10\n2001:db8::/32</textarea>", "Save Shop 2"]) expect(after).toContain(want);
    expect(after).not.toContain('name="collect_screen" checked');

    // A number of days is a choice with a number beside it.
    expect((await w.go("/sites/1/setup", { form: { csrf, name: "Shop 2", timezone: "Europe/London", recognise: "days", recognise_days: "3" } })).status).toBe(200);
    expect((await w.sites.byId(1))!.saltInterval).toBe("3d");
    const days = await (await w.go("/sites/1/setup")).text();
    expect(days).toContain('name="recognise" value="days" class="days" checked'); expect(days).toContain('name="recognise_days" min="1" max="366" value="3"');

    const issued = await (await w.go("/sites/1/setup/key", { form: { csrf } })).text();
    const key = /gw_[0-9a-f]{48}/.exec(issued)![0];
    expect(issued).toContain("New key issued. Copy it now: it will not be shown again.");
    expect(issued).toContain(`<span class="mono" id="new-key">${key}</span><button type="button" class="btn ghost small" data-copy="new-key" hidden>Copy</button>`);
    expect(issued).toContain("A key is in use.");
    expect(await checkIngestKey((await w.sites.byId(1))!, key)).toBe(true);
    expect(await (await w.go("/sites/1/setup")).text()).not.toContain(key);
    const removed = await (await w.go("/sites/1/setup/key/remove", { form: { csrf } })).text();
    expect(removed).toContain("The key no longer works."); expect(removed).toContain("None issued.");
    expect(await checkIngestKey((await w.sites.byId(1))!, key)).toBe(false);

    expect((await w.go("/sites/1")).status).toBe(200);
    expect((await w.go("/sites/99/setup")).status).toBe(404);
    expect((await w.go("/sites/99/setup", { form: { csrf, name: "x", timezone: "UTC" } })).status).toBe(404);
  });

  it("puts a site's tracking code and its settings on one page", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf();
    await w.go("/settings/sites", { form: { csrf, name: "Shop", domains: "shop.example.com", timezone: "Europe/London" } });
    await w.sites.create({ name: "Other", timezone: "UTC" });
    const site = (await w.sites.byId(1))!;
    let page = await (await w.go("/sites/1/setup")).text();
    for (const want of ["<title>Shop · Setup and settings · goodwill</title>", '<a href="/sites/1/setup" aria-current="true">Shop</a>', '<a href="/sites/2/setup">Other</a>',
      '<a href="/sites/1/setup" aria-current="page">Setup and settings</a>',
      // The sections, in the order of the rail that leads to them.
      '<a href="#people" class="cur">People</a>', '<a href="#tracking">Tracking code</a>', '<a href="#events">Custom events</a>', '<a href="#details">Site details</a>', '<a href="#privacy">Privacy</a>',
      '<a href="#collected">Collected</a>', '<a href="#rules">Addresses and paths</a>', '<a href="#key">Ingest key</a>',
      "every page of shop.example.com", `&lt;script defer src=&quot;${SITE}/script.js&quot; data-website-id=&quot;${site.publicId}&quot;&gt;&lt;/script&gt;`,
      'data-copy="snippet" hidden>Copy</button>', "No events have arrived yet.", '<a class="btn ghost small" href="/sites/1/setup">Check again</a>',
      'umami.track("signup", { plan: "free" })', `<span class="mono" id="website-id">${site.publicId}</span>`,
      '<form id="site-form" method="post" action="/sites/1/setup#saved">', 'name="recognise" value="day" checked', 'name="location" value="city" checked',
      "Always kept as well, when your proxy or a trusted sender provides them: the visitor’s timezone, the name and number of their network operator, the HTTP and TLS version, and the data centre that took the request.", 'name="ip_mode" value="full" checked',
      "None issued.", '<button class="btn ghost" type="submit">Issue a key</button>', '<button class="btn" type="submit" form="site-form">Save Shop</button>', '<a href="/sites/1">Back to its overview</a>',
      "<option selected>Europe/London</option>", "<option>UTC</option>", "<option>Asia/Hong_Kong</option>"]) expect(page, want).toContain(want);
    expect(page).not.toContain("Saved at");
    expect(page).not.toContain("the address you are using now");
    // (The footer's choice of theme is the one form without a token: it changes nothing but this browser's look.)
    // Every form on it carries the token, and none sits inside another.
    expect(page.match(/<form (?!class="themes")/g)!.length).toBe(page.match(/name="csrf"/g)!.length);
    expect(page).not.toMatch(/<form(?:(?!<\/form>)[\s\S])*<form/);

    // Once an event has come, the page says when and from where.
    await w.db.run("insert into events (site_id, ts, local_day, local_hour, kind, visitor, visit, host, path) values (1, ?, 20260101, 0, 1, x'01', x'02', 'shop.example.com', '/')", [w.state.now - 150]);
    page = await (await w.go("/sites/1/setup")).text();
    expect(page).toMatch(/<p class="status on" role="status"><i><\/i><span>Events are arriving\. The latest came 2 minutes ago, from shop\.example\.com\. Checked at \d\d:\d\d\.<\/span>/);

    // What cannot be saved is said, and what was typed is kept for another go; nothing is stored.
    for (const [form, problem] of [
      [{ timezone: "Nowhere/Land" }, "unknown timezone"], [{ recognise: "days", recognise_days: "0" }, "must be a whole number, 1 or more"],
      [{ recognise: "days", recognise_days: "" }, "must be a whole number"], [{ recognise: "fortnight" }, "salt interval"], [{ salt_interval: "fortnight", recognise: undefined }, "salt interval"],
      [{ location: "moon" }, "location"], [{ ip_mode: "none" }, "ip mode"], [{ name: " " }, "site name is required"],
    ] as [Record<string, string | undefined>, string][]) {
      const sent = Object.fromEntries(Object.entries({ csrf, name: "Typed name", domains: "typed.example.com", timezone: "Europe/London", recognise: "day", location: "city", ip_mode: "full", keep_query: "q", ...form })
        .filter(([, v]) => v !== undefined)) as Record<string, string>;
      const r = await w.go("/sites/1/setup", { form: sent });
      const text = await r.text();
      expect(r.status, problem).toBe(400);
      expect(text, problem).toMatch(new RegExp(`<p class="error" role="alert" id="saved">Not saved: [^<]*${problem}`));
      if (sent.name === "Typed name") expect(text).toContain('value="Typed name"');
      expect(text).toContain('value="typed.example.com"');
      if (sent.location === "city") expect(text).toContain('name="location" value="city" checked');
      // The page is still the stored site's: its name in the heading and on the button.
      expect(text).toContain("Save Shop");
    }
    expect(await w.sites.byId(1)).toMatchObject({ name: "Shop", domains: ["shop.example.com"], saltInterval: "day" });
    // A timezone this runtime does not list stays on offer for the site that has it.
    await w.db.run("update sites set timezone = 'Mars/Olympus' where id = 2");
    expect(await (await w.go("/sites/2/setup")).text()).toContain("<option selected>Mars/Olympus</option>");

    // The address the settings used to have leads here, and forms posted to it are still taken.
    const old = await w.go("/settings/sites/1");
    expect([old.status, w.loc(old)]).toEqual([303, "/sites/1/setup"]);
    expect((await w.go("/settings/sites/99")).status).toBe(404);
    const viaOld = await w.go("/settings/sites/1", { form: { csrf, name: "Shop", domains: "", timezone: "Europe/London", salt_interval: "week", location: "none", ip_mode: "full" } });
    expect(viaOld.status).toBe(200);
    expect(await w.sites.byId(1)).toMatchObject({ domains: [], saltInterval: "week" });
    expect(await (await w.go("/settings/sites/1/key", { form: { csrf } })).text()).toMatch(/gw_[0-9a-f]{48}/);
    await w.go("/settings/sites/1/key/remove", { form: { csrf } });
    expect((await w.sites.byId(1))!.ingestKeyHash).toBeNull();
  });

  it("asks before doing what cannot be undone, without needing script", async () => {
    const w = make(); await w.emergency();
    const csrf = await w.csrf();
    await w.go("/settings/sites", { form: { csrf, name: "Shop", timezone: "UTC" } });
    await w.go("/settings/accounts", { form: { csrf, username: "ada", password: "long enough password" } });
    // The button that does the thing is inside a <details>: it cannot be reached before the question has been opened.
    const ask = (button: string, kind: string, question: string, yes: string) =>
      `<details class="ask"><summary class="btn ${kind}"><span class="q">${button}</span><span class="x">Cancel</span></summary><b>${question}</b><button class="btn danger solid small" type="submit">${yes}</button></details></form>`;
    const settings = await (await w.go("/settings/signin")).text();
    expect(settings).toContain(`<form method="post" action="/settings/people/end"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="sub" value="emergency:admin">`
      + ask("Sign out", "danger small", "End all of admin (emergency access)&#39;s sessions? They will have to sign in again.", "End sessions"));
    expect(settings).toMatch(new RegExp(`<form method="post" action="/settings/accounts/\\d+/remove"><input type="hidden" name="csrf" value="${csrf}">`
      + ask("Remove", "danger small", "Remove the account ada\\? It is signed out everywhere and loses its access\\.", "Remove account").replaceAll("(", "\\(").replaceAll(")", "\\)")));
    expect(settings.match(/<details class="ask">/g)).toHaveLength(2);
    // Issuing the first key undoes nothing, so it is one step; replacing or removing a key is two.
    let page = await (await w.go("/sites/1/setup")).text();
    expect(page).not.toContain('<details class="ask">');
    page = await (await w.go("/sites/1/setup/key", { form: { csrf } })).text();
    expect(page).toContain(`<form method="post" action="/sites/1/setup/key#key"><input type="hidden" name="csrf" value="${csrf}">` + ask("Issue a new key", "ghost", "Issue a new key? The present key stops working at once.", "Issue a new key"));
    expect(page).toContain(`<form method="post" action="/sites/1/setup/key/remove#key"><input type="hidden" name="csrf" value="${csrf}">` + ask("Remove key", "danger", "Remove the key? Servers using it will be refused.", "Remove key"));
    expect(page).toContain("Issuing a new key cancels the old one.");
    // No submit button of these forms is outside its question.
    for (const m of page.matchAll(/<form method="post" action="\/sites\/1\/setup\/key[^"]*">([\s\S]*?)<\/form>/g)) expect(m[1]!.replace(/<details[\s\S]*<\/details>/, "")).not.toContain("<button");
  });

  it("lists the sites and who is signed in on the settings page", async () => {
    const w = make({ service: true }); await w.emergency();
    const csrf = await w.csrf();
    await w.go("/settings/sites", { form: { csrf, name: "Shop", domains: "shop.example.com www.example.org", timezone: "Europe/London" } });
    const site = (await w.sites.byId(1))!;
    const page = await (await w.go("/settings")).text() + await (await w.go("/settings/signin")).text();
    for (const want of ['<h1 class="huge">Settings</h1>', '<nav class="pivot sub" aria-label="Settings"><a href="/settings" aria-current="page">Sites</a><a href="/settings/people">People</a><a href="/settings/signin">Signing in</a></nav>',
      '<a href="/settings">Sites</a><a href="/settings/people">People</a><a href="/settings/signin" aria-current="page">Signing in</a>', '<td class="nm"><a href="/sites/1">Shop</a></td>',
      `<td class="id"><span class="mono" id="id-1">${site.publicId}</span> <button type="button" class="btn ghost small" data-copy="id-1" hidden aria-label="Copy website id of Shop">Copy</button></td>`,
      '<td class="dom" data-l="Domains">shop.example.com, www.example.org</td><td class="tz" data-l="Timezone">Europe/London</td><td data-l="Ingest key">none</td>',
      '<a href="/sites/1/setup">Setup and settings<span class="sr"> of Shop</span></a>', '<section class="sec last narrow" id="add">', '<select id="new-tz" name="timezone" required><option selected>UTC</option>',
      "People sign in with Test Sign-in, which decides who may enter.", "Emergency access is switched on", "Accounts kept here", "Signed in now"]) expect(page, want).toContain(want);
    expect(page).toMatch(/<b>admin \(emergency access\)<\/b> <span class="sub">emergency, 1 session, last active \d+ [A-Z][a-z]{2} \d{4} \d\d:\d\d UTC<\/span>/);
    w.host.config.noAccounts = true;
    expect(await (await w.go("/settings/signin")).text()).not.toContain("Accounts kept here");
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
    const w = make({ firstAdmin: false }); await w.emergency();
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
    expect(await (await w.go("/settings/signin")).text()).toContain("password, 1 session");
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
    expect(await (await w.go("/settings/signin")).text()).not.toContain("Accounts kept here");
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

  it("lets a browser choose light or dark, before and after signing in", async () => {
    const w = make();
    const post = (theme: string, cookie = "", from = `${SITE}/signin?why=out`) => w.app.request(`${SITE}/theme`, { method: "POST", redirect: "manual", body: new URLSearchParams({ theme }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE, Referer: from, cookie } });
    const page = async (cookie: string) => (await w.app.request(`${SITE}/signin`, { headers: { cookie } })).text();
    // Without a choice the page follows the system.
    const auto = await page("");
    expect(auto).toContain('<html lang="en">');
    expect(auto).toContain('value="auto" aria-pressed="true"');
    // A choice is kept by the browser and sends the person back where they were.
    const dark = await post("dark");
    expect(dark.status).toBe(303);
    expect(dark.headers.get("location")).toBe("/signin?why=out");
    // An address on this site that would read as another site once it is a redirect is not followed.
    expect((await post("dark", "", `${SITE}//elsewhere.example/`)).headers.get("location")).toBe("/");
    expect(dark.headers.getSetCookie().join()).toMatch(/gw_theme=dark; .*HttpOnly.*SameSite=Lax/i);
    const chosen = await page("gw_theme=dark");
    expect(chosen).toContain('<html lang="en" data-theme="dark">');
    expect(chosen).toContain('value="dark" aria-pressed="true"');
    expect(chosen).toContain('value="auto" aria-pressed="false"');
    expect(await page("gw_theme=light")).toContain('data-theme="light"');
    // Anything else in the cookie is as good as none, and "auto" forgets the choice.
    expect(await page("gw_theme=%22%3E%3Cscript")).toContain('<html lang="en">');
    expect((await post("auto", "gw_theme=dark")).headers.getSetCookie().join()).toMatch(/gw_theme=;.*Max-Age=0/i);
    // Never to somewhere else, and not at another site's bidding.
    expect((await post("light", "", "https://elsewhere.example/x")).headers.get("location")).toBe("/");
    expect((await w.app.request(`${SITE}/theme`, { method: "POST", body: "theme=dark", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://elsewhere.example" } })).status).toBe(403);
    // Signed in, on a whole page; the parts of a page sent to htmx are left alone.
    await w.emergency();
    w.jar.gw_theme = "dark";
    expect(await (await w.go("/settings")).text()).toContain('data-theme="dark"');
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
