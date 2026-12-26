// The pages. The markup, class names and htmx attributes are those of the Go edition's templates, so the
// same stylesheet and script serve both. `html` escapes every value put into it; raw() is used only for
// markup built here.
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Config, Site } from "../core/types.ts";
import type { Prop } from "./query.ts";
import { isoDay, lastDay, type Period } from "./period.ts";
import { fixed, formatFloat, formatInt } from "./format.ts";
import { dimLabel, SPARK_DAYS, type ChartData, type Credit, type PanelView, type RealtimeView, type SiteCard, type TableRow, type Tile } from "./panels.ts";

export type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;

/** The outer layout of every page: the head, the top bar and the footer around body. */
export function page(opts: {
  title: string;
  /** The signed-in person. Without one the top bar shows the name of the program only. */
  user?: { name: string; csrf: string };
  config: Config;
  body: Markup;
}): Markup {
  const { user } = opts;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="htmx-config" content='{"includeIndicatorStyles":false,"allowEval":false}'>
<title>${opts.title} · goodwill</title>
<link rel="stylesheet" href="/static/vendor/uplot.min.css">
<link rel="stylesheet" href="/static/app.css">
<script src="/static/vendor/htmx.min.js" defer></script>
<script src="/static/vendor/uplot.min.js" defer></script>
<script src="/static/app.js" defer></script>
</head>
<body>
<header class="topbar">
  <a class="brand" href="/">goodwill</a>
  ${user ? html`<form method="post" action="/signout">
    <input type="hidden" name="csrf" value="${user.csrf}">
    <a href="/settings">Settings</a>
    <span class="who">${user.name}</span>
    <button class="plain" type="submit">Sign out</button>
  </form>` : ""}
</header>
<main>
${opts.body}
</main>
<footer class="foot">
  <span>goodwill ${opts.config.version}</span>
</footer>
</body>
</html>
`;
}

type Tab = "overview" | "realtime" | "setup";

function siteNav(site: Site, tab: Tab) {
  const current = (t: Tab) => (t === tab ? raw(' aria-current="page"') : "");
  return html`<nav class="subnav" aria-label="Site sections">
  <a href="/sites/${site.id}"${current("overview")}>Overview</a>
  <a href="/sites/${site.id}/realtime"${current("realtime")}>Realtime</a>
  <a href="/sites/${site.id}/setup"${current("setup")}>Setup</a>
</nav>`;
}

const pageHead = (site: Site, tab: Tab) => html`<div class="pagehead">
  <h1>${site.name}</h1>
  ${siteNav(site, tab)}
</div>`;

const creditLine = (credit?: Credit) => (credit
  ? html`<p class="credit">${credit.url ? html`<a href="${credit.url}" rel="noopener" target="_blank">${credit.text}</a>` : credit.text}</p>`
  : "");

/** One breakdown card's contents. Sent on its own when a tab or "Show all" is chosen. */
export function panel(pv: PanelView): Markup {
  return html`<div class="card-head">
  <h2>${pv.title}</h2>
  ${pv.tabs.length > 1 ? html`<div class="tabs">
    ${pv.tabs.map((t) => html`<button type="button" aria-pressed="${t.active ? "true" : "false"}" hx-get="${t.url}" hx-target="#card-${pv.cardId}" hx-swap="innerHTML">${t.label}</button>`)}
  </div>` : ""}
</div>
${pv.rows.length > 0 ? html`<table class="bars">
  <thead><tr>
    <th scope="col">${pv.header}</th>
    <th scope="col" class="n">Visitors</th>
    ${pv.countHeader ? html`<th scope="col" class="n">${pv.countHeader}</th>` : ""}
  </tr></thead>
  <tbody>
  ${pv.rows.map((r) => html`<tr>
    <td class="label"><span class="bar" style="width: ${fixed(r.pct, 1)}%"></span><a href="${r.url}" title="Show only ${r.label}"${r.country ? html` data-country="${r.country}"` : ""}>${r.label}</a>${r.propsUrl ? html`<button type="button" class="plain small" hx-get="${r.propsUrl}" hx-target="#props" hx-swap="innerHTML show:top">Properties</button>` : ""}</td>
    <td class="n">${formatInt(r.visitors)}</td>
    ${pv.countHeader ? html`<td class="n">${formatInt(r.count)}</td>` : ""}
  </tr>`)}
  </tbody>
</table>
${pv.moreUrl ? html`<button type="button" class="plain more" hx-get="${pv.moreUrl}" hx-target="#card-${pv.cardId}" hx-swap="innerHTML">Show all</button>` : ""}
${creditLine(pv.credit)}` : html`<p class="empty">Nothing recorded for this period.</p>`}
`;
}

/** What was sent with one custom event. Sent on its own into the "Event properties" card. */
export function props(name: string, list: Prop[]): Markup {
  return html`<div class="card-head"><h2>Properties of “${name}”</h2></div>
${list.length > 0 ? html`<div class="props">
${list.map((p) => html`<section>
  <h3>${p.key} <span class="muted">in ${formatInt(p.count)} events</span></h3>
  ${p.numeric ? html`<p class="numstats">Total <strong>${formatFloat(p.sum)}</strong> · Average <strong>${formatFloat(p.avg)}</strong> · Lowest <strong>${formatFloat(p.min)}</strong> · Highest <strong>${formatFloat(p.max)}</strong></p>` : ""}
  <table class="plain">
    <thead><tr><th scope="col">Value</th><th scope="col" class="n">Events</th><th scope="col" class="n">Visitors</th></tr></thead>
    <tbody>${p.values.map((v) => html`<tr><td>${v.value}</td><td class="n">${formatInt(v.count)}</td><td class="n">${formatInt(v.visitors)}</td></tr>`)}</tbody>
  </table>
</section>`)}
</div>` : html`<p class="empty">This event was sent without properties in this period.</p>`}
`;
}

/** The part of the realtime page that is fetched again every few seconds. */
export function realtimeData(v: RealtimeView): Markup {
  return html`<div class="tiles">
  <div class="tile hero"><div class="tile-label">Visitors in the last 5 minutes</div><div class="tile-value">${formatInt(v.active)}</div></div>
  <div class="tile"><div class="tile-label">Page views and events in the last 30 minutes</div><div class="tile-value">${formatInt(v.total)}</div></div>
</div>
<section class="card">
  <div class="card-head"><h2>Page views and events per minute</h2></div>
  <div class="minutes" role="img" aria-label="Page views and events per minute over the last 30 minutes. Busiest minute: ${formatInt(v.peak)}.">
    ${v.bars.map((b) => html`<div class="minute" tabindex="0" data-tip="${b.label} · ${formatInt(b.count)}"><span style="height: ${fixed(b.height, 1)}%"></span></div>`)}
  </div>
  <div class="minutes-axis"><span>${v.first}</span><span>${v.last}</span></div>
</section>
<section class="card">
  <div class="card-head"><h2>Latest activity</h2></div>
  ${v.recent.length > 0 ? html`<div class="scroll"><table class="plain">
    <thead><tr><th scope="col">Time</th><th scope="col">What</th><th scope="col">Page</th><th scope="col">Country</th><th scope="col">Browser</th><th scope="col">Came from</th></tr></thead>
    <tbody>${v.recent.map((r) => html`<tr><td class="time">${r.time}</td><td>${r.what}</td><td>${r.path}</td><td${r.country ? html` data-country="${r.country}"` : ""}>${r.country}</td><td>${r.browser}</td><td>${r.referrer}</td></tr>`)}</tbody>
  </table></div>
  ${creditLine(v.credit)}` : html`<p class="empty">Nothing in the last 30 minutes.</p>`}
</section>
`;
}

export function realtimePage(site: Site, v: RealtimeView): Markup {
  return html`${pageHead(site, "realtime")}
<p class="showing">Updates every 5 seconds.</p>
<div id="realtime" hx-get="/sites/${site.id}/realtime/data" hx-trigger="every 5s" hx-swap="innerHTML">
${realtimeData(v)}
</div>`;
}

/** The list of sites. */
export function sitesPage(cards: SiteCard[]): Markup {
  return html`<div class="pagehead"><h1>Sites</h1></div>
${cards.length > 0 ? html`<div class="sites">
  ${cards.map((c) => html`<a class="card site" href="/sites/${c.site.id}">
    <div class="site-name">${c.site.name}</div>
    <div class="site-nums">
      <div><span class="tile-label">Visitors today</span><span class="site-value">${formatInt(c.visitors)}</span></div>
      <div><span class="tile-label">Page views today</span><span class="site-value">${formatInt(c.views)}</span></div>
    </div>
    <div class="site-trend">${c.spark}<span class="muted">${formatInt(c.total)} page views in ${SPARK_DAYS} days</span></div>
  </a>`)}
</div>` : html`<div class="card">
  <p class="empty">No sites yet. Add one on the <a href="/settings">Settings</a> page.</p>
</div>`}`;
}

export interface PeriodLink { label: string; url: string; active: boolean }
export interface Chip { dim: string; value: string; removeUrl: string }

// JSON inside a <script> element: the characters that could end the element or start a comment are written
// as escapes, which a JSON reader turns back.
const scriptJson = (v: unknown) => raw(JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));

function tile(t: Tile) {
  const mark = t.dir === "up" ? "▲" : t.dir === "down" ? "▼" : "●";
  const word = t.dir === "up" ? "Up " : t.dir === "down" ? "Down " : "";
  return html`<div class="tile">
    <div class="tile-label">${t.label}</div>
    <div class="tile-value">${t.value}</div>
    ${t.delta ? html`<div class="delta ${t.dir === "flat" ? "flat" : t.good ? "good" : "bad"}">
      <span aria-hidden="true">${mark}</span>
      ${word}${t.delta}
    </div>` : html`<div class="delta flat">No earlier data</div>`}
  </div>`;
}

/** A site's main page. */
export function sitePage(v: {
  site: Site; period: Period; periods: PeriodLink[]; previousLabel: string; chips: Chip[];
  tiles: Tile[]; chart: ChartData; rows: TableRow[]; panels: PanelView[]; saltNote: string; empty: boolean;
}): Markup {
  const { site, period } = v;
  return html`${pageHead(site, "overview")}

<div class="filters">
  <div class="pills" role="group" aria-label="Date range">
    ${v.periods.map((p) => html`<a class="pill" href="${p.url}"${p.active ? raw(' aria-current="true"') : ""}>${p.label}</a>`)}
  </div>
  <form class="range" method="get" action="/sites/${site.id}">
    <input type="hidden" name="period" value="custom">
    ${v.chips.map((c) => html`<input type="hidden" name="f" value="${c.dim}:${c.value}">`)}
    <label>From <input type="date" name="from" value="${isoDay(period.first)}" required></label>
    <label>to <input type="date" name="to" value="${isoDay(lastDay(period))}" required></label>
    <button type="submit" class="plain">Apply</button>
  </form>
  ${v.chips.length > 0 ? html`<div class="chips" aria-label="Active filters">
    ${v.chips.map((c) => html`<a class="chip" href="${c.removeUrl}" title="Remove this filter">${dimLabel(c.dim)}: ${c.value} <span aria-hidden="true">×</span></a>`)}
  </div>` : ""}
</div>

<p class="showing">${period.label}${v.saltNote ? html` · ${v.saltNote}` : ""}</p>

<div class="tiles">
  ${v.tiles.map(tile)}
</div>
<p class="compare">Changes are against the ${v.previousLabel} before.</p>

<section class="card">
  <div class="card-head">
    <h2>Visitors and page views</h2>
    <div class="legend">
      <span><i class="key k1"></i>Visitors</span>
      <span><i class="key k2"></i>Page views</span>
    </div>
  </div>
  ${v.empty ? html`<p class="empty">Nothing recorded for this period yet. See <a href="/sites/${site.id}/setup">Setup</a> for the tracking snippet.</p>`
    : html`<div id="chart" class="chart"></div>
  <script type="application/json" id="chart-data">${scriptJson(v.chart)}</script>
  <details class="tableview">
    <summary>Show as a table</summary>
    <div class="scroll"><table class="plain">
      <thead><tr><th scope="col">${period.hourly ? "Hour" : "Day"}</th><th scope="col" class="n">Visitors</th><th scope="col" class="n">Page views</th></tr></thead>
      <tbody>${v.rows.map((r) => html`<tr><td>${r.label}</td><td class="n">${formatInt(r.visitors)}</td><td class="n">${formatInt(r.views)}</td></tr>`)}</tbody>
    </table></div>
  </details>`}
</section>

<div class="grid">
  ${v.panels.map((p) => html`<section class="card" id="card-${p.cardId}">${panel(p)}</section>`)}
  <section class="card" id="props"><div class="card-head"><h2>Event properties</h2></div><p class="empty">Choose “Properties” beside an event to see what was sent with it.</p></section>
</div>`;
}

/** How long a visitor can be recognised for, in words. */
export function saltLabel(interval: string): string {
  const known: Record<string, string> = { day: "One day at a time", week: "One week at a time", month: "One month at a time" };
  return Object.hasOwn(known, interval) ? known[interval]! : `${interval.replace(/d$/, "")} days at a time`;
}

/**
 * The tracking snippet and the site's settings. publicUrl is where visitors' browsers reach this
 * installation; assumed says it was taken from the address of this request rather than from the configuration.
 */
export function setupPage(site: Site, publicUrl: string, assumed: boolean): Markup {
  const s = site.settings;
  return html`${pageHead(site, "setup")}
<section class="card prose">
  <div class="card-head"><h2>Tracking snippet</h2></div>
  <p>Add this to every page, just before <code>&lt;/head&gt;</code>:</p>
  <pre><code>&lt;script defer src="${publicUrl}/script.js" data-website-id="${site.publicId}"&gt;&lt;/script&gt;</code></pre>
  ${assumed ? html`<p class="muted"><code>${publicUrl}</code> is the address you are using now. If visitors' browsers reach this installation at another address, use that one instead.</p>` : ""}
  <p>To record a custom event, add attributes to an element or call the tracker from your own code:</p>
  <pre><code>&lt;button data-umami-event="signup" data-umami-event-plan="pro"&gt;Sign up&lt;/button&gt;

umami.track('signup', { plan: 'pro', seats: 3 });</code></pre>
</section>
<section class="card prose">
  <div class="card-head"><h2>Settings</h2></div>
  <table class="plain">
    <tbody>
      <tr><th scope="row">Website ID</th><td><code>${site.publicId}</code></td></tr>
      <tr><th scope="row">Allowed domains</th><td>${site.domains.length > 0 ? site.domains.join(", ") : "Any (events are accepted from every hostname)"}</td></tr>
      <tr><th scope="row">Timezone</th><td>${site.timezone}</td></tr>
      <tr><th scope="row">Visitor recognition</th><td>${saltLabel(site.saltInterval)}</td></tr>
      <tr><th scope="row">Location detail</th><td>${s.collect.location}</td></tr>
      <tr><th scope="row">Address hashing</th><td>${s.ip_mode === "masked" ? "Shortened address only" : "Full address and browser"}</td></tr>
      <tr><th scope="row">Ingest key</th><td>${site.ingestKeyHash && site.ingestKeyHash.length > 0 ? "Set" : "Not set"}</td></tr>
    </tbody>
  </table>
  <p class="muted">Sites and ingest keys are managed on the <a href="/settings">Settings</a> page.</p>
</section>`;
}
