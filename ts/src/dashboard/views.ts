// The pages. `html` escapes every value put into it; raw() is used only for markup built here. The
// class names are those of public/static/app.css.
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Config, Site } from "../core/types.ts";
import { atLeast, type Standing } from "../core/people.ts";
import type { Prop } from "./query.ts";
import { isoDay, lastDay, periodOptions, rangeText, viewQuery, type View } from "./period.ts";
import { fixed, formatFloat, formatInt } from "./format.ts";
import {
  showMeasure, SPARK_DAYS,
  type ChartView, type Chip, type Credit, type NowView, type PanelView, type RealtimeView, type SiteCard, type Tile,
} from "./panels.ts";

export type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;

/** Light or dark can be chosen in the footer and is remembered by the browser; "auto" follows the system. */
export const THEMES = ["auto", "light", "dark"] as const;
export const THEME_COOKIE = "gw_theme";

/** A page as page() made it, in the theme the person chose. page() itself always writes "auto". */
export function themed(document: string, theme: string | undefined): string {
  if (theme !== "light" && theme !== "dark") return document;
  return document.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`)
    .replace('value="auto" aria-pressed="true"', 'value="auto" aria-pressed="false"')
    .replace(`value="${theme}" aria-pressed="false"`, `value="${theme}" aria-pressed="true"`);
}

/** The outer layout of every page: the head, the top bar and the footer around body. */
export function page(opts: {
  title: string;
  /** The signed-in person. Without one the top bar is left out. */
  user?: Viewer;
  config: Config;
  /** Goes between the top bar and the body: the row of sites on a site's pages. */
  head?: Markup;
  body: Markup;
  /** The body lays itself out from edge to edge. */
  bleed?: boolean;
}): Markup {
  const { user } = opts;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<meta name="htmx-config" content='{"includeIndicatorStyles":false,"allowEval":false}'>
<title>${opts.title} · goodwill</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/static/app.css?v=${opts.config.version}">
<script src="/static/vendor/htmx.min.js" defer></script>
<script src="/static/app.js?v=${opts.config.version}" defer></script>
</head>
<body>
${opts.bleed ? "" : html`<header class="top wrap">
  <a class="brand" href="/"><i></i>goodwill</a>
  ${user ? html`<nav aria-label="Account">
    ${user.admin === true ? html`<a href="/settings">Settings</a>` : ""}
    <span class="who">${user.name}</span>
    <form method="post" action="/signout"><input type="hidden" name="csrf" value="${user.csrf}"><button type="submit">Sign out</button></form>
  </nav>` : ""}
</header>`}
${opts.head ?? ""}
<main>
${opts.bleed ? opts.body : html`<div class="wrap">
${opts.body}
</div>`}
</main>
<footer class="foot wrap"><div><span>goodwill ${opts.config.version}</span>
<form class="themes" method="post" action="/theme"><span class="pivot" role="group" aria-label="Theme">${THEMES.map((t) => html`<button type="submit" name="theme" value="${t}" aria-pressed="${t === "auto" ? "true" : "false"}">${t[0]!.toUpperCase() + t.slice(1)}</button>`)}</span></form>
${user ? html`<span class="me">Signed in as ${user.name}</span>` : ""}</div></footer>
</body>
</html>
`;
}

export type Tab = "overview" | "realtime" | "setup";
/** The signed-in person as the layout needs them. Only an administrator is shown the way to the settings. */
export interface Viewer { name: string; csrf: string; admin?: boolean }

/**
 * The top of a site's pages: every site as a row of names, the present one in full ink, then the parts
 * of this site. link gives the address of the same part of another site.
 */
export function siteHead(site: Site, all: Site[], tab: Tab, standing: (s: Site) => Standing | null, link?: (s: Site) => string): Markup {
  const current = (t: Tab) => (t === tab ? raw(' aria-current="page"') : "");
  const manages = (s: Site) => atLeast(standing(s), "manager");
  // The same part of another site, where this person has that part of it; its overview otherwise.
  link ??= (s) => tabUrl(s, tab === "setup" && !manages(s) ? "overview" : tab);
  return html`<div class="wrap">
  <nav class="pivot sites" aria-label="Sites">
    ${all.map((s) => (s.id === site.id ? html`<a href="${link(s)}" aria-current="true">${s.name}</a>` : html`<a href="${link(s)}">${s.name}</a>`))}
    <a href="/" class="add">All sites</a>
  </nav>
  <p class="domain">${site.domains.length > 0 ? site.domains.join(", ") : "Any domain"}</p>
  <nav class="pivot sub" aria-label="This site">
    <a href="/sites/${site.id}"${current("overview")}>Overview</a>
    <a href="/sites/${site.id}/realtime"${current("realtime")}>Realtime</a>
    ${manages(site) ? html`<a href="/sites/${site.id}/setup"${current("setup")}>Setup and settings</a>` : ""}
  </nav>
  <div class="rule"></div>
</div>`;
}
const tabUrl = (s: Site, tab: Tab) => `/sites/${s.id}${tab === "overview" ? "" : "/" + tab}`;

const creditLine = (credit?: Credit) => (credit
  ? html`<p class="credit">${credit.url ? html`<a href="${credit.url}" rel="noopener" target="_blank">${credit.text}</a>` : credit.text}</p>`
  : "");

const width = (pct: number) => `width:${fixed(Math.max(0.6, pct), 1)}%`;

/** The inside of one breakdown panel. Sent on its own when a tab or "Show all" is chosen. */
export function panel(pv: PanelView): Markup {
  const target = `#p-${pv.cardId}`;
  const selected = pv.tabs.find((t) => t.active);
  const rows = html`<div class="colhead${pv.rows.some((r) => r.propsUrl) ? " ev" : ""}"><span>${pv.header}</span><span>Visitors</span>${pv.countHeader ? html`<span>${pv.countHeader}</span>` : ""}</div>
${pv.rows.length > 0 ? html`<ul class="rows">
  ${pv.rows.map((r) => html`<li><a class="row" href="${r.url}"${r.chosen ? raw(' aria-current="true"') : ""}><span class="lab">${r.label}<small>${r.chosen ? "remove filter" : "filter by this"}</small></span><span class="n${pv.countHeader ? "" : " only"}">${formatInt(r.visitors)}</span>${pv.countHeader ? html`<span class="n second">${formatInt(r.count)}</span>` : ""}<span class="bar" style="${width(r.pct)}"></span></a>${r.propsUrl
    ? html`<a class="props" href="${r.propsPage}" hx-get="${r.propsUrl}" hx-target="#p-props" hx-swap="innerHTML"${r.propsOpen ? raw(' aria-current="true"') : ""}>Properties<span class="sr"> of ${r.label}</span></a>` : ""}</li>`)}
</ul>` : html`<p class="empty">Nothing recorded in this period.</p>`}`;
  return html`<h2>${pv.title}</h2>
${pv.tabs.length > 1 ? html`<div class="pivot" role="tablist" aria-label="${pv.title}">
  ${pv.tabs.map((t) => html`<button type="button" role="tab" aria-selected="${t.active ? "true" : "false"}" tabindex="${t.active ? "0" : "-1"}" hx-get="${t.url}" hx-target="${target}" hx-swap="innerHTML">${t.label}</button>`)}
</div>
<div role="tabpanel" aria-label="${selected?.label ?? pv.title}">${rows}</div>` : rows}
${pv.moreUrl ? html`<p class="more"><a href="${pv.moreUrl}" hx-get="${pv.moreUrl}" hx-target="${target}" hx-swap="innerHTML">${pv.moreLabel}</a></p>` : ""}
${creditLine(pv.credit)}
`;
}

/** The inside of the "Event properties" panel: what was sent with one custom event. */
export function props(name: string, list: Prop[]): Markup {
  if (name === "") {
    return html`<h2>Event properties</h2>
<div class="nodata"><p class="empty">Choose “Properties” beside an event to see what was sent with it.</p></div>
`;
  }
  return html`<h2>Event properties</h2>
<p class="sub">Sent with “${name}”. Choose “Properties” beside an event to change this.</p>
${list.length > 0 ? html`<div class="propgrid">${list.map((p) => html`<div><h3>${p.key} <span class="sub">${p.numeric ? "a number, " : ""}in ${formatInt(p.count)} ${p.count === 1 ? "event" : "events"}</span></h3>
${p.numeric ? html`<div class="amount"><div><b class="num">${formatFloat(p.sum)}</b><span>Total</span></div><div><b class="num">${formatFloat(p.avg)}</b><span>Average</span></div><div><b class="num">${formatFloat(p.min)}</b><span>Lowest</span></div><div><b class="num">${formatFloat(p.max)}</b><span>Highest</span></div></div>`
  : html`<div class="colhead"><span>Value</span><span>Visitors</span><span>Events</span></div>
<ul class="rows">${p.values.map((v) => html`<li><div class="row"><span class="lab">${v.value}</span><span class="n">${formatInt(v.visitors)}</span><span class="n second">${formatInt(v.count)}</span><span class="bar" style="${width(p.values[0]!.visitors > 0 ? (v.visitors / Math.max(...p.values.map((x) => x.visitors))) * 100 : 0)}"></span></div></li>`)}</ul>`}</div>`)}</div>`
  : html`<div class="nodata"><p class="empty">This event was sent without properties in this period.</p></div>`}
`;
}

/** A page holding one panel alone, for when its address is opened directly rather than fetched into the overview. */
export function alone(site: Site, view: View, now: number, id: string, label: string, inside: Markup): Markup {
  return html`<div class="periodrow"><span></span><span class="range num">${rangeText(view.p, now)}</span></div>
<section class="panel solo" id="${id}" aria-label="${label}">${inside}</section>
<p class="back"><a href="/sites/${site.id}?${viewQuery(view)}">Back to the overview</a></p>`;
}

const pct = (n: number) => `${fixed(n, 3)}%`;

/** The chart of the chosen measure, drawn here so that it needs no script, with its figures as a table beside it. */
export function chartSection(c: ChartView): Markup {
  const n = c.bars.length, slot = 100 / n;
  const h = (v: number) => (v / c.top) * 100;
  // The paler bar of the period before stands behind, nearly as wide as its slot; this period's stands in front of it.
  const back = n <= 16 ? 0.94 : 0.86, front = 0.52;
  const prevWord = c.prevLabel.charAt(0).toLowerCase() + c.prevLabel.slice(1);
  return html`<section class="swap" aria-labelledby="chart-title">
  <div class="charthead">
    <h2 id="chart-title">${c.title}</h2>
    <div class="legend">
      <span><i class="c-${c.colour}"></i>This period</span>
      <span><i class="prev"></i>${c.prevLabel}</span>
      ${c.partialLabel ? html`<span><i class="hatch c-${c.colour}"></i>${c.partialLabel}</span>` : ""}
      <details class="astable"><summary><span class="closed">Show as a table</span><span class="opened">Show as a chart</span></summary></details>
    </div>
  </div>
  <p class="readout num" id="readout" aria-live="polite">${c.hint}</p>
  <div class="chart" id="chart" tabindex="0" role="group" aria-label="Bar chart of ${c.title.toLowerCase()}. Use the left and right arrow keys to read each bar; the figures are also given as a table.">
    <div class="ys" aria-hidden="true">${c.yTicks.map((t) => html`<span class="yt num" style="top:${pct(100 - h(t.value))}">${t.label}</span>`)}</div>
    <svg aria-hidden="true" focusable="false">
      <defs><pattern id="h-${c.colour}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="5" style="fill:var(--${c.colour})"/></pattern></defs>
      ${c.yTicks.filter((t) => t.value > 0).map((t) => html`<line class="grid" x1="0" x2="100%" y1="${pct(100 - h(t.value))}" y2="${pct(100 - h(t.value))}"/>`)}
      ${c.bars.map((b, i) => html`<rect class="slot" x="${pct(i * slot)}" y="0" width="${pct(slot)}" height="100%" data-label="${b.label}" data-now="${b.readout}" data-prev="${b.prevReadout}"><title>${b.label}: ${b.readout}${b.prevReadout ? `; ${b.prevReadout}` : ""}</title></rect>`)}
      ${c.bars.map((b, i) => (b.prev ? html`<rect class="prev" x="${pct((i + (1 - back) / 2) * slot)}" y="${pct(100 - h(b.prev))}" width="${pct(slot * back)}" height="${pct(h(b.prev))}"/>` : ""))}
      ${c.bars.map((b, i) => (b.cur ? html`<rect class="cur ${b.partial ? "h" : "c"}-${c.colour}"${b.partial ? raw(` style="fill:url(#h-${c.colour})"`) : ""} x="${pct((i + (1 - front) / 2) * slot)}" y="${pct(100 - h(b.cur))}" width="${pct(slot * front)}" height="${pct(h(b.cur))}"/>` : ""))}
      ${c.futureFrom > 0 ? html`<line class="future" x1="${pct(c.futureFrom * slot)}" x2="${pct(c.futureFrom * slot)}" y1="0" y2="100%"/>
      ${c.futureFrom * slot < 80 ? html`<text x="${pct(c.futureFrom * slot)}" dx="8" y="12">${c.futureLabel}</text>` : ""}` : ""}
    </svg>
    <div class="xs num" aria-hidden="true">${c.xTicks.map((t) => html`<span class="${[t.narrow ? "narrow" : "", t.strong ? "strong" : "", t.now ? "now" : "", t.end ? "end" : ""].filter(Boolean).join(" ")}" style="left:${pct((t.i + 0.5) * slot)}">${t.label}</span>`)}</div>
  </div>
  <div class="tablewrap" tabindex="0" role="region" aria-label="Chart figures as a table">
    <table>
      <thead><tr><th scope="col">${c.unitColumn}</th><th scope="col" class="r">${c.measureLabel}, this period</th><th scope="col" class="r">${c.measureLabel}, ${prevWord}</th></tr></thead>
      <tbody>${c.bars.map((b) => html`<tr><td>${b.label}</td><td class="r num">${b.cur === null ? "still to come" : showMeasure(c.measure, b.cur)}</td><td class="r num">${b.prev === null ? "" : showMeasure(c.measure, b.prev)}</td></tr>`)}</tbody>
    </table>
  </div>
</section>`;
}

function tile(t: Tile): Markup {
  const mark = t.dir === "up" ? "▲" : t.dir === "down" ? "▼" : "";
  return html`<a class="tile ${t.colour}" href="${t.url}"${t.chosen ? raw(' aria-current="true"') : ""}><span class="t">${t.label}<span class="sr">${t.chosen ? ", charted below" : ""}</span></span><span class="v num">${t.value}</span><span class="c">${t.change
    ? html`<span>${mark ? html`<span aria-hidden="true">${mark}</span> ` : ""}${t.change}</span>${t.verdict ? html`<span class="verdict${t.verdict === "worse" ? " worse" : ""}">${t.verdict}</span>` : ""}`
    : "no earlier figures"}</span></a>`;
}

const minuteStrip = (bars: { height: number }[]) => bars.map((b, i) => html`<b${i === bars.length - 1 ? raw(' class="hatch"') : ""} style="height:${fixed(b.height, 1)}%"></b>`);

/** The tracking code as it is pasted into a page. */
export const snippet = (site: Site, publicUrl: string): string => `<script defer src="${publicUrl}/script.js" data-website-id="${site.publicId}"></script>`;

/** A button that copies the text of the element with the given id. It is hidden until the script that works it has loaded. */
export const copyButton = (id: string, label = "Copy", what = "") => html`<button type="button" class="btn ghost small" data-copy="${id}" hidden${what ? html` aria-label="${label} ${what}"` : ""}>${label}</button>`;

/** A site's main page. */
export function sitePage(v: {
  site: Site; view: View; now: number; clock: string; chips: Chip[];
  tiles: Tile[]; right: NowView; note: string; chart: ChartView; panels: PanelView[];
  /** The inside of the event properties panel, or the address to fetch it from once the page has loaded. */
  props: Markup | null; propsUrl: string;
  /** Set when the site has never received an event: the tracking code (empty for someone who only views the site), and when the site was added. */
  waiting?: { snippet: string; added: string };
}): Markup {
  const { site, view } = v, p = view.p, base = `/sites/${site.id}`;
  if (v.waiting) {
    return html`<div class="waiting">
  <div>
    <h2>Waiting for the first visit</h2>
    <p>${site.name} was added on ${v.waiting.added} and nothing has been recorded yet. ${v.waiting.snippet ? html`Add the tracking code to every page of ${site.domains.length > 0 ? site.domains.join(", ") : "the site"}; the` : "The"} first visit appears here within a few seconds.</p>
    <p class="status" role="status"><i></i><span>No events have arrived yet. Last checked at ${v.clock}.</span></p>
    <p class="acts"><a class="btn" href="${base}">Check again</a>${v.waiting.snippet ? html`<a href="${base}/setup">Open setup and settings</a>` : ""}</p>
  </div>
  ${v.waiting.snippet ? html`<div>
    <h3>Tracking code</h3>
    <pre class="code mono" id="snippet">${v.waiting.snippet}</pre>
    <p class="copyline">${copyButton("snippet")}</p>
  </div>` : ""}
</div>`;
  }
  const withFilters = (o: { key: string }) => `${base}?${viewQuery({ ...view, p: { ...p, key: o.key } })}`;
  // Custom range opens with the dates now on show, ready to be changed.
  const customUrl = `${base}?${viewQuery({ ...view, p: { ...p, key: "custom" } })}`;
  return html`<div class="periodrow">
  <nav class="pivot period" aria-label="Period">
    ${periodOptions.map((o) => html`<a href="${withFilters(o)}"${o.key === p.key ? raw(' aria-current="true"') : ""}>${o.label}</a>`)}
    <a href="${customUrl}"${p.key === "custom" ? raw(' aria-current="true"') : ""}>Custom range</a>
  </nav>
  <span class="range num">${rangeText(p, v.now)}</span>
</div>
${p.key === "custom" ? html`<form class="custom" method="get" action="${base}">
  <input type="hidden" name="period" value="custom">
  ${view.filters.map((f) => html`<input type="hidden" name="f" value="${f.dim}:${f.value}">`)}
  ${view.measure !== "visitors" ? html`<input type="hidden" name="measure" value="${view.measure}">` : ""}
  ${view.event ? html`<input type="hidden" name="event" value="${view.event}">` : ""}
  <label>From <input type="date" name="from" value="${isoDay(p.first)}" required></label>
  <label>To <input type="date" name="to" value="${isoDay(lastDay(p))}" required></label>
  <button class="btn" type="submit">Apply</button>
</form>` : ""}

<div class="filters">
  ${v.chips.length === 0 ? html`<span class="hint">No filters. Choose any row below to filter the whole page by it.</span>`
    : html`<span class="hint">Showing only</span>
  ${v.chips.map((c) => html`<span class="chip"><span>${c.label}</span><a href="${c.removeUrl}" aria-label="Remove ${c.name} filter">×</a></span>`)}
  <a class="linkbtn" href="${base}?${viewQuery(view, { noFilters: true })}">Clear all</a>`}
</div>

<div class="tiles" role="group" aria-label="Headline numbers. Choose one to chart it.">
  ${v.tiles.map(tile)}
  <a class="tile yellow" href="${base}/realtime"><span class="t">Right now</span><span class="bars" aria-hidden="true">${minuteStrip(v.right.bars)}</span><span class="v num">${formatInt(v.right.active)}</span><span class="c">${v.right.active === 1 ? "visitor" : "visitors"}, last 5 minutes</span></a>
</div>
<p class="note">${v.note}</p>

${chartSection(v.chart)}

<div class="panels">
  ${v.panels.map((pv) => html`<section class="panel" id="p-${pv.cardId}" aria-label="${pv.title}">${panel(pv)}</section>`)}
  <section class="panel" id="p-props" aria-label="Event properties"${v.props === null && v.propsUrl ? html` hx-get="${v.propsUrl}" hx-trigger="load" hx-swap="innerHTML"` : ""}>${v.props ?? props("", [])}</section>
</div>`;
}

// ---- Realtime ----

const rtTiles = (v: RealtimeView, oob: boolean) => html`<div class="tiles" id="rt-tiles"${oob ? raw(' hx-swap-oob="true"') : ""}>
  <div class="tile yellow"><span class="t">Visitors</span><span class="v num">${formatInt(v.active)}</span><span class="c">in the last 5 minutes</span></div>
  <div class="tile yellow"><span class="t">Page views and events</span><span class="v num">${formatInt(v.total)}</span><span class="c">in the last 30 minutes</span></div>
</div>`;
const rtChart = (v: RealtimeView, oob: boolean) => html`<div class="rtchart" id="rt-chart"${oob ? raw(' hx-swap-oob="true"') : ""}>
  <div class="bars" role="img" aria-label="Page views and events per minute over the last 30 minutes; at most ${formatInt(v.peak)} in a minute">${minuteStrip(v.bars)}</div>
  <div class="axis num"><span>${v.first}</span><span>tallest bar: ${formatInt(v.peak)}</span><span>${v.last}, now</span></div>
</div>`;
const rtTable = (v: RealtimeView, oob: boolean) => html`<div class="tablewrap" id="rt-table" tabindex="0" role="region" aria-label="Page views and events per minute"${oob ? raw(' hx-swap-oob="true"') : ""}>
  <table><thead><tr><th scope="col">Minute</th><th scope="col" class="r">Page views and events</th></tr></thead>
  <tbody>${v.bars.map((b) => html`<tr><td class="num">${b.label}</td><td class="r num">${formatInt(b.count)}</td></tr>`)}</tbody></table>
</div>`;
const rtActivity = (v: RealtimeView, oob: boolean) => html`<div id="rt-act"${oob ? raw(' hx-swap-oob="true"') : ""}>
${v.recent.length > 0 ? html`<ul class="act">
  <li class="hd"><span>Time</span><span>What</span><span>Page</span><span>Country</span><span>Browser</span><span>Came from</span><span>Network</span></li>
  ${v.recent.map((r) => html`<li><span class="num">${r.time}</span><span>${r.what}</span><span>${r.path}</span><span class="d">${r.country}</span><span class="d">${r.browser}</span><span class="d">${r.referrer}</span><span class="d">${r.network}</span></li>`)}
</ul>
${creditLine(v.credit)}` : html`<div class="nodata"><p class="empty">Nothing in the last 30 minutes.</p></div>`}
</div>`;
const rtClock = (v: RealtimeView, oob: boolean) => html`<span class="num" id="rt-clock"${oob ? raw(' hx-swap-oob="true"') : ""}>${v.at}</span>`;

/** The parts of the realtime page that are fetched again every few seconds, each replacing the part with the same id. */
export function realtimeData(v: RealtimeView): Markup {
  return html`${rtTiles(v, true)}
${rtChart(v, true)}
${rtTable(v, true)}
${rtActivity(v, true)}
${rtClock(v, true)}
`;
}

export function realtimePage(site: Site, v: RealtimeView): Markup {
  return html`<div class="livebar">
  <span id="rt-every" data-text="Updates every 5 seconds">Updates every 5 seconds</span>
  <span>Last updated ${rtClock(v, false)}</span>
  <button type="button" class="btn ghost small" id="rt-pause" aria-pressed="false" data-script hidden>Pause</button>
</div>
<div id="rt-poll" hx-get="/sites/${site.id}/realtime/data" hx-trigger="every 5s" hx-swap="none"></div>
<div class="rt">
  ${rtTiles(v, false)}
  <section class="minute swap" aria-labelledby="min-title">
    <div class="charthead">
      <h2 id="min-title">Per minute</h2>
      <div class="legend">
        <span><i class="c-ink"></i>Page views and events</span>
        <span><i class="hatch c-ink"></i>This minute so far</span>
        <details class="astable"><summary><span class="closed">Show as a table</span><span class="opened">Show as a chart</span></summary></details>
      </div>
    </div>
    ${rtChart(v, false)}
    ${rtTable(v, false)}
  </section>
</div>
<h2 class="gap">Latest activity</h2>
${rtActivity(v, false)}`;
}

// ---- The list of sites ----

export function sitesPage(cards: SiteCard[], admin: boolean): Markup {
  // Someone who has been given nothing yet: there is nothing for them to do here but ask.
  if (cards.length === 0 && !admin) return html`<div class="none"><h1 class="huge">No sites yet</h1><p>Ask an administrator for access.</p></div>`;
  return html`<h1 class="huge">Sites</h1>
${cards.length > 0 ? html`<ul class="sitelist">
  ${cards.map((c) => html`<li><a class="name" href="/sites/${c.site.id}"><span>${c.site.name}</span><small>${c.site.domains.length > 0 ? c.site.domains.join(", ") : "Any domain"}</small></a>
    <div class="tile blue"><span class="t">Visitors today</span><span class="v num">${formatInt(c.visitors)}</span></div>
    <div class="tile red"><span class="t">Page views today</span><span class="v num">${formatInt(c.views)}</span></div>
    <div class="spark"><div class="bars" role="img" aria-label="Page views per day, last ${SPARK_DAYS} days">${c.days.map((d, i) => html`<b${i === c.days.length - 1 ? raw(' class="hatch"') : ""} style="height:${fixed(Math.max(3, d.height), 1)}%"></b>`)}</div>
      <div class="cap"><span>Page views, ${c.since} to today</span><span><b class="num">${formatInt(c.total)}</b> in ${SPARK_DAYS} days</span></div></div></li>`)}
</ul>` : html`<div class="nodata"><p class="empty">No sites yet.</p></div>`}
${admin ? html`<p class="gap"><a class="btn ghost" href="/settings#add">Add a site</a></p>` : ""}`;
}

// ---- When a page cannot be shown ----

const PROBLEMS = {
  busy: { code: "Busy", title: "The database is busy", text: "Try again in a few seconds.", retry: true },
  notfound: { code: "Not found", title: "There is nothing at this address", text: "The page may have moved, or the site may have been removed.", retry: false },
  error: { code: "Error", title: "Something went wrong", text: "The fault has been noted in the server's log. Trying again may work.", retry: true },
} as const;
export type Problem = keyof typeof PROBLEMS;

export function problemPage(kind: Problem, config: Config, user?: Viewer): Markup {
  const p = PROBLEMS[kind];
  return page({
    title: p.title, user, config,
    body: html`<section class="problem">
  <div class="code">${p.code}</div>
  <h1>${p.title}</h1>
  <p>${p.text}</p>
  <div class="acts">${p.retry ? html`<a class="btn" href="">Try again</a>` : ""}<a${p.retry ? "" : raw(' class="btn"')} href="/">Go to sites</a></div>
</section>`,
  });
}
