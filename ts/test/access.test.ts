// Who may see what, through the whole program as browsers would use it. The grid below is the heart of
// it: every address the program answers, asked for by every kind of person, with what each must get.
// The addresses are taken from the program itself, so one added later and left out of the grid fails here.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { accessOf } from "../src/core/access.ts";
import { atLeast, FIRST, levelOf, peopleOf, type Level } from "../src/core/people.ts";
import { sitesOf } from "../src/core/sites.ts";
import type { Db, Param } from "../src/core/types.ts";
import { needOf } from "../src/dashboard/gate.ts";
import { BROWSER, someone, testHost } from "./helpers.ts";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

const SITE = "https://stats.example.com", SECRET = "emergency-secret-for-tests", PASSWORD = "a long enough password";

/** One browser: its own cookies. */
function browser(app: ReturnType<typeof createApp>) {
  const jar: Record<string, string> = {};
  const go = async (at: string, init: { form?: Record<string, string>; headers?: Record<string, string> } = {}) => {
    const r = await app.request(SITE + at, {
      method: init.form ? "POST" : "GET", redirect: "manual", body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "), "User-Agent": BROWSER, ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE } : {}), ...init.headers },
    });
    for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(";")[0]!.split(/=(.*)/s) as [string, string]; if (v && !/max-age=0/i.test(c)) jar[k] = v; else delete jar[k]; }
    return r;
  };
  return { go, jar, signIn: (username: string, password = PASSWORD) => go("/signin", { form: { username, password } }) };
}

/** An installation with two sites and password accounts, nobody given anything yet. */
async function world(opts: { firstAdmin?: boolean; accounts?: string[] } = {}) {
  const t = testHost({ config: { publicUrl: SITE, secureCookies: true, adminSecret: SECRET, firstAdmin: opts.firstAdmin ?? false } });
  const app = createApp(t.host), sites = sitesOf(t.db, t.host.now), people = peopleOf(t.db, t.host.now), accounts = accessOf(t.host);
  const one = await sites.create({ name: "Example Journal", timezone: "UTC", domains: ["journal.example.com"] });
  const two = await sites.create({ name: "Docs", timezone: "UTC", domains: ["docs.example.com"] });
  for (const name of opts.accounts ?? []) expect(await accounts.setAccount(name, PASSWORD)).toBeNull();
  const emergency = browser(app);
  const person = async (name: string) => (await people.list()).find((p) => p.name === name)!;
  const BY = { sub: "emergency:admin", name: "admin (emergency access)" };
  /** Gives someone what the map says, as an administrator would. */
  const give = async (name: string, admin: boolean, levels: Record<number, Level | null> = {}) =>
    expect(await people.save(BY, await person(name), admin, new Map(Object.entries(levels).map(([id, l]) => [Number(id), l])), new Map([[one.id, one.name], [two.id, two.name]]))).toBeNull();
  const csrfOf = async (name: string) => (await t.db.first<{ csrf: string }>("select csrf from sessions where who = ? order by began desc", [name]))!.csrf;
  const log = async () => (await t.db.all<{ name: string; what: string; by_name: string }>("select name, what, by_name from access_log order by id")).map((r) => `${r.name}: ${r.what}${r.by_name ? ` (by ${r.by_name})` : ""}`);
  return { ...t, app, sites, people, accounts, one, two, emergency, person, give, csrfOf, log, browser: () => browser(app) };
}

describe("the one function that decides", () => {
  it("gives an administrator everything, others what they were given, and nobody anything by default", () => {
    expect(levelOf(someone(), 1)).toBe("admin");
    expect(levelOf(someone("v", { 1: "viewer" }), 1)).toBe("viewer");
    expect(levelOf(someone("v", { 1: "viewer" }), 2)).toBeNull();
    expect(levelOf(someone("m", { 2: "manager" }), 2)).toBe("manager");
    for (const odd of [null, undefined, { admin: false, access: new Map() }, { admin: "yes" as never, access: new Map() }, { admin: 1 as never, access: new Map() },
      { admin: false, access: new Map([[1, "owner" as never]]) }, { admin: false, access: new Map([[1, "admin" as never]]) }]) expect(levelOf(odd, 1)).toBeNull();
    expect([atLeast(null, "viewer"), atLeast("viewer", "viewer"), atLeast("viewer", "manager"), atLeast("manager", "manager"), atLeast("manager", "admin"), atLeast("admin", "admin")])
      .toEqual([false, true, false, true, false, true]);
  });

  it("asks an administrator for every address it has not been told about, and a manager for anything under a site's setup", () => {
    expect(needOf("/")).toEqual({ for: "anyone" });
    for (const path of ["/settings", "/settings/people", "/settings/people/3/remove", "/settings/sites/1", "/settingsx", "/reports", "/sites", "//sites/1", "/Sites/1", "", "/sites/1%2Fsetup/x/../.."]) {
      const need = needOf(path);
      expect(need.for === "admin" || (need.for === "site" && need.id === null), path).toBe(true);
    }
    const site = (path: string) => { const n = needOf(path); return n.for === "site" ? `${n.id}:${n.need}` : n.for; };
    expect(["/sites/1", "/sites/1/", "/sites/1/panel", "/sites/1/realtime/data", "/sites/1/something/new", "/sites/1/setupx", "/sites/12/export"].map(site))
      .toEqual(["1:viewer", "1:viewer", "1:viewer", "1:viewer", "1:viewer", "1:viewer", "12:viewer"]);
    expect(["/sites/1/setup", "/sites/1/setup/key", "/sites/1/setup/key/remove", "/sites/1/setup/anything/new"].map(site)).toEqual(["1:manager", "1:manager", "1:manager", "1:manager"]);
    expect(["/sites/1/setup/people", "/sites/1/setup/people/3"].map(site)).toEqual(["1:admin", "1:admin"]);
    expect(["/sites/0", "/sites/01", "/sites/abc", "/sites/1.5", "/sites/-1", "/sites/", "/sites/99999999999999999999", "/sites/1e3", "/sites/ 1"].map(site)).toEqual(Array(9).fill("null:viewer"));
  });
});

// ---- The grid ----

const ROLES = ["administrator", "manager of 1", "viewer of 1", "no access", "manager of 2", "signed out"] as const;
type Role = (typeof ROLES)[number];
/**
 * What someone gets: "ok" is the page or the change (any answer that is neither a refusal nor a way to the
 * sign-in page); "gone" is the not-found page, byte for byte what the same person gets for a site or an
 * address that does not exist; "signin" is being sent to sign in.
 */
type Outcome = "ok" | "gone" | "signin";
const OUT = "signin" as const;
const only = (...allowed: Role[]): Record<Role, Outcome> => Object.fromEntries(ROLES.map((r) => [r, r === "signed out" ? OUT : allowed.includes(r) ? "ok" : "gone"])) as Record<Role, Outcome>;
const ADMIN = only("administrator");
/** What a route under a site gives when it is asked for site 1, and for site 2. */
const perSite = (need: "viewer" | "manager" | "admin") => ({
  1: need === "viewer" ? only("administrator", "manager of 1", "viewer of 1") : need === "manager" ? only("administrator", "manager of 1") : ADMIN,
  2: need === "admin" ? ADMIN : only("administrator", "manager of 2"),
});

interface Line {
  /** Who gets what; by site for an address under /sites/:id. "open" is an address that does not ask who is asking; "passing" is something every request passes through, not an address. */
  expect: Record<Role, Outcome> | { 1: Record<Role, Outcome>; 2: Record<Role, Outcome> } | "open" | "passing";
  /** What is added to the address, and the form posted with it. */
  query?: string; form?: Record<string, string>;
}
const SITE_FORM = { name: "Renamed", domains: "", timezone: "UTC", recognise: "day", location: "city", ip_mode: "full" };
const GRID: Record<string, Line> = {
  // Public: the tracker, the theme, and signing in and out, which decide for themselves.
  "GET /api/heartbeat": { expect: "open" }, "OPTIONS /api/send": { expect: "open" }, "OPTIONS /api/batch": { expect: "open" }, "POST /api/send": { expect: "open" }, "POST /api/batch": { expect: "open" },
  "POST /theme": { expect: "open" }, "GET /api/signin/start": { expect: "open" }, "GET /api/signin/callback": { expect: "open" }, "POST /api/signin/logout": { expect: "open" },
  "GET /signin": { expect: "open" }, "POST /signin": { expect: "open" }, "POST /signout": { expect: "open" },
  "ALL /*": { expect: "passing" }, "ALL /": { expect: "passing" },

  "GET /": { expect: only(...ROLES) },
  // A site's figures: its viewers and better.
  "GET /sites/:id": { expect: perSite("viewer"), query: "?period=today" },
  "GET /sites/:id/panel": { expect: perSite("viewer"), query: "?dim=path" },
  "GET /sites/:id/event": { expect: perSite("viewer"), query: "?name=signup" },
  "GET /sites/:id/realtime": { expect: perSite("viewer") },
  "GET /sites/:id/realtime/data": { expect: perSite("viewer") },
  // Its setup page, settings and ingest key: its managers and better.
  "GET /sites/:id/setup": { expect: perSite("manager") },
  "POST /sites/:id/setup": { expect: perSite("manager"), form: SITE_FORM },
  "POST /sites/:id/setup/key": { expect: perSite("manager"), form: {} },
  "POST /sites/:id/setup/key/remove": { expect: perSite("manager"), form: {} },
  // Who has the site: administrators.
  "POST /sites/:id/setup/people": { expect: perSite("admin"), form: {} },
  // Anything else under a site is not there, for anyone.
  "ALL /sites/*": { expect: only() },

  // The installation's settings, and everything under them: administrators.
  "GET /settings": { expect: ADMIN }, "GET /settings/signin": { expect: ADMIN }, "GET /settings/people": { expect: ADMIN }, "GET /settings/people/:pid": { expect: ADMIN },
  "POST /settings/sites": { expect: ADMIN, form: { name: "Another", domains: "", timezone: "UTC" } },
  "POST /settings/people/end": { expect: ADMIN, form: { sub: "service:nobody-at-all" } },
  "POST /settings/people/:pid": { expect: ADMIN, form: { admin: "no" } },
  "POST /settings/people/:pid/remove": { expect: ADMIN, form: {} },
  "POST /settings/accounts": { expect: ADMIN, form: { username: "extra", password: PASSWORD } },
  "POST /settings/accounts/:id/remove": { expect: ADMIN, form: {} },
  // Where a site's settings used to live.
  "GET /settings/sites/:id": { expect: ADMIN }, "POST /settings/sites/:id": { expect: ADMIN, form: SITE_FORM },
  "POST /settings/sites/:id/key": { expect: ADMIN, form: {} }, "POST /settings/sites/:id/key/remove": { expect: ADMIN, form: {} },
};

describe("every address, for every kind of person", () => {
  it("is in the grid, and gives each of them what the grid says", async () => {
    const w = await world({ accounts: ["sam", "amara", "tomas", "jo", "chen", "spare"] });
    const routes = [...new Set(w.app.routes.map((r) => `${r.method} ${r.path}`))];
    // The whole point: nothing the program answers is missing here, and nothing here is no longer answered.
    expect(routes.filter((r) => !(r in GRID)), "addresses the program answers that the grid does not list").toEqual([]);
    expect(Object.keys(GRID).filter((r) => !routes.includes(r)), "addresses in the grid that the program no longer answers").toEqual([]);

    const names: Record<Exclude<Role, "signed out">, string> = { administrator: "sam", "manager of 1": "amara", "viewer of 1": "tomas", "no access": "jo", "manager of 2": "chen" };
    const browsers = Object.fromEntries(ROLES.map((r) => [r, w.browser()])) as Record<Role, ReturnType<typeof browser>>;
    for (const [role, name] of Object.entries(names)) expect((await browsers[role as Role].signIn(name)).status, name).toBe(303);
    // Someone for the administrator's pages to be about, who signs in and goes away again.
    await w.browser().signIn("spare");
    await w.give("sam", true);
    await w.give("amara", false, { 1: "manager" });
    await w.give("tomas", false, { 1: "viewer" });
    await w.give("chen", false, { 2: "manager" });
    const csrf: Partial<Record<Role, string>> = {};
    for (const [role, name] of Object.entries(names)) csrf[role as Role] = await w.csrfOf(name);

    const seen: string[] = [];
    for (const route of routes) {
      const line = GRID[route]!, [method, pattern] = route.split(" ") as [string, string];
      if (line.expect === "passing") continue;
      if (line.expect === "open") {
        // Not the gate's business: it must neither hide these nor ask who is asking. (What each does is tested where it belongs.)
        const r = await w.app.request(SITE + pattern, { method, redirect: "manual", headers: { Origin: SITE, "User-Agent": BROWSER } });
        expect(r.headers.get("location"), `${route} is open`).not.toBe("/signin");
        // Not found only where the installation has no sign-in service for the address to belong to.
        if (!pattern.startsWith("/api/signin/")) expect(r.status, `${route} is open`).not.toBe(404);
        continue;
      }
      for (const siteId of pattern.includes(":id") && !pattern.includes("accounts") ? [1, 2] : [0]) {
        const want = "administrator" in line.expect ? line.expect : line.expect[siteId as 1 | 2];
        for (const role of [...ROLES.slice(1), ROLES[0]]) {
          // The administrator goes last, so that what they are allowed to remove is still there for the others to be refused.
          const spare = await w.person("spare"), account = await w.db.first<{ id: number }>("select id from users where username = 'spare'");
          const fill = (id: string | number) => pattern.replace("/sites/*", `/sites/${id}/no/such/part`).replace(":id", pattern.includes("accounts") ? String(account?.id ?? 999) : String(id)).replace(":pid", String(spare?.id ?? 999));
          const ask = (at: string) => browsers[role].go(at + (line.query ?? ""), method === "GET" || method === "ALL" ? {} : { form: { ...line.form, csrf: csrf[role] ?? "none" } });
          // What this person gets for a site, or an address, that does not exist at all.
          const absent = await ask(pattern.includes(":id") || pattern.includes("*") ? fill(999) : "/no/such/address");
          const r = await ask(fill(siteId || 1));
          const label = `${role}: ${method} ${fill(siteId || 1)}`;
          seen.push(label);
          if (want[role] === "signin") {
            expect([r.status, r.headers.get("location")], label).toEqual([303, "/signin"]);
          } else if (want[role] === "gone") {
            expect(r.status, label).toBe(404);
            expect(absent.status, `${label} (absent)`).toBe(404);
            // Not one byte tells a site that is someone else's from a site that is not there.
            expect(await r.text(), label).toBe(await absent.text());
            expect([...r.headers].filter(([k]) => k !== "set-cookie"), label).toEqual([...absent.headers].filter(([k]) => k !== "set-cookie"));
          } else {
            expect(r.status < 400 && r.headers.get("location") !== "/signin", `${label} gave ${r.status}`).toBe(true);
          }
        }
      }
    }
    // 6 kinds of person, for each address that is gated: 15 that name a site, asked for each of the two sites, and 10 that do not.
    expect(seen.length).toBe(6 * (15 * 2 + 10));
    // The parts of a page that htmx fetches are refused in a word, the same word.
    for (const at of ["/sites/2/panel?dim=path", "/sites/999/panel?dim=path", "/sites/2/realtime/data", "/sites/1/setup", "/settings/people"]) {
      const part = await browsers["viewer of 1"].go(at, { headers: { "HX-Request": "true" } });
      expect([part.status, await part.text()], at).toEqual([404, "not found\n"]);
    }
    // And nothing the refused asked for was done.
    expect((await w.sites.list()).map((s) => s.name)).toEqual(["Renamed", "Renamed", "Another"]);
    expect((await w.accounts.accounts()).map((a) => a.username)).toEqual(["amara", "chen", "extra", "jo", "sam", "tomas"]);
    expect((await w.people.list()).map((p) => p.name).sort()).toEqual(["amara", "chen", "jo", "sam", "tomas"]);
  }, 120_000);
});

describe("a viewer", () => {
  it("is never shown the website id, the tracking code or the ingest key, nor a way to them", async () => {
    const w = await world({ accounts: ["tomas"] });
    const b = w.browser(); await b.signIn("tomas");
    await w.give("tomas", false, { 1: "viewer", 2: "viewer" });
    const key = await w.sites.newIngestKey(1);
    // Site 2 has had an event; site 1 has had none, and shows its page for a site that is waiting.
    await w.db.run("insert into events (site_id, ts, local_day, local_hour, kind, name, visitor, visit, path, props) values (2, ?, 20260615, 13, 2, 'signup', 'v', 's', '/', '{\"plan\":\"free\"}')", [w.state.now - 60]);
    const pages = ["/", "/sites/1", "/sites/2?period=today", "/sites/2/panel?dim=path&period=today", "/sites/2/panel?dim=event&all=1", "/sites/2/event?name=signup&period=today", "/sites/2/realtime", "/sites/2/realtime/data", "/sites/1/realtime", "/sites/3", "/settings"];
    let all = "";
    for (const at of pages) for (const headers of [{}, { "HX-Request": "true" }] as Record<string, string>[]) all += await (await b.go(at, { headers })).text();
    expect(all).toContain("Waiting for the first visit");
    expect(all).toContain("Example Journal");
    for (const secret of [w.one.publicId, w.two.publicId, key, "script.js", "data-website-id", "website-id", "Tracking code", "tracking code", "/setup", "Setup and settings", 'href="/settings', "Add a site", "gw_"]) expect(all, secret).not.toContain(secret);
    // A manager of one of them is shown that one's, and still not the other's.
    await w.give("tomas", false, { 1: "manager" });
    const own = await (await b.go("/sites/1")).text() + await (await b.go("/sites/1/setup")).text();
    for (const shown of [w.one.publicId, "script.js", '<a href="/sites/1/setup"', '<a href="#tracking" class="cur">Tracking code</a>', "Ingest key"]) expect(own, shown).toContain(shown);
    // Who else has the site is not a manager's to see or change.
    for (const hidden of [w.two.publicId, 'id="people"', "#people", "/setup/people", 'href="/settings', '<a href="/sites/2/setup"']) expect(own, hidden).not.toContain(hidden);
    // From its setup page, the other site is reached at the part of it this person has.
    expect(own).toContain('<a href="/sites/2">Docs</a>');
  });
});

describe("a change", () => {
  it("applies to the very next request of a session that is open", async () => {
    const w = await world({ accounts: ["amara"] });
    const b = w.browser(); await b.signIn("amara");
    const status = async (at: string) => (await b.go(at)).status;
    expect([await status("/sites/1"), await status("/sites/1/setup"), await status("/settings")]).toEqual([404, 404, 404]);
    expect(await (await b.go("/")).text()).toContain("Ask an administrator for access.");
    await w.give("amara", false, { 1: "viewer" });
    expect([await status("/sites/1"), await status("/sites/1/setup"), await status("/sites/2"), await status("/settings")]).toEqual([200, 404, 404, 404]);
    await w.give("amara", false, { 1: "manager" });
    expect([await status("/sites/1"), await status("/sites/1/setup"), await status("/sites/2"), await status("/settings")]).toEqual([200, 200, 404, 404]);
    await w.give("amara", true);
    expect([await status("/sites/2"), await status("/sites/2/setup"), await status("/settings"), await status("/settings/people")]).toEqual([200, 200, 200, 200]);
    await w.accounts.setAccount("zed", PASSWORD); await w.browser().signIn("zed"); await w.give("zed", true);
    await w.give("amara", false, { 1: null });
    expect([await status("/sites/1"), await status("/sites/2"), await status("/settings")]).toEqual([404, 404, 404]);
    // The live view's own requests are answered the same way.
    await w.give("amara", false, { 2: "viewer" });
    expect([await status("/sites/2/realtime/data"), await status("/sites/1/realtime/data")]).toEqual([200, 404]);
  });

  it("made from the pages is checked, written down, and takes effect", async () => {
    const w = await world({ accounts: ["amara", "tomas"] });
    await w.emergency.signIn("admin", SECRET);
    const a = w.browser(), t = w.browser(); await a.signIn("amara"); await t.signIn("tomas");
    const csrf = await w.csrfOf("admin (emergency access)"), amara = await w.person("amara"), tomas = await w.person("tomas");
    const post = (at: string, form: Record<string, string>) => w.emergency.go(at, { form: { csrf, ...form } });

    // The list, before anything is given.
    let page = await (await w.emergency.go("/settings/people")).text();
    for (const want of ['<a href="/settings/people" aria-current="page">People</a>', `<td class="nm"><a href="/settings/people/${amara.id}">amara</a></td><td><span class="sub">none</span></td><td class="r sub">today `,
      "People appear here after they first sign in. Times are in UTC."]) expect(page, want).toContain(want);
    expect(page).not.toContain("admin (emergency access)</a>");
    expect(page).not.toContain("<h2>Changes</h2>");

    // A person's page: a form that says what they are now.
    page = await (await w.emergency.go(`/settings/people/${amara.id}`)).text();
    for (const want of ['<a class="crumb" href="/settings/people">People</a>', '<h1 class="huge name">amara</h1>', '<div class="block adm off"><b>Administrator</b><fieldset class="choice"><legend class="sr">Administrator</legend>',
      '<input type="radio" name="admin" value="no" checked>', '<legend class="sr">Example Journal</legend><label><input type="radio" name="s1" value="none" checked><span>none</span></label><label><input type="radio" name="s1" value="viewer"><span>viewer</span></label><label><input type="radio" name="s1" value="manager"><span>manager</span></label>',
      '<small class="sub">docs.example.com</small>', `<form method="post" action="/settings/people/${amara.id}/remove">`, "Remove all access and sign them out? They can sign in again but will see no sites."]) expect(page, want).toContain(want);

    expect((await post(`/settings/people/${amara.id}`, { admin: "no", s1: "manager", s2: "viewer" })).status).toBe(200);
    expect((await post(`/settings/people/${amara.id}`, { admin: "no", s1: "viewer", s2: "viewer" })).status).toBe(200);
    // What is not one of the choices changes nothing; a site that does not exist is not given.
    expect((await post(`/settings/people/${amara.id}`, { admin: "no", s1: "owner", s2: "admin", s999: "manager", s3: "viewer" })).status).toBe(200);
    expect((await post(`/settings/people/${amara.id}`, { admin: "maybe", s1: "manager" })).status).toBe(400);
    expect((await post("/settings/people/999", { admin: "yes" })).status).toBe(404);
    expect((await post("/settings/people/abc", { admin: "yes" })).status).toBe(404);
    expect((await w.emergency.go(`/settings/people/${amara.id}`, { form: { csrf: "0".repeat(64), admin: "yes" } })).status).toBe(403);
    expect((await w.emergency.go(`/settings/people/${amara.id}`, { form: { csrf, admin: "yes" }, headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect([...(await w.person("amara")).access]).toEqual([[1, "viewer"], [2, "viewer"]]);
    expect(await w.db.all("select sub, site_id, level from access order by 1, 2")).toEqual([{ sub: amara.sub, site_id: 1, level: "viewer" }, { sub: amara.sub, site_id: 2, level: "viewer" }]);

    // From a site's own page: those who have it, and a way to add one who has not.
    page = await (await w.emergency.go("/sites/1/setup")).text();
    for (const want of ['<a href="#people" class="cur">People</a>', '<form method="post" action="/sites/1/setup/people#people">', `<td class="nm">amara</td><td class="r"><fieldset class="choice"><legend class="sr">amara</legend><label><input type="radio" name="p${amara.id}" value="none">`,
      `<input type="radio" name="p${amara.id}" value="viewer" checked>`, `<select name="add"><option value="">nobody</option><option value="${tomas.id}">tomas</option></select>`,
      '<input type="radio" name="add_level" value="viewer" checked>']) expect(page, want).toContain(want);
    expect((await post("/sites/1/setup/people", { [`p${amara.id}`]: "manager", add: String(tomas.id), add_level: "viewer" })).status).toBe(200);
    // Saved again as it stands, with nobody chosen to add: nothing changes and nothing is written down.
    expect((await post("/sites/1/setup/people", { [`p${amara.id}`]: "manager", add: "", add_level: "manager" })).status).toBe(200);
    expect((await post("/sites/1/setup/people", { [`p${amara.id}`]: "god", add: "999", add_level: "manager", p999: "manager" })).status).toBe(200);
    expect((await post("/sites/1/setup/people", { add: String(tomas.id), add_level: "owner" })).status).toBe(200);
    expect((await post("/sites/2/setup/people", { [`p${amara.id}`]: "none" })).status).toBe(200);
    expect(await w.db.all("select sub, site_id, level from access order by 1, 2")).toEqual([{ sub: amara.sub, site_id: 1, level: "manager" }, { sub: tomas.sub, site_id: 1, level: "viewer" }]);
    expect((await a.go("/sites/1/setup")).status).toBe(200);
    expect((await t.go("/sites/1")).status).toBe(200);

    // An administrator has no sites to be given: the list is gone from their page, and the site's page only names them.
    expect((await post(`/settings/people/${tomas.id}`, { admin: "yes" })).status).toBe(200);
    page = await (await w.emergency.go(`/settings/people/${tomas.id}`)).text();
    expect(page).toContain('<div class="block adm"><b>Administrator</b>');
    expect(page).toContain('<input type="radio" name="admin" value="yes" checked>');
    for (const absent of ["<h2>Sites</h2>", 'name="s1"']) expect(page, absent).not.toContain(absent);
    expect(await (await w.emergency.go("/sites/2/setup")).text()).toContain('<td class="nm">tomas</td><td class="r"><span class="sub">administrator</span></td>');
    expect(await (await w.emergency.go("/settings/people")).text()).toContain(`<a href="/settings/people/${tomas.id}">tomas</a></td><td>administrator</td>`);
    expect(await (await w.emergency.go("/settings/people")).text()).toContain(`<a href="/settings/people/${amara.id}">amara</a></td><td>Example Journal <span class="sub">manager</span></td>`);

    // Every change, once, in words; the latest first on the page, each person's own on theirs.
    expect(await w.log()).toEqual([
      "amara: manager of Example Journal (by admin (emergency access))", "amara: viewer of Docs (by admin (emergency access))",
      "amara: no longer manager of Example Journal, viewer (by admin (emergency access))",
      "amara: no longer viewer of Example Journal, manager (by admin (emergency access))", "tomas: viewer of Example Journal (by admin (emergency access))",
      "amara: no longer viewer of Docs (by admin (emergency access))", "tomas: administrator (by admin (emergency access))",
    ]);
    page = await (await w.emergency.go("/settings/people")).text();
    expect(page).toMatch(/<h2>Changes<\/h2><ul class="log"><li><time>\d+ [A-Z][a-z]{2} \d\d:\d\d<\/time><span>tomas: administrator<\/span><span class="sub">by admin \(emergency access\)<\/span><\/li>/);
    page = await (await w.emergency.go(`/settings/people/${amara.id}`)).text();
    expect(page).toContain("<span>no longer viewer of Docs</span>");
    expect(page).not.toContain("tomas");
  });

  it("that removes someone ends their sessions and takes everything they were given", async () => {
    const w = await world({ accounts: ["amara", "sam"] });
    await w.emergency.signIn("admin", SECRET);
    const a = w.browser(), second = w.browser(); await a.signIn("amara"); await second.signIn("amara"); await w.browser().signIn("sam");
    await w.give("amara", false, { 1: "manager", 2: "viewer" });
    const csrf = await w.csrfOf("admin (emergency access)"), amara = await w.person("amara");
    expect((await a.go("/sites/1")).status).toBe(200);
    const removed = await w.emergency.go(`/settings/people/${amara.id}/remove`, { form: { csrf } });
    expect([removed.status, removed.headers.get("location")]).toEqual([303, "/settings/people"]);
    for (const b of [a, second]) expect([(await b.go("/sites/1")).status, (await b.go("/sites/1")).headers.get("location")]).toEqual([303, "/signin"]);
    expect(await w.db.all("select * from access")).toEqual([]);
    expect((await w.people.list()).map((p) => p.name)).toEqual(["sam"]);
    expect((await w.log()).at(-1)).toBe("amara: removed (by admin (emergency access))");
    // They can sign in again, as someone new who has been given nothing.
    await a.signIn("amara");
    expect([(await a.go("/sites/1")).status, (await a.go("/")).status]).toEqual([404, 200]);
    expect((await w.person("amara")).access.size).toBe(0);

    // Removing an account removes the person with it, so that a later account given the same number inherits nothing.
    await w.give("amara", false, { 1: "manager" });
    const account = (await w.accounts.accounts()).find((x) => x.username === "amara")!;
    expect((await w.emergency.go(`/settings/accounts/${account.id}/remove`, { form: { csrf } })).status).toBe(303);
    expect([await w.db.all("select * from access"), (await w.people.list()).map((p) => p.name)]).toEqual([[], ["sam"]]);
    expect((await a.go("/")).status).toBe(303);
    expect((await w.log()).at(-1)).toBe("amara: removed (by admin (emergency access))");
    await w.accounts.setAccount("later", PASSWORD);
    const later = w.browser(); await later.signIn("later");
    expect([(await later.go("/sites/1")).status, (await w.person("later")).access.size]).toEqual([404, 0]);
  });
});

describe("administrators", () => {
  it("are nobody until someone is made one, unless the first to sign in is to be", async () => {
    // Off: signing in makes nobody an administrator.
    const off = await world({ accounts: ["amara", "tomas"] });
    const a = off.browser(); await a.signIn("amara"); await off.browser().signIn("tomas");
    expect((await off.people.list()).map((p) => [p.name, p.admin])).toEqual([["amara", false], ["tomas", false]]);
    expect([(await a.go("/settings")).status, (await a.go("/sites/1")).status]).toEqual([404, 404]);
    expect(await off.log()).toEqual([]);

    // On: the first, and only the first.
    const on = await world({ firstAdmin: true, accounts: ["amara", "tomas"] });
    const first = on.browser(), next = on.browser();
    await first.signIn("amara"); await next.signIn("tomas"); await first.signIn("amara");
    expect((await on.people.list()).map((p) => [p.name, p.admin])).toEqual([["amara", true], ["tomas", false]]);
    expect([(await first.go("/settings/people")).status, (await next.go("/settings/people")).status, (await next.go("/")).status]).toEqual([200, 404, 200]);
    expect(await on.log()).toEqual([`amara: ${FIRST}`]);
    expect(await (await first.go("/settings/people")).text()).toMatch(/<span>amara: administrator \(first to sign in\)<\/span><\/li>/);
    // Someone made an administrator by another is not written down as the first.
    await on.give("tomas", true);
    await next.signIn("tomas"); await next.go("/");
    expect(await on.log()).toEqual([`amara: ${FIRST}`, "tomas: administrator (by admin (emergency access))"]);
  });

  it("number one at most when two arrive together, and one who was signed in already can be it", async () => {
    // Sessions from before people were recorded: nobody has a row.
    const w = await world({ firstAdmin: true, accounts: ["amara", "tomas", "jo"] });
    const browsers = [w.browser(), w.browser(), w.browser()];
    for (const [i, name] of ["amara", "tomas", "jo"].entries()) await browsers[i]!.signIn(name);
    await w.db.run("delete from access_log"); await w.db.run("delete from people");
    const answers = await Promise.all([...browsers, ...browsers].map((b) => b.go("/")));
    expect(answers.map((r) => r.status)).toEqual(Array(6).fill(200));
    const all = await w.people.list();
    expect(all).toHaveLength(3);
    expect(all.filter((p) => p.admin)).toHaveLength(1);
    expect(await w.log()).toEqual([`${all.find((p) => p.admin)!.name}: ${FIRST}`]);
    // Nobody was signed out by the upgrade, and the other two see what they were given: nothing.
    const statuses = await Promise.all(browsers.map(async (b) => (await b.go("/settings")).status));
    expect(statuses.sort()).toEqual([200, 404, 404]);

    // With the setting off, the same sessions are recorded as people and nothing more.
    const off = await world({ accounts: ["amara"] });
    const b = off.browser(); await b.signIn("amara");
    const before = (await off.person("amara")).firstSeen;
    await off.db.run("delete from people");
    expect((await b.go("/")).status).toBe(200);
    expect((await off.people.list()).map((p) => [p.name, p.admin, p.firstSeen >= before])).toEqual([["amara", false, true]]);

    // And once there is an administrator, the setting does nothing, even after they are demoted in favour of another.
    await w.accounts.setAccount("late", PASSWORD);
    const late = w.browser(); await late.signIn("late"); await late.go("/");
    expect((await w.people.list()).filter((p) => p.admin)).toHaveLength(1);
  });

  it("always include whoever holds the emergency secret, who is not a person", async () => {
    const w = await world({ firstAdmin: true, accounts: ["amara"] });
    await w.emergency.signIn("admin", SECRET);
    for (const at of ["/", "/settings", "/settings/people", "/settings/signin", "/sites/1", "/sites/1/setup", "/sites/2/realtime"]) expect((await w.emergency.go(at)).status, at).toBe(200);
    // Not recorded, not the "first to sign in", and not on any list that gives or takes away.
    expect(await w.people.list()).toEqual([]);
    expect(await w.log()).toEqual([]);
    const a = w.browser(); await a.signIn("amara");
    expect((await w.people.list()).map((p) => [p.name, p.admin])).toEqual([["amara", true]]);
    const pages = await (await w.emergency.go("/settings/people")).text() + await (await w.emergency.go("/sites/1/setup")).text();
    expect(pages).not.toMatch(/<td class="nm">(<a [^>]*>)?admin \(emergency access\)/);
    // Take the secret away and its sessions are over.
    w.host.config.adminSecret = undefined;
    expect((await w.emergency.go("/settings")).status).toBe(303);
  });

  it("cannot lose their last: the only one is neither demoted nor removed", async () => {
    const w = await world({ accounts: ["sam", "amara"] });
    const s = w.browser(), a = w.browser(); await s.signIn("sam"); await a.signIn("amara");
    await w.give("sam", true);
    const sam = await w.person("sam"), amara = await w.person("amara"), csrf = await w.csrfOf("sam");
    const post = (at: string, form: Record<string, string> = {}) => s.go(at, { form: { csrf, ...form } });

    let r = await post(`/settings/people/${sam.id}`, { admin: "no" });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('<p class="error" role="alert">Not saved: sam is the only administrator. Make someone else an administrator first.</p>');
    r = await post(`/settings/people/${sam.id}/remove`);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("Not removed: sam is the only administrator.");
    const account = (await w.accounts.accounts()).find((x) => x.username === "sam")!;
    r = await post(`/settings/accounts/${account.id}/remove`);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("Not removed: That account is the only administrator.");
    expect([(await w.person("sam")).admin, (await s.go("/settings")).status, (await w.accounts.accounts()).length]).toEqual([true, 200, 2]);
    // The statements themselves refuse, should two administrators be demoted or removed at the same moment.
    await w.give("amara", true);
    const BY = { sub: "x", name: "x" };
    const both = await Promise.all([w.people.save(BY, sam, false, new Map(), new Map()), w.people.save(BY, { ...amara, admin: true }, false, new Map(), new Map())]);
    await Promise.all([w.people.remove(BY, { ...sam, admin: false }), w.people.remove(BY, { ...amara, admin: false })]);
    expect(both).toEqual([null, null]);
    const left = await w.people.list();
    expect(left.filter((p) => p.admin)).toHaveLength(1);
    expect((await w.log()).filter((l) => l.includes("no longer administrator") || l.includes("removed"))).toHaveLength(2);

    // With another administrator, one may step down, and it is written down.
    const v = await world({ accounts: ["sam", "amara"] });
    const vs = v.browser(); await vs.signIn("sam"); await v.browser().signIn("amara");
    await v.give("sam", true); await v.give("amara", true);
    expect((await vs.go(`/settings/people/${(await v.person("sam")).id}`, { form: { csrf: await v.csrfOf("sam"), admin: "no" } })).headers.get("location")).toBe("/");
    expect((await v.log()).at(-1)).toBe("sam: no longer administrator (by sam)");
    expect((await vs.go("/settings")).status).toBe(404);
  });
});

describe("what a request costs", () => {
  it("asks the database who is asking once, and writes when someone was last seen once an hour", async () => {
    const w = await world({ accounts: ["tomas"] });
    const seen: string[] = [];
    const counted = (db: Db): Db => ({
      all: (sql: string, params?: Param[]) => { seen.push(sql); return db.all(sql, params); }, first: (sql: string, params?: Param[]) => { seen.push(sql); return db.first(sql, params); },
      run: (sql: string, params?: Param[]) => { seen.push(sql); return db.run(sql, params); }, batch: (list) => { for (const s of list) seen.push(s.sql); return db.batch(list); },
    });
    const app = createApp({ ...w.host, db: counted(w.db) }), b = browser(app);
    await b.signIn("tomas");
    await w.give("tomas", false, { 1: "viewer" });
    const about = (sql: string) => /\b(sessions|people|access|access_log)\b/.test(sql);
    for (const at of ["/sites/1/realtime/data", "/sites/1/panel?dim=path", "/", "/sites/2"]) {
      seen.length = 0;
      await b.go(at);
      // The session, the person and what they were given: one statement, and nothing written.
      expect(seen.filter(about), at).toHaveLength(1);
      expect(seen.filter(about)[0]).toMatch(/^select s\.id.* from sessions s left join people p/s);
      // And one for the sites, where there was one before.
      expect(seen.filter((sql) => /\bfrom sites\b/.test(sql)), at).toHaveLength(1);
    }
    // A refusal costs those two and no more: nothing about the site is read.
    seen.length = 0; await b.go("/sites/2");
    expect(seen).toHaveLength(2);
    // A minute on, the session is noted; an hour on, the person too, in the same step.
    w.state.now += 61; seen.length = 0; await b.go("/");
    expect(seen.filter((sql) => /^update/.test(sql))).toEqual(["update sessions set seen = ? where id = ?"]);
    const before = (await w.person("tomas")).lastSeen;
    w.state.now += 3300; seen.length = 0; await b.go("/");
    expect(seen.filter((sql) => /^update/.test(sql))).toEqual(["update sessions set seen = ? where id = ?"]);
    w.state.now += 300; seen.length = 0; await b.go("/");
    expect(seen.filter((sql) => /^update/.test(sql))).toEqual(["update sessions set seen = ? where id = ?", "update people set last_seen = ? where id = ?"]);
    expect((await w.person("tomas")).lastSeen).toBeGreaterThan(before);
    // The live view's own requests note nothing.
    w.state.now += 3700; seen.length = 0;
    expect((await b.go("/sites/1/realtime/data")).status).toBe(303);
  });
});
