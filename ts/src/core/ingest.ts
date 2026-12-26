// Receives events over HTTP. It accepts the request format of the Umami tracker (POST /api/send), so
// that script and its client libraries work unchanged.
import { Hono } from "hono";
import { isbot } from "isbot";
import { KIND, type Host, type Location, type Network, type Param, type Site, type Statement } from "./types.ts";
import { checkIngestKey, type Sites } from "./sites.ts";
import { BEFORE_SALT, newSeen, type Identity, type Seen } from "./identity.ts";
import { contains, formatAddr, maskTo, parseAddr, parsePrefixes, type Addr } from "./net.ts";
import { dayKey, local } from "./time.ts";
import * as enrich from "./enrich.ts";

const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 2 << 20;
/** How far ahead of this clock a supplied timestamp may be, in seconds. */
const MAX_CLOCK_SKEW = 300;
/** How long to wait before each further attempt to write, when the database refuses. */
export const RETRY_AFTER_MS = [400, 1500, 4000];

interface Result { status: number; message: string }
const ACCEPTED: Result = { status: 200, message: "" };
const refuse = (status: number, message: string): Result => ({ status, message });

/** What one HTTP request contributes to every event it carries. */
interface Sender { addr: Addr | null; location: Location | null; network: Network | null; userAgent: string; origin: string; key: string; websiteId: string; isBot: boolean }

const INSERT = `insert into events (
  site_id, ts, local_day, local_hour, kind, name, visitor, visit,
  host, path, title, ref_host, ref_path, channel,
  utm_source, utm_medium, utm_campaign, utm_content, utm_term,
  browser, os, device, screen, lang, country, region, city,
  tag, distinct_id, lcp, inp, cls, fcp, ttfb, props,
  tz, asn, network, http, tls, colo
) values (?,?,?,?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?, ?,?,?,?,?,?)`;

/** The six columns added last, and how many values the statement above binds for them. */
const LATE_COLUMNS = /no column named (tz|asn|network|http|tls|colo)\b/;
const INSERT_BEFORE = INSERT.replace(",\n  tz, asn, network, http, tls, colo", "").replace(", ?,?,?,?,?,?)", ")");
/** The same statements for a database that has not been given those columns yet: the event without them. */
const withoutLate = (list: Statement[]): Statement[] => list.map((s) => (s.sql === INSERT ? { sql: INSERT_BEFORE, params: s.params!.slice(0, -6) } : s));

const nz = (s: string | undefined): Param => (s ? s : null);
/**
 * The database can be busy for a moment (someone opening a heavy dashboard page, say), so what touches it is
 * tried a few times. Each thing tried is all-or-nothing, so trying again cannot store an event twice.
 */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (e) {
      if (attempt >= RETRY_AFTER_MS.length) throw e;
      await new Promise((r) => setTimeout(r, RETRY_AFTER_MS[attempt]));
    }
  }
}

const SHAPE = "request body is not valid JSON of the expected shape";

/** Would a spreadsheet run this as a formula, if it opened it from an export? */
const formulaTrigger = (s: string) => s !== "" && "=+-@\t\r".includes(s[0]!);

/** Is host on the site's list? An entry matches itself with or without "www."; "*.example.com" also matches subdomains. */
export function hostAllowed(domains: string[], host: string): boolean {
  host = enrich.host(host);
  if (!host) return false;
  return domains.some((raw) => {
    const d = raw.trim().toLowerCase();
    if (d.startsWith("*.")) { const rest = d.slice(2); return host === rest || host.endsWith("." + rest); }
    return host === d.replace(/^www\./, "");
  });
}

/** Checks that the fields have the types the tracker sends, so that a malformed body is refused as a whole. */
function wellFormed(env: unknown): boolean {
  if (typeof env !== "object" || env === null || Array.isArray(env)) return false;
  const e = env as Record<string, unknown>;
  if (e.type != null && typeof e.type !== "string") return false;
  if (e.payload == null) return true;
  if (typeof e.payload !== "object" || Array.isArray(e.payload)) return false;
  const p = e.payload as Record<string, unknown>;
  for (const k of ["website", "hostname", "language", "referrer", "screen", "title", "url", "name", "tag", "id", "ip", "country", "region", "city", "userAgent"]) {
    if (p[k] != null && typeof p[k] !== "string") return false;
  }
  for (const k of ["lcp", "inp", "cls", "fcp", "ttfb"]) if (p[k] != null && typeof p[k] !== "number") return false;
  if (p.timestamp != null && typeof p.timestamp !== "number" && typeof p.timestamp !== "string") return false;
  if (p.data != null && (typeof p.data !== "object" || Array.isArray(p.data))) return false;
  // timezone, asn, network, protocol, tls and colo are deliberately not checked here: one of them being of
  // the wrong type or malformed loses that one value and nothing else.
  return true;
}

export function ingestRoutes(host: Host, sites: Sites, identity: Identity): Hono {
  const app = new Hono();
  // The property catalogue is not rewritten for every event: each copy of the program remembers what it has already noted today.
  const notedProps = new Map<string, string>();
  let warnedLate = false;

  const cors = (h: Headers) => {
    h.set("Access-Control-Allow-Origin", "*");
    h.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Content-Type, Authorization, x-umami-cache, x-umami-website-id, x-umami-hostname");
    h.set("Access-Control-Max-Age", "86400");
  };
  const json = (status: number, body: unknown) => {
    const r = new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    cors(r.headers);
    return r;
  };
  const preflight = () => { const r = new Response(null, { status: 204 }); cors(r.headers); return r; };

  async function readBody(req: Request, limit: number): Promise<{ value: unknown } | { error: string }> {
    const tooLarge = { error: "request body is too large or unreadable" };
    if (Number(req.headers.get("content-length") ?? 0) > limit) return tooLarge;
    let raw: ArrayBuffer;
    try { raw = await req.arrayBuffer(); } catch { return tooLarge; }
    if (raw.byteLength > limit) return tooLarge;
    try { return { value: JSON.parse(new TextDecoder().decode(raw)) }; } catch { return { error: SHAPE }; }
  }

  function sender(req: Request, extra: unknown): Sender {
    const who = host.caller(req, extra), auth = req.headers.get("authorization") ?? "", userAgent = req.headers.get("user-agent") ?? "";
    return {
      addr: parseAddr(who.address), location: who.location ?? null, network: who.network ?? null, userAgent,
      origin: req.headers.get("origin") ?? "", websiteId: req.headers.get("x-umami-website-id") ?? "",
      key: auth.length > 7 && auth.slice(0, 7).toLowerCase() === "bearer " ? auth.slice(7).trim() : "",
      // A request that does not say what it is, or says it is a crawler or a script.
      isBot: userAgent === "" || isbot(userAgent),
    };
  }

  /**
   * Checks one event and adds the statements that store it to `out`. A 200 result does not always mean the
   * event was stored: crawlers and ignored addresses are dropped silently, so that they learn nothing from the answer.
   */
  async function process(from: Sender, env: Record<string, any>, batch: boolean, seen: Seen, out: Statement[]): Promise<Result> {
    const p: Record<string, any> = env.payload ?? {};
    const str = (k: string): string => p[k] ?? "";
    const type: string = env.type || "event";
    if (type !== "event" && type !== "identify" && type !== "performance") return refuse(400, "unknown event type");

    const websiteId = str("website") || from.websiteId;
    if (websiteId.length !== 36) return refuse(400, "Website not found.");
    let site: Site | null;
    try { site = await sites.byPublicId(websiteId); } catch (e) { console.error("site lookup failed:", (e as Error).message); return refuse(500, "internal error"); }
    if (!site) return refuse(400, "Website not found.");

    // A trusted sender is one of the site's own servers: it holds the ingest key or connects from a listed address.
    // Only a trusted sender may speak for someone else by supplying an address, user agent, time or location.
    let trusted = await checkIngestKey(site, from.key);
    if (!trusted && site.settings.trusted_sources.length > 0) trusted = contains(parsePrefixes(site.settings.trusted_sources), from.addr);
    if (batch && !trusted) return refuse(401, "batch requests need an ingest key");

    const now = host.now();
    if (!trusted) {
      // One household or device usually holds a whole /64 of IPv6.
      const counted = from.addr ? formatAddr(from.addr.v === 6 ? maskTo(from.addr, 64) : from.addr) : "";
      if (host.config.eventsPerMinute > 0 && !(await host.allowEvent(counted))) return refuse(429, "too many requests");
      if (site.domains.length > 0) {
        if (from.origin && from.origin !== "null") {
          let originHost = "";
          try { originHost = new URL(from.origin).host; } catch { /* not an origin at all */ }
          if (!hostAllowed(site.domains, originHost)) return refuse(403, "origin is not allowed for this website");
        }
        if (!hostAllowed(site.domains, str("hostname"))) return refuse(403, "hostname is not allowed for this website");
      }
    }

    let addr = from.addr, userAgent = from.userAgent, ts = now;
    let location: Location | null = null, spokenFor = false;
    let said: Network | null = null;
    if (trusted) {
      // A sender that sits behind a network which already knows where the visitor is can pass that on.
      location = enrich.suppliedLocation(str("country"), str("region"), str("city"));
      // And what it knows of the visitor's connection. Whatever is wrong with these, the event is still kept.
      said = enrich.suppliedNetwork(p);
      if (str("ip")) {
        const a = parseAddr(str("ip"));
        if (!a) return refuse(400, "ip is not a valid address");
        addr = a; spokenFor = true;
      }
      if (str("userAgent")) userAgent = str("userAgent");
      if (p.timestamp != null) {
        const raw = String(p.timestamp);
        const v = /^[0-9]{1,15}$/.test(raw) ? Number(raw) : NaN;
        if (!(v > 0)) return refuse(400, "timestamp must be unix seconds");
        if (v > now + MAX_CLOCK_SKEW) return refuse(400, "timestamp is in the future");
        ts = v;
      }
    } else if (from.isBot) return ACCEPTED;

    if (site.settings.ignore_ips.length > 0 && contains(parsePrefixes(site.settings.ignore_ips), addr)) return ACCEPTED;
    if (formulaTrigger(str("name")) || formulaTrigger(str("tag"))) return refuse(400, "name and tag must not start with =, +, -, @, tab or carriage return");

    const collect = site.settings.collect, when = local(ts, site.timezone);
    const page = enrich.parsePage(str("url"), str("hostname"), site.settings.keep_query);
    // Server-side events often have no page at all.
    let path = str("url") === "" ? "" : page.path, title = enrich.truncate(str("title"), 500);
    const ref = collect.referrer ? enrich.parseReferrer(str("referrer"), page.host) : { host: "", path: "" };
    let kind: number = KIND.pageview, name = "", refHost = "", refPath = "";
    let props: Record<string, string | number | boolean> = {};
    let utm = { source: "", medium: "", campaign: "", content: "", term: "" };
    const vitals: Record<string, number | null> = { lcp: null, inp: null, cls: null, fcp: null, ttfb: null };

    if (type === "event") {
      if (str("name")) {
        kind = KIND.custom; name = enrich.truncate(str("name"), 50);
        if (collect.props) props = enrich.props(p.data);
      } else { refHost = ref.host; refPath = ref.path; }
      if (collect.utm) utm = { source: page.utmSource, medium: page.utmMedium, campaign: page.utmCampaign, content: page.utmContent, term: page.utmTerm };
    } else if (type === "identify") {
      kind = KIND.identify; path = ""; title = "";
      if (collect.props) props = enrich.props(p.data);
      if (!collect.identify && Object.keys(props).length === 0) return ACCEPTED;
    } else {
      if (!collect.performance) return ACCEPTED;
      kind = KIND.performance;
      const bounded = (v: unknown, max: number) => (typeof v === "number" && v >= 0 && v <= max ? v : null);
      for (const k of ["lcp", "inp", "fcp", "ttfb"]) vitals[k] = bounded(p[k], 60000);
      vitals.cls = bounded(p.cls, 100);
    }

    const agent = collect.user_agent ? enrich.parseAgent(userAgent) : { browser: "", os: "", device: "" };
    let where: Location = { country: "", region: "", city: "" };
    if (collect.location !== "none") {
      // In order: what a trusted sender said; what the host knows about the connection, when the event is about
      // whoever is connected; a look-up in a location database, where this installation has one.
      const found = location ?? (spokenFor ? null : from.location) ?? (addr && host.lookup ? host.lookup(formatAddr(addr)) : null);
      if (found) where = { country: found.country, region: collect.location === "country" ? "" : found.region, city: collect.location === "city" ? found.city : "" };
    }

    // The visitor's connection: each part from the trusted sender if it gave one, otherwise from the host, but
    // only when the event is about whoever is connected. When a sender speaks for someone else the host's
    // values describe the sender. There is no setting for these: they are kept whenever they are known.
    const own = spokenFor ? null : from.network;
    const net: Network = {
      tz: said?.tz || own?.tz || "", asn: said?.asn ?? own?.asn ?? null, network: said?.network || own?.network || "",
      http: said?.http || own?.http || "", tls: said?.tls || own?.tls || "", colo: said?.colo || own?.colo || "",
    };

    let id;
    try { id = await patiently(() => identity.identify(site, addr, userAgent, ts, now, seen)); } catch (e) { console.error("identify failed:", (e as Error).message); return refuse(503, "busy, try again shortly"); }
    if (id === BEFORE_SALT) return refuse(400, "timestamp is older than the current salt interval");

    // How a visit arrived is recorded once, on the page view that starts it.
    const channel = kind === KIND.pageview && (id.newVisit || ref.host !== "") ? enrich.channel(ref.host, utm.source, utm.medium) : "";
    const keys = Object.keys(props);
    out.push({
      sql: INSERT,
      params: [
        site.id, ts, dayKey(when), when.hour, kind, nz(name), id.visitor, id.visit,
        nz(page.host), nz(path), nz(title), nz(refHost), nz(refPath), nz(channel),
        nz(utm.source), nz(utm.medium), nz(utm.campaign), nz(utm.content), nz(utm.term),
        nz(agent.browser), nz(agent.os), nz(agent.device), nz(collect.screen ? enrich.screenBucket(str("screen")) : ""), nz(collect.language ? enrich.language(str("language")) : ""),
        nz(where.country), nz(where.region), nz(where.city),
        nz(enrich.truncate(str("tag"), 50)), nz(collect.identify ? enrich.truncate(str("id"), 50) : ""),
        vitals.lcp!, vitals.inp!, vitals.cls!, vitals.fcp!, vitals.ttfb!, keys.length > 0 ? JSON.stringify(props) : null,
        nz(net.tz), net.asn, nz(net.network), nz(net.http), nz(net.tls), nz(net.colo),
      ],
    });
    for (const k of keys) {
      const v = props[k], kindOf = typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
      const noteKey = `${site.id}\0${name}\0${k}`, note = `${kindOf}:${dayKey(when)}`;
      if (notedProps.get(noteKey) === note) continue;
      if (notedProps.size > 20000) notedProps.clear();
      notedProps.set(noteKey, note);
      out.push({
        sql: `insert into property_keys (site_id, event, key, type, last_seen) values (?, ?, ?, ?, ?)
          on conflict (site_id, event, key) do update set type = excluded.type, last_seen = excluded.last_seen`,
        params: [site.id, name, k, kindOf, ts],
      });
    }
    return ACCEPTED;
  }

  async function store(seen: Seen, out: Statement[]): Promise<boolean> {
    out.push(...identity.finish(seen));
    if (out.length === 0) return true;
    // An installation upgraded before its database was (see migrations/) must not lose events over it: they
    // are stored without the newer columns, at once rather than after the waits meant for a busy database.
    const write = async () => {
      try { await host.db.batch(out); } catch (e) {
        if (!LATE_COLUMNS.test((e as Error).message ?? "")) throw e;
        if (!warnedLate) { warnedLate = true; console.error("the events table lacks the columns for visitors' network details: run migrations/0002-visitor-network.sql. Events are stored without them until then."); }
        await host.db.batch(withoutLate(out));
      }
    };
    try { await patiently(write); return true; } catch (e) { console.error("writing events failed:", (e as Error).message); notedProps.clear(); return false; }
  }

  app.get("/api/heartbeat", (c) => c.json({ ok: true }));
  app.options("/api/send", preflight);
  app.options("/api/batch", preflight);

  app.post("/api/send", async (c) => {
    const body = await readBody(c.req.raw, host.config.maxBodyBytes);
    if ("error" in body) return json(400, { message: body.error });
    if (!wellFormed(body.value)) return json(400, { message: SHAPE });
    const seen = newSeen(), out: Statement[] = [];
    const res = await process(sender(c.req.raw, c.env), body.value as Record<string, any>, false, seen, out);
    if (res.status !== 200) return json(res.status, { message: res.message });
    if (!(await store(seen, out))) return json(503, { message: "busy, try again shortly" });
    return json(200, { ok: true });
  });

  app.post("/api/batch", async (c) => {
    const body = await readBody(c.req.raw, MAX_BATCH_BYTES);
    if ("error" in body) return json(400, { message: body.error });
    if (!Array.isArray(body.value) || !body.value.every(wellFormed)) return json(400, { message: SHAPE });
    const envs = body.value as Record<string, any>[];
    if (envs.length > MAX_BATCH_EVENTS) return json(400, { message: "a batch holds at most 500 events" });
    const from = sender(c.req.raw, c.env), seen = newSeen(), out: Statement[] = [];
    const details: { index: number; status: number; message: string }[] = [];
    for (let i = 0; i < envs.length; i++) {
      const res = await process(from, envs[i]!, true, seen, out);
      if (res.status !== 200) details.push({ index: i, status: res.status, message: res.message });
    }
    if (!(await store(seen, out))) return json(503, { message: "busy, try again shortly" });
    return json(200, { size: envs.length, processed: envs.length - details.length, errors: details.length, details });
  });

  return app;
}
