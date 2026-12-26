// Signing in, a site's "Setup and settings" page, and the installation's settings: sites, people and
// what each may see, accounts, and who is signed in. Who may open which of these is decided in gate.ts,
// before anything here runs. In this edition these replace the command line, which a hosted installation does not have.
import { Hono, type Context } from "hono";
import { html, raw } from "hono/html";
import type { Access } from "../core/access.ts";
import { isLevel, LEVELS, levelOf, type Change, type Level, type People, type Person } from "../core/people.ts";
import type { Env } from "./gate.ts";
import { MIN_PASSWORD } from "../core/access.ts";
import type { Sites } from "../core/sites.ts";
import type { Config, Db, Site } from "../core/types.ts";
import { local, validTimezone } from "../core/time.ts";
import { clearSummaries } from "./summary.ts";
import { lastEvent } from "./query.ts";
import { clock, longDate, shortDate, zoneOf } from "./period.ts";
import { problem, publicUrlOf } from "./routes.ts";
import { copyButton, page, siteHead, snippet, type Markup } from "./views.ts";

const WHY: Record<string, string> = {
  busy: "Too many sign-in attempts. Wait a minute and try again.",
  down: "The sign-in service could not be reached. Try again shortly.",
  refused: "The sign-in service did not let you in. If you should have access, ask whoever runs it.",
  again: "That sign-in did not complete. Please try again.",
  out: "You have signed out.",
};

export function signInPage(config: Config, methods: { service?: string; password: boolean }, opts: { error?: string; username?: string; why?: string } = {}): Markup {
  const why = opts.why ? WHY[opts.why] : undefined;
  return page({
    title: "Sign in", config, bleed: true,
    body: html`<div class="signin">
  <div class="block">
    <div class="w">goodwill</div>
    <div class="stripes" aria-hidden="true"><i></i><i></i><i></i></div>
  </div>
  <div class="form">
    <h1>Sign in</h1>
    ${why && !opts.error ? html`<p class="error${opts.why === "out" ? " plain" : ""}" role="${opts.why === "out" ? "status" : "alert"}">${why}</p>` : ""}
    ${methods.service ? html`<a class="btn wide" href="/api/signin/start" rel="nofollow">Sign in with ${methods.service}</a>` : ""}
    ${methods.password ? html`<form method="post" action="/signin">
      ${methods.service ? html`<p class="or">Or with a username and password kept here</p>` : ""}
      ${opts.error ? html`<p class="error" role="alert">${opts.error}</p>` : ""}
      <label class="field"><span>Username</span><input id="username" type="text" name="username" autocomplete="username" value="${opts.username ?? ""}" required${methods.service ? "" : raw(" autofocus")}></label>
      <label class="field"><span>Password</span><input id="password" type="password" name="password" autocomplete="current-password" required></label>
      <button class="btn${methods.service ? " ghost" : ""}" type="submit">Sign in</button>
    </form>` : ""}
    ${!methods.service && !methods.password ? html`<p>Nobody can sign in yet. Whoever runs this installation needs to set up a sign-in service or the emergency secret: see the installation notes.</p>` : ""}
  </div>
</div>`,
  });
}

/** "26 Dec 2026 10:29" */
const when = (ts: number, tz = "UTC") => `${longDate(local(ts, tz))} ${clock(ts, tz)}`;
const list = (v: unknown) => String(v ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

const SWITCHES: [keyof Site["settings"]["collect"], string][] = [
  ["referrer", "Referrer"], ["user_agent", "Browser, system and device"], ["screen", "Screen size"], ["language", "Language"],
  ["utm", "Campaign (UTM) tags"], ["props", "Event properties"], ["performance", "Page speed"], ["identify", "Ids from identify()"],
];
const LOCATIONS: [string, string][] = [["none", "None"], ["country", "Country"], ["region", "Region"], ["city", "City"]];
const IDENTITIES: [string, string][] = [["full", "Address and browser"], ["masked", "Address only"]];
const SPANS: [string, string][] = [["day", "A day"], ["week", "A week"], ["month", "A month"], ["days", "A number of days"]];

/**
 * Every timezone this runtime knows, for choosing from, with UTC first. The one a site already has stays
 * on the list even when the runtime does not offer it, so that saving the page does not change it.
 */
export function timezones(stored = ""): string[] {
  let known: string[] = [];
  try { known = (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf("timeZone"); } catch { /* an older runtime: UTC and the stored one */ }
  const out = ["UTC", ...known.filter((z) => z !== "UTC")];
  if (stored && !out.includes(stored)) out.push(stored);
  return out;
}
const zoneSelect = (id: string, chosen: string) => html`<select id="${id}" name="timezone" required>${timezones(chosen).map((z) => (z === chosen ? html`<option selected>${z}</option>` : html`<option>${z}</option>`))}</select>`;

/** How long ago, in words, for something that happened at ts. */
function ago(ts: number, now: number, tz: string): string {
  const s = Math.max(0, now - ts);
  if (s < 60) return "a few seconds ago";
  if (s < 3600) { const m = Math.floor(s / 60); return `${m} ${m === 1 ? "minute" : "minutes"} ago`; }
  if (s < 86400) { const h = Math.floor(s / 3600); return `${h} ${h === 1 ? "hour" : "hours"} ago`; }
  return `on ${longDate(local(ts, tz))}`;
}

/**
 * Something that cannot be undone. The button that does it is inside a <details>, so it takes two
 * deliberate steps with or without script; choosing the first button again backs out.
 */
const ask = (button: string, kind: string, question: string, yes: string) => html`<details class="ask"><summary class="btn ${kind}"><span class="q">${button}</span><span class="x">Cancel</span></summary><b>${question}</b><button class="btn danger solid small" type="submit">${yes}</button></details>`;

interface Note { ok?: string; error?: string; key?: string; saved?: boolean; people?: boolean }
type Ctx = Context<Env>;
type User = Env["Variables"]["user"];

export function settingsRoutes(deps: { db: Db; sites: Sites; access: Access; people: People; config: Config; now(): number }): Hono<Env> {
  const { db, sites, access, people, config } = deps;
  const app = new Hono<Env>();
  const csrf = (u: User) => html`<input type="hidden" name="csrf" value="${u.csrf}">`;

  // ---- The installation's settings: three pages under one heading, each with its own address ----

  type SettingsTab = "sites" | "people" | "signin";
  const TABS: [SettingsTab, string, string][] = [["sites", "/settings", "Sites"], ["people", "/settings/people", "People"], ["signin", "/settings/signin", "Signing in"]];
  const settingsPage = (c: Ctx, tab: SettingsTab, note: Note, status: 200 | 400, body: Markup) => c.html(page({
    title: `Settings · ${TABS.find((t) => t[0] === tab)![2]}`, user: c.get("user"), config,
    body: html`<h1 class="huge">Settings</h1>
<nav class="pivot sub" aria-label="Settings">${TABS.map(([t, at, label]) => html`<a href="${at}"${t === tab ? raw(' aria-current="page"') : ""}>${label}</a>`)}</nav>
<div class="rule"></div>
<div class="settab">
${note.error ? html`<p class="error" role="alert">${note.error}</p>` : ""}${note.ok ? html`<p class="saved" role="status"><i></i>${note.ok}</p>` : ""}
${body}
</div>`,
  }), status);

  async function overview(c: Ctx, note: Note = {}, status: 200 | 400 = 200) {
    const user = c.get("user"), all = await sites.list();
    return settingsPage(c, "sites", note, status, html`<section class="sec" id="sites">
  ${all.length === 0 ? html`<p class="empty">No sites yet. Add the first one below.</p>` : html`<div class="tablescroll"><table class="sitestable">
    <thead><tr><th scope="col">Name</th><th scope="col">Website id</th><th scope="col">Domains</th><th scope="col">Timezone</th><th scope="col">Ingest key</th><th scope="col"><span class="sr">Actions</span></th></tr></thead>
    <tbody>${all.map((s) => html`<tr><td class="nm"><a href="/sites/${s.id}">${s.name}</a></td>
      <td class="id"><span class="mono" id="id-${s.id}">${s.publicId}</span> ${copyButton(`id-${s.id}`, "Copy", `website id of ${s.name}`)}</td>
      <td class="dom" data-l="Domains">${s.domains.join(", ") || "any"}</td><td class="tz" data-l="Timezone">${s.timezone}</td><td data-l="Ingest key">${s.ingestKeyHash ? "issued" : "none"}</td>
      <td class="r"><a href="/sites/${s.id}/setup">Setup and settings<span class="sr"> of ${s.name}</span></a></td></tr>`)}</tbody>
  </table></div>`}
</section>
<section class="sec last narrow" id="add">
  <h2>Add a site</h2>
  <form method="post" action="/settings/sites">
    ${csrf(user)}
    <label class="field"><span>Name</span><input type="text" name="name" required maxlength="100"></label>
    <label class="field"><span>Domains it may be used on <small>separated by spaces; leave empty for any</small></span><input type="text" name="domains" placeholder="example.com"></label>
    <label class="field"><span>Timezone <small>its days are counted in this</small></span>${zoneSelect("new-tz", "UTC")}</label>
    <button class="btn" type="submit">Add site</button>
  </form>
</section>`);
  }

  async function signInTab(c: Ctx, note: Note = {}, status: 200 | 400 = 200) {
    const user = c.get("user"), accounts = config.noAccounts ? [] : await access.accounts(), sessions = await access.people();
    return settingsPage(c, "signin", note, status, html`<section class="sec last narrow" id="signing-in">
    <p>${config.oidc ? html`People sign in with ${config.oidc.name}, which decides who may enter.` : "No sign-in service is set up."}
    ${config.adminSecret ? html` <b>Emergency access is switched on</b>: anyone holding the emergency secret can sign in as “admin”, an administrator. Remove the secret from the host's settings when it is no longer needed.` : ""}</p>
    ${config.noAccounts ? "" : html`<h3>Accounts kept here</h3>
    <ul class="people">
      ${accounts.length === 0 ? html`<li><span class="sub">None.</span></li>` : accounts.map((a) => html`<li><span><b>${a.username}</b> <span class="sub">added ${when(a.created_at)} UTC</span></span>
        <form method="post" action="/settings/accounts/${a.id}/remove">${csrf(user)}${ask("Remove", "danger small", `Remove the account ${a.username}? It is signed out everywhere and loses its access.`, "Remove account")}</form></li>`)}
    </ul>
    <form class="account" method="post" action="/settings/accounts" autocomplete="off">
      ${csrf(user)}
      <p class="help">Add an account, or give an existing one a new password (which signs it out everywhere). A new account sees no sites until it has signed in once and been given some.</p>
      <div class="g2">
        <label class="field"><span>Username</span><input type="text" name="username" required maxlength="40" autocomplete="off"></label>
        <label class="field"><span>Password <small>at least ${MIN_PASSWORD} characters</small></span><input type="password" name="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password"></label>
      </div>
      <button class="btn ghost" type="submit">Save account</button>
    </form>`}
    <h3${config.noAccounts ? "" : raw(' class="gap"')}>Signed in now</h3>
    <ul class="people">
      ${sessions.map((p) => html`<li><span><b>${p.who}</b> <span class="sub">${p.method === "service" ? "sign-in service" : p.method}, ${p.devices} ${p.devices === 1 ? "session" : "sessions"}, last active ${when(p.seen)} UTC</span></span>
        <form method="post" action="/settings/people/end">${csrf(user)}<input type="hidden" name="sub" value="${p.sub}">${ask("Sign out", "danger small", `End all of ${p.who}'s sessions? They will have to sign in again.`, "End sessions")}</form></li>`)}
    </ul>
  </section>`);
  }

  /** "today 16:02", "yesterday", "21 Dec", and with its year once that is not this one. In UTC, as the settings pages have no site. */
  function seen(ts: number): string {
    const now = deps.now(), then = local(ts, "UTC"), today = local(now, "UTC"), before = local(now - 86400, "UTC");
    const same = (a: typeof then, b: typeof then) => a.y === b.y && a.m === b.m && a.d === b.d;
    if (same(then, today)) return `today ${clock(ts, "UTC")}`;
    if (same(then, before)) return "yesterday";
    return then.y === today.y ? shortDate(then) : longDate(then);
  }
  /** One change in the log. The person's name is left out on their own page. */
  const changeLine = (ch: Change, named: boolean) => html`<li><time>${shortDate(local(ch.at, "UTC"))} ${clock(ch.at, "UTC")}</time><span>${named ? `${ch.name}: ` : ""}${ch.what}</span>${ch.byName ? html`<span class="sub">by ${ch.byName}</span>` : ""}</li>`;
  const changeList = (list: Change[], named: boolean) => (list.length === 0 ? "" : html`<section class="sec"><h2>Changes</h2><ul class="log">${list.map((ch) => changeLine(ch, named))}</ul></section>`);
  /** The choice of what someone is to a site: real radio buttons, shown as words. name is what a screen reader is told the choice is about. */
  const choice = (field: string, about: string, options: readonly string[], chosen: string) => html`<fieldset class="choice"><legend class="sr">${about}</legend>${options.map((o) => html`<label><input type="radio" name="${field}" value="${o}"${o === chosen ? raw(" checked") : ""}><span>${o}</span></label>`)}</fieldset>`;
  const GIVEN = ["none", ...LEVELS] as const;

  async function peopleTab(c: Ctx, note: Note = {}, status: 200 | 400 = 200) {
    const all = await people.list(), names = new Map((await sites.list()).map((s) => [s.id, s.name]));
    const given = (p: Person) => {
      if (p.admin) return "administrator";
      const mine = [...p.access].filter(([id]) => names.has(id)).sort((a, b) => a[0] - b[0]);
      if (mine.length === 0) return html`<span class="sub">none</span>`;
      return mine.map(([id, level], i) => html`${i > 0 ? " · " : ""}${names.get(id)!}${level === "manager" ? html` <span class="sub">manager</span>` : ""}`);
    };
    return settingsPage(c, "people", note, status, html`<section class="sec">
  ${all.length === 0 ? "" : html`<div class="tablescroll"><table class="access">
    <thead><tr><th scope="col">Name</th><th scope="col">Sites</th><th scope="col" class="r">Last seen</th></tr></thead>
    <tbody>${all.map((p) => html`<tr><td class="nm"><a href="/settings/people/${p.id}">${p.name}</a></td><td>${given(p)}</td><td class="r sub">${seen(p.lastSeen)}</td></tr>`)}</tbody>
  </table></div>`}
  <p class="help">People appear here after they first sign in. Times are in UTC.</p>
</section>
${changeList(await people.changes(50), true)}`);
  }

  async function personPage(c: Ctx, person: Person, note: Note = {}, status: 200 | 400 = 200) {
    const user = c.get("user"), all = await sites.list(), at = `/settings/people/${person.id}`;
    return c.html(page({
      title: `${person.name} · People`, user, config,
      body: html`<p class="crumbs"><a class="crumb" href="/settings/people">People</a></p>
<h1 class="huge name">${person.name}</h1>
<p class="since">First signed in ${longDate(local(person.firstSeen, "UTC"))} · last seen ${seen(person.lastSeen)}</p>
${note.error ? html`<p class="error" role="alert">${note.error}</p>` : ""}${note.ok ? html`<p class="saved" role="status"><i></i>${note.ok}</p>` : ""}
<form method="post" action="${at}">
  ${csrf(user)}
  <div class="block adm${person.admin ? "" : " off"}"><b>Administrator</b>${choice("admin", "Administrator", ["no", "yes"], person.admin ? "yes" : "no")}</div>
  ${person.admin ? "" : html`<section class="sec tight"><h2>Sites</h2>
  ${all.length === 0 ? html`<p class="empty">No sites yet.</p>` : html`<div class="tablescroll"><table class="access">
    <tbody>${all.map((s) => html`<tr><td class="nm">${s.name}${s.domains.length > 0 ? html`<br><small class="sub">${s.domains.join(", ")}</small>` : ""}</td><td class="r">${choice(`s${s.id}`, s.name, GIVEN, person.access.get(s.id) ?? "none")}</td></tr>`)}</tbody>
  </table></div>`}
  </section>`}
  <p class="savep"><button class="btn" type="submit">Save</button></p>
</form>
${changeList(await people.changes(50, person.sub), false)}
<section class="sec last"><form method="post" action="${at}/remove">${csrf(user)}${ask(`Remove ${person.name}`, "danger small", "Remove all access and sign them out? They can sign in again but will see no sites.", "Remove")}</form></section>`,
    }), status);
  }

  // The forms of this page post to an address that ends in the name of the part that answers, so that
  // the browser shows "Saved", the refusal, or the new key without the person having to look for it.
  /** A site's "Setup and settings" page. shown holds what the form shows: the site as stored, or as just submitted and refused. */
  async function sitePage(c: Ctx, site: Site, note: Note = {}, status: 200 | 400 = 200, shown: Site = site) {
    const user = c.get("user"), s = shown.settings, now = deps.now(), tz = zoneOf(site);
    // Who may see this site is for administrators to see and decide.
    const everyone = user.admin === true ? await people.list() : null;
    const others = everyone?.filter((p) => !p.admin && !p.access.has(site.id)) ?? [], here = everyone?.filter((p) => p.admin || p.access.has(site.id)) ?? [];
    const base = `/sites/${site.id}/setup`;
    const at = publicUrlOf(c, config);
    const latest = await lastEvent(db, site.id);
    const span = /^(day|week|month)$/.test(shown.saltInterval) ? shown.saltInterval : "days";
    const radios = (name: string, options: [string, string][], chosen: string) => html`<div class="seg">${options.map(([v, label]) => html`<label><input type="radio" name="${name}" value="${v}"${v === "days" ? raw(' class="days"') : ""}${v === chosen ? raw(" checked") : ""}><span>${label}</span></label>`)}</div>`;
    return c.html(page({
      title: `${site.name} · Setup and settings`, user, config, head: siteHead(site, c.get("site") ? c.get("sites") ?? [] : await sites.list(), "setup", (x) => levelOf(user, x.id)),
      body: html`<div class="settings">
  <nav class="rail" aria-label="Sections">
    <span class="grp">Setup</span>
    ${everyone ? html`<a href="#people" class="cur">People</a>
    <a href="#tracking">Tracking code</a>` : html`<a href="#tracking" class="cur">Tracking code</a>`}
    <a href="#events">Custom events</a>
    <span class="grp">Settings</span>
    <a href="#details">Site details</a>
    <a href="#privacy">Privacy</a>
    <a href="#collected">Collected</a>
    <a href="#rules">Addresses and paths</a>
    <a href="#key">Ingest key</a>
  </nav>
  <div class="cols">
    ${note.error ? html`<p class="error" role="alert" id="saved">${note.error}</p>` : ""}
    ${everyone ? html`<section class="sec" id="people">
      <h2>People</h2>
      ${everyone.length === 0 ? html`<p class="empty">Nobody has signed in yet.</p>` : html`<form method="post" action="${base}/people#people">
        ${csrf(user)}
        ${here.length === 0 ? "" : html`<div class="tablescroll"><table class="access">
          <tbody>${here.map((p) => html`<tr><td class="nm">${p.name}</td><td class="r">${p.admin ? html`<span class="sub">administrator</span>` : choice(`p${p.id}`, p.name, GIVEN, p.access.get(site.id)!)}</td></tr>`)}</tbody>
        </table></div>`}
        <div class="addrow">
          ${others.length === 0 ? "" : html`<label class="field"><span>Add</span><select name="add"><option value="">nobody</option>${others.map((p) => html`<option value="${p.id}">${p.name}</option>`)}</select></label>
          ${choice("add_level", "Added as", LEVELS, "viewer")}`}
          ${others.length === 0 && here.every((p) => p.admin) ? "" : html`<button class="btn" type="submit">Save<span class="sr"> people</span></button>`}${note.people ? html`<span class="saved" role="status"><i></i>Saved at ${clock(now, tz)}</span>` : ""}
        </div>
      </form>`}
    </section>` : ""}
    <form id="site-form" method="post" action="${base}#saved">
      ${csrf(user)}
      <section class="sec" id="tracking">
        <h2>Tracking code</h2>
        <p>Add this to the <span class="mono">&lt;head&gt;</span> of every page of ${site.domains.length > 0 ? site.domains.join(", ") : "the site"}.</p>
        <pre class="code mono" id="snippet">${snippet(site, at.url)}</pre>
        <p class="copyline">${copyButton("snippet")}</p>
        ${at.assumed ? html`<p class="help"><span class="mono">${at.url}</span> is the address you are using now. If visitors' browsers reach this installation at another address, use that one instead.</p>` : ""}
        <p class="status${latest ? " on" : ""}" role="status"><i></i><span>${latest
          ? `Events are arriving. The latest came ${ago(latest.ts, now, tz)}${latest.host ? `, from ${latest.host}` : ""}.`
          : "No events have arrived yet."} Checked at ${clock(now, tz)}.</span></p>
        <p class="copyline"><a class="btn ghost small" href="${base}">Check again</a></p>
      </section>

      <section class="sec" id="events">
        <h2>Custom events</h2>
        <p>The tracker is Umami-compatible, so an event is sent by calling <span class="mono">umami.track</span> with a name and, if you wish, properties.</p>
        <pre class="code mono" id="event-snippet">umami.track("signup", { plan: "free" })</pre>
        <p class="copyline">${copyButton("event-snippet")}</p>
      </section>

      <section class="sec" id="details">
        <h2>Site details</h2>
        <div class="g2">
          <label class="field"><span>Name</span><input type="text" name="name" value="${shown.name}" required maxlength="100"></label>
          <label class="field"><span>Timezone <small>its days are counted in this</small></span>${zoneSelect("timezone", validTimezone(shown.timezone) ? shown.timezone : site.timezone)}</label>
        </div>
        <label class="field"><span>Domains it may be used on <small>separated by spaces; leave empty for any; *.example.com covers subdomains</small></span><input type="text" name="domains" value="${shown.domains.join(" ")}"></label>
        <div class="field last"><span>Website id <small>cannot be changed</small></span>
          <div class="copyrow"><span class="mono" id="website-id">${site.publicId}</span>${copyButton("website-id")}</div></div>
      </section>

      <section class="sec" id="privacy">
        <h2>Privacy</h2>
        <fieldset><legend>How long a visitor stays recognisable</legend>
          ${radios("recognise", SPANS, span)}
          <label class="field ifdays days-field"><span>Days</span><input type="number" name="recognise_days" min="1" max="366" value="${span === "days" ? String(parseInt(shown.saltInterval, 10) || 3) : "3"}"></label>
          <p class="help">A change starts when the present day, week or month ends.</p>
        </fieldset>
        <fieldset><legend>Location kept with each event</legend>
          ${radios("location", LOCATIONS, s.collect.location)}
          <p class="help">Always kept as well, when ${config.host === "cloudflare" ? "Cloudflare" : "your proxy"} or a trusted sender provides them: the visitor’s timezone, the name and number of their network operator, the HTTP and TLS version, and the data centre that took the request. There is no setting for these.</p>
        </fieldset>
        <fieldset class="last"><legend>What identifies a visitor for the day</legend>
          ${radios("ip_mode", IDENTITIES, s.ip_mode)}
        </fieldset>
      </section>

      <section class="sec" id="collected">
        <h2>Collected</h2>
        <div class="checks">
          ${SWITCHES.map(([k, label]) => html`<label><input type="checkbox" name="collect_${k}"${s.collect[k] ? raw(" checked") : ""}>${label}</label>`)}
        </div>
      </section>

      <section class="sec" id="rules">
        <h2>Addresses and paths</h2>
        <div class="g2">
          <label class="field"><span>Addresses and ranges to ignore</span><textarea name="ignore_ips" placeholder="192.0.2.10 2001:db8::/32">${s.ignore_ips.join("\n")}</textarea></label>
          <label class="field"><span>Your own servers trusted to send events without a key</span><textarea name="trusted_sources">${s.trusted_sources.join("\n")}</textarea></label>
        </div>
        <label class="field last"><span>Query-string keys kept as part of a page's path</span><input type="text" name="keep_query" value="${s.keep_query.join(" ")}"></label>
      </section>
    </form>

    <section class="sec last" id="key">
      <h2>Ingest key</h2>
      ${note.key ? html`<div class="keynew" role="status"><p><b>New key issued. Copy it now: it will not be shown again.</b></p><div class="copyrow"><span class="mono" id="new-key">${note.key}</span>${copyButton("new-key")}</div></div>` : ""}
      ${note.ok ? html`<p class="status on" role="status"><i></i><span>${note.ok}</span></p>` : ""}
      <div class="keybox">
        <p><b class="keyline">${site.ingestKeyHash ? "A key is in use." : "None issued."}</b> A server holding this key may send events on behalf of visitors.</p>
        <div class="acts">
          ${site.ingestKeyHash ? html`<form method="post" action="${base}/key#key">${csrf(user)}${ask("Issue a new key", "ghost", "Issue a new key? The present key stops working at once.", "Issue a new key")}</form>
          <form method="post" action="${base}/key/remove#key">${csrf(user)}${ask("Remove key", "danger", "Remove the key? Servers using it will be refused.", "Remove key")}</form>`
            : html`<form method="post" action="${base}/key#key">${csrf(user)}<button class="btn ghost" type="submit">Issue a key</button></form>`}
        </div>
      </div>
      ${site.ingestKeyHash ? html`<p class="help copyline">Issuing a new key cancels the old one.</p>` : ""}
      <div class="savebar"${note.error ? "" : raw(' id="saved"')}><button class="btn" type="submit" form="site-form">Save ${site.name}</button>${note.saved ? html`<span class="saved" role="status"><i></i>Saved at ${clock(now, tz)}</span>` : ""}<a href="/sites/${site.id}">Back to its overview</a></div>
      <p class="help copyline">A change can take half a minute to apply everywhere.</p>
    </section>
  </div>
</div>`,
    }), status);
  }

  /** The posted form, once it is known to come from one of our own pages. */
  async function form(c: Ctx): Promise<Record<string, string> | null> {
    const body = await c.req.parseBody().catch(() => ({}));
    const f: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") f[k] = v;
    return access.ownForm(c, c.get("user"), f.csrf) ? f : null;
  }
  const refused = (c: Context) => c.text("cross-site request refused", 403);
  const missing = (c: Context) => problem(c, "notfound", config);
  /**
   * The site the gate let this person through to. Under /settings, where these pages used to live and which
   * only an administrator reaches, the site is looked up here instead.
   */
  const siteOf = async (c: Ctx): Promise<Site | null> => {
    const id = c.req.param("id") ?? "", site = c.get("site");
    if (site) return String(site.id) === id ? site : null;
    if (c.get("user").admin !== true || !c.req.path.startsWith("/settings/sites/")) return null;
    return /^[1-9][0-9]{0,15}$/.test(id) ? sites.byId(Number(id)) : null;
  };
  const personOf = async (c: Ctx): Promise<Person | null> => { const id = c.req.param("pid") ?? ""; return /^[1-9][0-9]{0,15}$/.test(id) ? people.byId(Number(id)) : null; };
  const by = (c: Ctx) => ({ sub: c.get("user").sub, name: c.get("user").name });

  /** The recognisable period the form asks for, as it is stored: day, week, month, or a number of days such as 3d. */
  function saltOf(f: Record<string, string>, site: Site): string {
    if (f.recognise === "days") return `${(f.recognise_days ?? "").trim()}d`;
    if (f.recognise !== undefined) return f.recognise;
    return f.salt_interval !== undefined ? f.salt_interval.trim() : site.saltInterval;
  }

  app.get("/settings", (c) => overview(c));
  app.get("/settings/signin", (c) => signInTab(c));
  app.get("/settings/people", (c) => peopleTab(c));
  app.get("/settings/people/:pid", async (c) => { const p = await personOf(c); return p ? personPage(c, p) : missing(c); });

  app.post("/settings/sites", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    try {
      const site = await sites.create({ name: (f.name ?? "").slice(0, 100), domains: list(f.domains), timezone: (f.timezone ?? "").trim() });
      return c.redirect(`/sites/${site.id}/setup`, 303);
    } catch (e) { return overview(c, { error: `Not added: ${(e as Error).message}.` }, 400); }
  });

  app.get("/sites/:id/setup", async (c) => { const s = await siteOf(c); return s ? sitePage(c, s) : missing(c); });
  // Where a site's settings used to be.
  app.get("/settings/sites/:id", async (c) => { const s = await siteOf(c); return s ? c.redirect(`/sites/${s.id}/setup`, 303) : missing(c); });

  const save = async (c: Ctx) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return missing(c);
    const next: Site = {
      ...site, name: (f.name ?? "").slice(0, 100), domains: list(f.domains), timezone: (f.timezone ?? "").trim(), saltInterval: saltOf(f, site),
      settings: {
        collect: { ...site.settings.collect, location: (f.location ?? site.settings.collect.location) as never, ...Object.fromEntries(SWITCHES.map(([k]) => [k, f[`collect_${k}`] === "on"])) },
        ip_mode: (f.ip_mode ?? site.settings.ip_mode) as never, ignore_ips: list(f.ignore_ips), trusted_sources: list(f.trusted_sources), keep_query: list(f.keep_query),
      },
    };
    if (f.recognise === "days" && !/^[1-9][0-9]{0,2}d$/.test(next.saltInterval)) return sitePage(c, site, { error: "Not saved: the number of days a visitor stays recognisable must be a whole number, 1 or more." }, 400, next);
    try { await sites.update(next); } catch (e) { return sitePage(c, site, { error: `Not saved: ${(e as Error).message}.` }, 400, next); }
    // Days already counted up were counted under the old day boundaries or salt interval.
    if (next.timezone !== site.timezone || next.saltInterval !== site.saltInterval) await clearSummaries(db, site.id);
    return sitePage(c, (await sites.byId(site.id))!, { saved: true });
  };
  const issueKey = async (c: Ctx) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return missing(c);
    const key = await sites.newIngestKey(site.id);
    c.header("Cache-Control", "no-store");
    return sitePage(c, (await sites.byId(site.id))!, { key });
  };
  const removeKey = async (c: Ctx) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return missing(c);
    await sites.removeIngestKey(site.id);
    return sitePage(c, (await sites.byId(site.id))!, { ok: "The key no longer works." });
  };
  // The second address of each is where these forms used to post to.
  for (const base of ["/sites/:id/setup", "/settings/sites/:id"]) {
    app.post(base, save);
    app.post(`${base}/key`, issueKey);
    app.post(`${base}/key/remove`, removeKey);
  }

  // Who has this site, from the site's own page. The gate lets only an administrator reach it.
  app.post("/sites/:id/setup/people", async (c) => {
    const f = await form(c), site = await siteOf(c);
    if (!f) return refused(c);
    if (!site) return missing(c);
    const levels = new Map<number, Level | null>();
    for (const [k, v] of Object.entries(f)) {
      const m = /^p([1-9][0-9]{0,15})$/.exec(k);
      // Anything but one of the three choices is not a choice, and changes nothing.
      if (m && (v === "none" || isLevel(v))) levels.set(Number(m[1]), v === "none" ? null : v);
    }
    if (/^[1-9][0-9]{0,15}$/.test(f.add ?? "") && isLevel(f.add_level) && !levels.has(Number(f.add))) levels.set(Number(f.add), f.add_level);
    await people.saveSite(by(c), site.id, site.name, levels);
    return sitePage(c, site, { people: true });
  });

  app.post("/settings/people/end", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    await access.end(f.sub ?? "");
    return c.redirect("/settings/signin", 303);
  });
  app.post("/settings/people/:pid", async (c) => {
    const f = await form(c), person = await personOf(c);
    if (!f) return refused(c);
    if (!person) return missing(c);
    if (f.admin !== "yes" && f.admin !== "no") return personPage(c, person, { error: "Not saved: choose whether they are an administrator." }, 400);
    const names = new Map((await sites.list()).map((s) => [s.id, s.name])), levels = new Map<number, Level | null>();
    for (const id of names.keys()) {
      const v = f[`s${id}`];
      if (v === "none" || isLevel(v)) levels.set(id, v === "none" ? null : v);
    }
    const problemWith = await people.save(by(c), person, f.admin === "yes", levels, names);
    if (problemWith) return personPage(c, person, { error: `Not saved: ${problemWith}` }, 400);
    // Someone who has just stopped being an administrator has no business on this page any more.
    if (person.sub === c.get("user").sub && f.admin === "no" && person.admin) return c.redirect("/", 303);
    return personPage(c, (await people.byId(person.id)) ?? person, { ok: "Saved." });
  });
  app.post("/settings/people/:pid/remove", async (c) => {
    const f = await form(c), person = await personOf(c);
    if (!f) return refused(c);
    if (!person) return missing(c);
    const problemWith = await people.remove(by(c), person);
    if (problemWith) return personPage(c, person, { error: `Not removed: ${problemWith}` }, 400);
    return c.redirect("/settings/people", 303);
  });

  app.post("/settings/accounts", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    if (config.adminSecret && (f.username ?? "").trim().toLowerCase() === "admin") return signInTab(c, { error: "The name “admin” is taken by emergency access while that is switched on." }, 400);
    const problemWith = await access.setAccount(f.username ?? "", f.password ?? "");
    return problemWith ? signInTab(c, { error: problemWith }, 400) : signInTab(c, { ok: "Account saved." });
  });
  app.post("/settings/accounts/:id/remove", async (c) => {
    const f = await form(c);
    if (!f) return refused(c);
    const problemWith = await access.removeAccount(Number(c.req.param("id")), by(c));
    return problemWith ? signInTab(c, { error: `Not removed: ${problemWith}` }, 400) : c.redirect("/settings/signin", 303);
  });

  return app;
}
