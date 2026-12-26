// Signing in, and the settings pages: sites, ingest keys, accounts, and who is signed in. In this edition
// these replace the command line, which a hosted installation does not have.
import { Hono, type Context } from "hono";
import { html } from "hono/html";
import type { Access, User } from "../core/access.ts";
import { MIN_PASSWORD } from "../core/access.ts";
import type { Sites } from "../core/sites.ts";
import type { Config, Db, Site } from "../core/types.ts";
import { clearSummaries } from "./summary.ts";
import { local } from "../core/time.ts";
import { page, type Markup } from "./views.ts";

const WHY: Record<string, string> = {
  busy: "Too many sign-in attempts. Wait a minute and try again.",
  down: "The sign-in service could not be reached. Try again shortly.",
  refused: "The sign-in service did not let you in. If you should have access, ask whoever runs it.",
  again: "That sign-in did not complete. Please try again.",
  out: "You have signed out.",
};

export function signInPage(config: Config, methods: { service?: string; password: boolean }, opts: { error?: string; username?: string; why?: string } = {}): Markup {
  const note = opts.error ?? (opts.why ? WHY[opts.why] : undefined);
  return page({
    title: "Sign in", config,
    body: html`<div class="login card">
  <h1>Sign in</h1>
  ${note ? html`<p class="${opts.error || opts.why !== "out" ? "error" : "muted"}" role="alert">${note}</p>` : ""}
  ${methods.service ? html`<p><a class="pill" href="/api/signin/start" rel="nofollow">Sign in with ${methods.service}</a></p>` : ""}
  ${methods.password ? html`<form method="post" action="/signin" style="display:grid;gap:8px">
    ${methods.service ? html`<p class="muted">Or with a username and password kept here:</p>` : ""}
    <label for="username">Username</label>
    <input id="username" name="username" autocomplete="username" value="${opts.username ?? ""}" required ${methods.service ? "" : "autofocus"}>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
  </form>` : ""}
  ${!methods.service && !methods.password ? html`<p class="muted">Nobody can sign in yet. Whoever runs this installation needs to set up a sign-in service or the emergency secret: see the installation notes.</p>` : ""}
</div>`,
  });
}

const STYLE = html`<style>
.settings { display: grid; gap: 16px; max-width: 860px; }
.settings form.stack { display: grid; gap: 6px; max-width: 520px; }
.settings form.stack label { color: var(--ink-2); font-size: 13px; margin-top: 6px; }
.settings form.inline { display: inline; }
.settings .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; }
.settings .checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 4px 12px; }
.settings .checks label { color: var(--ink); font-size: 14px; margin: 0; }
.settings select, .settings textarea { font: inherit; padding: 6px 8px; border: 1px solid var(--line, #ccc); border-radius: 6px; background: transparent; color: inherit; }
.settings .key { font-size: 15px; word-break: break-all; user-select: all; }
.settings .ok { color: var(--good, #1a7f37); font-weight: 600; margin: 0; }
</style>`;

const when = (ts: number, tz = "UTC") => { const l = local(ts, tz), p = (n: number) => String(n).padStart(2, "0"); return `${l.y}-${p(l.m)}-${p(l.d)} ${p(l.hour)}:${p(l.minute)}`; };
const list = (v: unknown) => String(v ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

const SWITCHES: [keyof Site["settings"]["collect"], string][] = [
  ["referrer", "Referrer"], ["user_agent", "Browser, system and device"], ["screen", "Screen size"], ["language", "Language"],
  ["utm", "Campaign (UTM) tags"], ["props", "Event properties"], ["performance", "Page speed"], ["identify", "Ids from identify()"],
];

interface Note { ok?: string; error?: string; key?: string }
const noteOf = (n: Note) => html`${n.error ? html`<p class="error" role="alert">${n.error}</p>` : ""}${n.ok ? html`<p class="ok" role="status">${n.ok}</p>` : ""}`;

export function settingsRoutes(deps: { db: Db; sites: Sites; access: Access; config: Config; now(): number }): Hono<{ Variables: { user: User } }> {
  const { sites, access, config } = deps;
  const app = new Hono<{ Variables: { user: User } }>();
  const csrf = (u: User) => html`<input type="hidden" name="csrf" value="${u.csrf}">`;

  async function overview(c: Context<{ Variables: { user: User } }>, note: Note = {}, status: 200 | 400 = 200) {
    const user = c.get("user");
    const [all, accounts, people] = await Promise.all([sites.list(), access.accounts(), access.people()]);
    return c.html(page({
      title: "Settings", user, config,
      body: html`${STYLE}<div class="settings">
<div class="pagehead"><h1>Settings</h1></div>
${noteOf(note)}
<section class="card">
  <div class="card-head"><h2>Sites</h2></div>
  ${all.length === 0 ? html`<p class="empty">No sites yet. Add the first one below.</p>` : html`<div class="scroll"><table class="plain">
    <thead><tr><th>Name</th><th>Website id</th><th>Domains</th><th>Timezone</th><th>Ingest key</th><th></th></tr></thead>
    <tbody>${all.map((s) => html`<tr><th scope="row"><a href="/sites/${s.id}">${s.name}</a></th><td><code>${s.publicId}</code></td><td>${s.domains.join(", ") || "any"}</td><td>${s.timezone}</td><td>${s.ingestKeyHash ? "issued" : "none"}</td><td><a href="/settings/sites/${s.id}">Change</a></td></tr>`)}</tbody>
  </table></div>`}
  <form class="stack" method="post" action="/settings/sites">
    ${csrf(user)}
    <h3>Add a site</h3>
    <label for="new-name">Name</label><input id="new-name" name="name" required maxlength="100">
    <label for="new-domains">Domains it may be used on (separated by spaces; leave empty for any)</label><input id="new-domains" name="domains" placeholder="example.com">
    <label for="new-tz">Timezone its days are counted in</label><input id="new-tz" name="timezone" value="UTC" required>
    <div><button type="submit">Add site</button></div>
  </form>
</section>
<section class="card">
  <div class="card-head"><h2>Signing in</h2></div>
  <div class="prose">
    <p>${config.oidc ? html`People sign in with <strong>${config.oidc.name}</strong>, which decides who may enter.` : "No sign-in service is set up."}
    ${config.adminSecret ? html` <strong>Emergency access is switched on</strong>: anyone holding the emergency secret can sign in as “admin”. Remove the secret from the host's settings when it is no longer needed.` : ""}</p>
  </div>
  ${config.noAccounts ? "" : html`<h3>Accounts kept here</h3>
  ${accounts.length === 0 ? html`<p class="empty">None.</p>` : html`<table class="plain"><tbody>${accounts.map((a) => html`<tr><th scope="row">${a.username}</th><td class="muted">added ${when(a.created_at)} UTC</td>
    <td><form class="inline" method="post" action="/settings/accounts/${a.id}/remove">${csrf(user)}<button class="plain" type="submit">Remove</button></form></td></tr>`)}</tbody></table>`}
  <form class="stack" method="post" action="/settings/accounts" autocomplete="off">
    ${csrf(user)}
    <p class="muted">Add an account, or give an existing one a new password (which signs it out everywhere).</p>
    <label for="acc-name">Username</label><input id="acc-name" name="username" required maxlength="40" autocomplete="off">
    <label for="acc-pass">Password (at least ${MIN_PASSWORD} characters)</label><input id="acc-pass" name="password" type="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password">
    <div><button type="submit">Save account</button></div>
  </form>`}
  <h3>Signed in now</h3>
  <table class="plain"><tbody>${people.map((p) => html`<tr><th scope="row">${p.who}</th><td class="muted">${p.method === "service" ? "sign-in service" : p.method}, ${p.devices} ${p.devices === 1 ? "session" : "sessions"}, last active ${when(p.seen)} UTC</td>
    <td><form class="inline" method="post" action="/settings/people/end">${csrf(user)}<input type="hidden" name="sub" value="${p.sub}"><button class="plain" type="submit">Sign out</button></form></td></tr>`)}</tbody></table>
</section>
</div>`,
    }), status);
  }

  async function sitePage(c: Context<{ Variables: { user: User } }>, site: Site, note: Note = {}, status: 200 | 400 = 200) {
    const user = c.get("user"), s = site.settings, sel = (a: string, b: string) => (a === b ? "selected" : "");
    return c.html(page({
      title: `${site.name} settings`, user, config,
      body: html`${STYLE}<div class="settings">
<div class="pagehead"><h1>${site.name}</h1></div>
<p><a href="/settings">← All settings</a> · <a href="/sites/${site.id}">Dashboard</a> · <a href="/sites/${site.id}/setup">Tracking code</a></p>
${noteOf(note)}
${note.key ? html`<section class="card"><h2>New ingest key</h2><p>Copy it now. Only a fingerprint is kept, so it cannot be shown again.</p><p><code class="key">${note.key}</code></p></section>` : ""}
<section class="card">
  <form class="stack" method="post" action="/settings/sites/${site.id}">
    ${csrf(user)}
    <label for="name">Name</label><input id="name" name="name" value="${site.name}" required maxlength="100">
    <label>Website id</label><code>${site.publicId}</code>
    <label for="domains">Domains it may be used on (leave empty for any; *.example.com covers subdomains)</label><input id="domains" name="domains" value="${site.domains.join(" ")}">
    <label for="timezone">Timezone its days are counted in</label><input id="timezone" name="timezone" value="${site.timezone}" required>
    <label for="salt">How long a visitor stays recognisable (day, week, month, or a number of days such as 3d)</label><input id="salt" name="salt_interval" value="${site.saltInterval}" required>
    <label for="location">Location kept with each event</label>
    <select id="location" name="location">${["none", "country", "region", "city"].map((v) => html`<option value="${v}" ${sel(v, s.collect.location)}>${v}</option>`)}</select>
    <label for="ip_mode">What identifies a visitor for the day</label>
    <select id="ip_mode" name="ip_mode"><option value="full" ${sel("full", s.ip_mode)}>address and browser</option><option value="masked" ${sel("masked", s.ip_mode)}>shortened address only</option></select>
    <label>Collected</label>
    <div class="checks">${SWITCHES.map(([k, label]) => html`<label><input type="checkbox" name="collect_${k}" ${s.collect[k] ? "checked" : ""}> ${label}</label>`)}</div>
    <label for="ignore">Addresses and ranges to ignore</label><input id="ignore" name="ignore_ips" value="${s.ignore_ips.join(" ")}" placeholder="192.0.2.10 2001:db8::/32">
    <label for="trusted">Addresses of your own servers, trusted to send events for visitors without a key</label><input id="trusted" name="trusted_sources" value="${s.trusted_sources.join(" ")}">
    <label for="keep">Query-string keys kept as part of a page's path</label><input id="keep" name="keep_query" value="${s.keep_query.join(" ")}">
    <div><button type="submit">Save</button></div>
  </form>
  <p class="muted">A change can take half a minute to apply everywhere. A new salt interval starts when the current one ends.</p>
</section>
<section class="card">
  <h2>Ingest key</h2>
  <div class="prose"><p>A server holding this key may send events on behalf of visitors, and many at once. ${site.ingestKeyHash ? "A key has been issued." : "No key has been issued."} Issuing a new one cancels the old one.</p></div>
  <div class="row">
    <form method="post" action="/settings/sites/${site.id}/key">${csrf(user)}<button type="submit">Issue a new key</button></form>
    ${site.ingestKeyHash ? html`<form method="post" action="/settings/sites/${site.id}/key/remove">${csrf(user)}<button class="plain" type="submit">Cancel the key</button></form>` : ""}
  </div>
</section>
</div>`,
    }), status);
  }

  /** The posted form, once it is known to come from one of our own pages. */
  async function form(c: Context<{ Variables: { user: User } }>): Promise<Record<string, string> | null> {
    const body = await c.req.parseBody().catch(() => ({}));
    const f: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") f[k] = v;
    return access.ownForm(c, c.get("user"), f.csrf) ? f : null;
  }
  const refused = (c: Context) => c.text("cross-site request refused", 403);
  const siteOf = async (c: Context) => { const id = Number(c.req.param("id")); return Number.isInteger(id) && id > 0 ? sites.byId(id) : null; };

  app.get("/settings", (c) => overview(c));

  app.post("/settings/sites", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    try {
      const site = await sites.create({ name: (f.name ?? "").slice(0, 100), domains: list(f.domains), timezone: (f.timezone ?? "").trim() });
      return c.redirect(`/settings/sites/${site.id}`, 303);
    } catch (e) { return overview(c, { error: `Not added: ${(e as Error).message}.` }, 400); }
  });

  app.get("/settings/sites/:id", async (c) => { const s = await siteOf(c); return s ? sitePage(c, s) : c.notFound(); });

  app.post("/settings/sites/:id", async (c) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return c.notFound();
    const next: Site = {
      ...site, name: (f.name ?? "").slice(0, 100), domains: list(f.domains), timezone: (f.timezone ?? "").trim(), saltInterval: (f.salt_interval ?? "").trim(),
      settings: {
        collect: { ...site.settings.collect, location: f.location as never, ...Object.fromEntries(SWITCHES.map(([k]) => [k, f[`collect_${k}`] === "on"])) },
        ip_mode: f.ip_mode as never, ignore_ips: list(f.ignore_ips), trusted_sources: list(f.trusted_sources), keep_query: list(f.keep_query),
      },
    };
    try { await sites.update(next); } catch (e) { return sitePage(c, site, { error: `Not saved: ${(e as Error).message}.` }, 400); }
    // Days already counted up were counted under the old day boundaries or salt interval.
    if (next.timezone !== site.timezone || next.saltInterval !== site.saltInterval) await clearSummaries(deps.db, site.id);
    return sitePage(c, (await sites.byId(site.id))!, { ok: "Saved." });
  });

  app.post("/settings/sites/:id/key", async (c) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return c.notFound();
    const key = await sites.newIngestKey(site.id);
    c.header("Cache-Control", "no-store");
    return sitePage(c, (await sites.byId(site.id))!, { key });
  });
  app.post("/settings/sites/:id/key/remove", async (c) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return c.notFound();
    await sites.removeIngestKey(site.id);
    return sitePage(c, (await sites.byId(site.id))!, { ok: "The key no longer works." });
  });

  app.post("/settings/accounts", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    if (config.adminSecret && (f.username ?? "").trim().toLowerCase() === "admin") return overview(c, { error: "The name “admin” is taken by emergency access while that is switched on." }, 400);
    const problem = await access.setAccount(f.username ?? "", f.password ?? "");
    return problem ? overview(c, { error: problem }, 400) : overview(c, { ok: "Account saved." });
  });
  app.post("/settings/accounts/:id/remove", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    await access.removeAccount(Number(c.req.param("id")));
    return c.redirect("/settings", 303);
  });
  app.post("/settings/people/end", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    await access.end(f.sub ?? "");
    return c.redirect("/settings", 303);
  });

  return app;
}
