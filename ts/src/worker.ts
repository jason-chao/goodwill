// goodwill on Cloudflare Workers: D1 for the data, static files from the assets binding, Cloudflare's own
// knowledge of where a visitor is in place of a location database.
import { createApp } from "./app.ts";
import { identityOf } from "./core/identity.ts";
import { suppliedLocation, suppliedNetwork } from "./core/enrich.ts";
import { sitesOf } from "./core/sites.ts";
import { buildSummaries } from "./dashboard/summary.ts";
import type { Db, Host, Param } from "./core/types.ts";
import { VERSION } from "./version.ts";

export interface Env {
  DB: D1Database;
  /** Rate limits (optional): events from one address, and sign-in attempts from one address. */
  EVENTS_LIMIT?: RateLimit;
  SIGNIN_LIMIT?: RateLimit;
  SECRET: string;
  ADMIN_SECRET?: string;
  ACCOUNTS?: string;
  FIRST_ADMIN?: string;
  PUBLIC_URL?: string;
  OIDC_ISSUER?: string; OIDC_CLIENT_ID?: string; OIDC_CLIENT_SECRET?: string; OIDC_NAME?: string;
  MAX_BODY_BYTES?: string;
}

// D1 gives binary values back as lists of numbers and takes them as ArrayBuffers.
const bind = (p: Param[]) => p.map((v) => (v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v));
export const d1 = (d: D1Database): Db => ({
  async all(sql, params = []) { return (await d.prepare(sql).bind(...bind(params)).all()).results as never; },
  async first(sql, params = []) { return (await d.prepare(sql).bind(...bind(params)).first()) as never; },
  async run(sql, params = []) { const m = (await d.prepare(sql).bind(...bind(params)).run()).meta; return { changes: m.changes ?? 0, lastId: m.last_row_id ?? 0 }; },
  async batch(list) { if (list.length > 0) await d.batch(list.map((s) => d.prepare(s.sql).bind(...bind(s.params ?? [])))); },
});

function hostFor(env: Env, req: Request): Host {
  const url = new URL(req.url);
  const oidc = env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
    ? { issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET, name: env.OIDC_NAME || "the sign-in service" } : undefined;
  return {
    db: d1(env.DB),
    config: {
      version: VERSION, host: "cloudflare", secret: env.SECRET, secureCookies: url.protocol === "https:",
      publicUrl: env.PUBLIC_URL?.replace(/\/+$/, "") || undefined, adminSecret: env.ADMIN_SECRET || undefined, noAccounts: env.ACCOUNTS === "off", firstAdmin: env.FIRST_ADMIN === "on", oidc,
      eventsPerMinute: env.EVENTS_LIMIT ? 1 : 0, maxBodyBytes: Number(env.MAX_BODY_BYTES ?? 65536),
    },
    caller(r) {
      // Cloudflare tells the Worker where each request comes from; nothing is looked up here.
      const cf = (r as Request & { cf?: Record<string, unknown> }).cf;
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      return {
        address: r.headers.get("cf-connecting-ip") ?? "",
        location: cf ? suppliedLocation(text(cf.country), text(cf.regionCode), text(cf.city)) : null,
        // The connection as well: its timezone, whose network it is, how it speaks, and which data centre took it.
        network: cf ? suppliedNetwork({ timezone: cf.timezone, asn: cf.asn, network: cf.asOrganization, protocol: cf.httpProtocol, tls: cf.tlsVersion, colo: cf.colo }) : null,
      };
    },
    // The limits themselves (how many, in how long) are set where the bindings are declared.
    async allowEvent(address) { return env.EVENTS_LIMIT ? (await env.EVENTS_LIMIT.limit({ key: address })).success : true; },
    async allowSignIn(address) { return env.SIGNIN_LIMIT ? (await env.SIGNIN_LIMIT.limit({ key: address })).success : true; },
    now: () => Math.floor(Date.now() / 1000),
  };
}

let app: ReturnType<typeof createApp> | undefined, appFor: D1Database | undefined;

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    if (!env.SECRET) return new Response("The SECRET setting is missing. See the installation notes.", { status: 500 });
    // Built once and kept while this copy of the program lives, so that what it remembers between requests (sites, the current salt) is of use.
    if (!app || appFor !== env.DB) { app = createApp(hostFor(env, req)); appFor = env.DB; }
    return app.fetch(req, env, ctx);
  },
  // Every few minutes: forget visits that have ended and sessions that have run out, and summarise finished days.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const db = d1(env.DB), now = Math.floor(Date.now() / 1000);
    ctx.waitUntil((async () => {
      await Promise.all([identityOf(db).evict(now), db.run("delete from sessions where exp <= ?", [now])]);
      // And count up days that have ended, a little at a time so that the database stays free for events.
      await buildSummaries(db, sitesOf(db, () => now), now, 2000).catch((e) => console.error("summaries failed:", (e as Error).message));
    })());
  },
};
