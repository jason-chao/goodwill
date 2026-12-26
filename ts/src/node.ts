// goodwill on an ordinary server: one SQLite file, one listener. Settings come from the environment
// (docs/install.md lists them).
//
//   tsx src/node.ts                 start the server
//   tsx src/node.ts backup FILE     write a copy of the database, without the salts, to FILE
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createApp } from "./app.ts";
import { identityOf } from "./core/identity.ts";
import { suppliedLocation, suppliedNetwork } from "./core/enrich.ts";
import { contains, formatAddr, parseAddr, parsePrefixes } from "./core/net.ts";
import { sitesOf } from "./core/sites.ts";
import { openDb } from "./core/sqlite.ts";
import { buildSummaries } from "./dashboard/summary.ts";
import type { Host, Location } from "./core/types.ts";
import { VERSION } from "./version.ts";

const env = process.env;
const setting = (name: string) => env[`GOODWILL_${name}`]?.trim() || undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = VERSION;
const dataDir = path.resolve(setting("DATA_DIR") ?? "./data");
const dbFile = path.join(dataDir, "goodwill.db");

/**
 * A copy of the database that is safe to keep elsewhere. The salts are left out: a copy that held them
 * would let the visitors of that day be recognised for as long as the copy exists. So are open visits
 * and dashboard sessions, which are of no use in a copy.
 */
export function backup(from: string, dest: string) {
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  const partial = dest + ".partial";
  rmSync(partial, { force: true });
  const db = new Database(from, { readonly: true, fileMustExist: true });
  try { db.prepare("vacuum into ?").run(partial); } finally { db.close(); }
  const copy = new Database(partial);
  try {
    copy.pragma("journal_mode = MEMORY");
    copy.pragma("secure_delete = ON");
    for (const table of ["salts", "visits", "sessions"]) copy.exec(`delete from ${table}`);
  } finally { copy.close(); }
  renameSync(partial, dest);
}

/** Reads a location database in MaxMind's format, when the operator supplies one. Loaded only if asked for. */
async function locationDb(file: string): Promise<(address: string) => Location | null> {
  const { Reader } = await import("mmdb-lib");
  type Found = { country?: { iso_code?: string }; subdivisions?: { iso_code?: string }[]; city?: { names?: { en?: string } } };
  const reader = new Reader(readFileSync(file));
  return (address) => {
    try {
      const r = reader.get(address) as Found | null;
      return r ? suppliedLocation(r.country?.iso_code ?? "", r.subdivisions?.[0]?.iso_code ?? "", r.city?.names?.en ?? "") : null;
    } catch { return null; }
  };
}

/** Counts per address in one-minute windows. Addresses are held in memory only and forgotten when the minute turns over. */
function limiter(perMinute: number) {
  let window = 0, counts = new Map<string, number>();
  return async (address: string) => {
    if (perMinute <= 0) return true;
    const w = Math.floor(Date.now() / 60000);
    if (w !== window) { window = w; counts = new Map(); }
    const n = (counts.get(address) ?? 0) + 1;
    counts.set(address, n);
    return n <= perMinute;
  };
}

export async function start() {
  mkdirSync(dataDir, { recursive: true });
  const secretFile = path.join(dataDir, "secret");
  if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const publicUrl = setting("PUBLIC_URL")?.replace(/\/+$/, "");
  const proxies = parsePrefixes((setting("TRUSTED_PROXIES") ?? "").split(","));
  const ipHeader = (setting("CLIENT_IP_HEADER") ?? "X-Forwarded-For").toLowerCase();
  const placeHeaders = { country: setting("COUNTRY_HEADER"), region: setting("REGION_HEADER"), city: setting("CITY_HEADER") };
  // The same for what a proxy knows about the visitor's connection. Each is optional and stands alone.
  const netHeaders = {
    timezone: setting("TIMEZONE_HEADER"), asn: setting("ASN_HEADER"), network: setting("NETWORK_HEADER"),
    protocol: setting("PROTOCOL_HEADER"), tls: setting("TLS_HEADER"), colo: setting("COLO_HEADER"),
  };
  const anyNetHeader = Object.values(netHeaders).some((h) => h);
  const geoPath = setting("GEO_PATH");
  const lookup = geoPath ? await locationDb(geoPath) : undefined;
  const credit = setting("GEO_ATTRIBUTION");
  const db = openDb(dbFile);
  const oidc = setting("OIDC_ISSUER") && setting("OIDC_CLIENT_ID") && setting("OIDC_CLIENT_SECRET")
    ? { issuer: setting("OIDC_ISSUER")!, clientId: setting("OIDC_CLIENT_ID")!, clientSecret: setting("OIDC_CLIENT_SECRET")!, name: setting("OIDC_NAME") ?? "the sign-in service" } : undefined;

  const remotes = new WeakMap<Request, string>();
  const host: Host = {
    db,
    config: {
      version, host: "server", secret: setting("SECRET") ?? readFileSync(secretFile, "utf8").trim(),
      secureCookies: setting("SECURE_COOKIES") ? setting("SECURE_COOKIES") === "on" : !!publicUrl?.startsWith("https:"),
      publicUrl, adminSecret: setting("ADMIN_SECRET"), noAccounts: setting("ACCOUNTS") === "off", firstAdmin: setting("FIRST_ADMIN") === "on", oidc,
      eventsPerMinute: Number(setting("EVENTS_PER_MINUTE") ?? 600), maxBodyBytes: Number(setting("MAX_BODY_BYTES") ?? 65536),
      locationCredit: lookup && credit ? { text: credit, url: setting("GEO_ATTRIBUTION_URL") ?? "" } : undefined,
    },
    caller(req) {
      // The proxy's headers are believed only when the connection comes from a trusted proxy. The address is
      // read from the right, so that values a client put there itself are ignored.
      const remote = parseAddr(remotes.get(req) ?? "");
      if (!remote || !contains(proxies, remote)) return { address: remote ? formatAddr(remote) : "" };
      let address = formatAddr(remote);
      const parts = (req.headers.get(ipHeader) ?? "").split(",");
      for (let i = parts.length - 1; i >= 0; i--) {
        const a = parseAddr(parts[i]!);
        if (a && !contains(proxies, a)) { address = formatAddr(a); break; }
      }
      const said = (h?: string) => (h ? req.headers.get(h) ?? "" : "");
      return {
        address,
        location: placeHeaders.country ? suppliedLocation(said(placeHeaders.country), said(placeHeaders.region), said(placeHeaders.city)) : null,
        network: anyNetHeader ? suppliedNetwork({
          timezone: said(netHeaders.timezone), asn: said(netHeaders.asn), network: said(netHeaders.network),
          protocol: said(netHeaders.protocol), tls: said(netHeaders.tls), colo: said(netHeaders.colo),
        }) : null,
      };
    },
    allowEvent: limiter(Number(setting("EVENTS_PER_MINUTE") ?? 600)),
    allowSignIn: limiter(10),
    lookup,
    now: () => Math.floor(Date.now() / 1000),
  };

  const app = new Hono();
  app.use("*", async (c, next) => { remotes.set(c.req.raw, getConnInfo(c).remote.address ?? ""); await next(); });
  const files = path.relative(process.cwd(), path.join(root, "public")) || ".";
  app.get("/script.js", serveStatic({ root: files, onFound: (_p, c) => { c.header("Cache-Control", "public, max-age=86400"); c.header("Cross-Origin-Resource-Policy", "cross-origin"); } }));
  app.get("/static/*", serveStatic({ root: files, onFound: (_p, c) => { c.header("Cache-Control", "public, max-age=3600"); } }));
  app.route("/", createApp(host));

  // Every minute: forget visits that have ended and sessions that have run out.
  const identity = identityOf(db);
  setInterval(() => { const now = host.now(); identity.evict(now).catch(() => {}); db.run("delete from sessions where exp <= ?", [now]).catch(() => {}); }, 60_000).unref();
  // Every five minutes, and once at the start: count up days that have ended, so that long periods need not read every event.
  const summarise = () => buildSummaries(db, sitesOf(db, host.now), host.now(), 5000).catch((e) => console.error("summaries failed:", (e as Error).message));
  setInterval(summarise, 300_000).unref();
  void summarise();

  const [hostname, port] = (() => { const l = setting("LISTEN") ?? "127.0.0.1:8080", i = l.lastIndexOf(":"); return [l.slice(0, i).replace(/^\[|\]$/g, ""), Number(l.slice(i + 1))] as const; })();
  const server = serve({ fetch: app.fetch, hostname, port }, () => {
    console.log(`goodwill ${version} listening on ${hostname}:${port}; data in ${dataDir}; location ${lookup ? "from a database" : placeHeaders.country ? "from a header" : "off unless a sender supplies it"}`);
    if (host.config.adminSecret) console.log("emergency access is on: sign in as admin with GOODWILL_ADMIN_SECRET, and unset it when it is no longer needed");
  });
  const stop = () => { server.close(); db.close(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg] = process.argv.slice(2);
  if (command === "backup" && arg) { backup(dbFile, path.resolve(arg)); console.log(`wrote ${arg}`); }
  else if (!command || command === "serve") await start();
  else { console.error("usage: node.ts [serve] | backup FILE"); process.exit(2); }
}
