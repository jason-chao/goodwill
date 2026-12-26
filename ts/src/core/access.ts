// Signing in to the dashboard. There are three ways in, and an installation can use any of them:
//
//   - a sign-in service that speaks OpenID Connect, which then decides who may enter;
//   - usernames and passwords kept here;
//   - an emergency secret from the host's settings, for when neither of the others can be used.
//
// Whichever way someone came in, they hold a session: a row in the database, found by a fingerprint of a
// random value in their cookie. Ending a session is deleting its row.
//
// Who someone is, and what they may see, is read with their session on every request (see people.ts), so
// that a change made by an administrator applies to the very next thing that person does.
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as oauth from "oauth4webapi";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Host, Statement } from "./types.ts";
import { claimFirst, forget, isLevel, type By, type Level } from "./people.ts";

export interface User {
  name: string; csrf: string; sub: string; method: Method; ends: number;
  /** Sees and changes everything. Always so for the emergency way in. */
  admin: boolean;
  /** The sites someone who is not an administrator was given, by site id. */
  access: ReadonlyMap<number, Level>;
  /** Their number in the list of people; null for the emergency way in, which is not a person. */
  person: number | null;
}
type Method = "service" | "password" | "emergency";
interface Row {
  id: string; sub: string; who: string; method: Method; csrf: string; seen: number; exp: number;
  pid: number | null; admin: number | null; plast: number | null; access: string | null; anyAdmin: number | null;
}
/** How often, at most, the time someone was last seen is written down. */
const SEEN_EVERY = 3600;

const SESSION = "gw_s", FLOW = "gw_o", FLOW_SECONDS = 600, HOUR = 3600;
/** A session ends after this long with nothing done by the person, however long it could otherwise last. */
const IDLE = 60 * 60;
const LASTS: Record<Method, number> = { service: 24 * HOUR, password: 12 * HOUR, emergency: HOUR };
/** As many rounds as Cloudflare Workers allow for PBKDF2. */
const ROUNDS = 100_000;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const token = () => hex(crypto.getRandomValues(new Uint8Array(32)));
async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
/** Compare without leaking where two strings differ. */
async function same(a: string, b: string) {
  const [x, y] = await Promise.all([sha("c:" + a), sha("c:" + b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
/** What someone was given, as the session's statement returns it: a JSON list of [site, level]. Anything unexpected gives nothing. */
function granted(json: string | null): Map<number, Level> {
  const out = new Map<number, Level>();
  try {
    for (const pair of JSON.parse(json ?? "[]") as unknown[]) {
      if (Array.isArray(pair) && Number.isSafeInteger(pair[0]) && isLevel(pair[1])) out.set(pair[0] as number, pair[1]);
    }
  } catch { return new Map(); }
  return out;
}

/** A name as it may be shown and stored: no control characters, not too long. */
const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\p{C}/gu, "").trim().slice(0, 80) : "");

async function derive(password: string, salt: Uint8Array, rounds: number) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, iterations: rounds }, key, 256));
}
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `$pbkdf2-sha256$i=${ROUNDS}$${b64(salt)}$${b64(await derive(password, salt, ROUNDS))}`;
}
export async function checkPassword(stored: string, password: string): Promise<boolean> {
  const m = /^\$pbkdf2-sha256\$i=([0-9]{1,7})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored);
  if (!m || +m[1]! > ROUNDS) return false;          // made by something else, or needing more work than a Worker may do
  try { return await same(b64(await derive(password, unb64(m[2]!), +m[1]!)), m[3]!); } catch { return false; }
}

export const USERNAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
export const MIN_PASSWORD = 10;

export interface Access {
  /** The person making this request, or null. `active` is false for requests a page makes by itself, which must not keep a session alive. */
  user(c: Context, active?: boolean): Promise<User | null>;
  /** Which ways of signing in this installation offers now. */
  methods(): Promise<{ service?: string; password: boolean }>;
  /** Checks a posted form came from one of our own pages, opened by this person. */
  ownForm(c: Context, user: User, csrf: unknown): boolean;
  sameOrigin(c: Context): boolean;
  /** Sign in with a username and password. Returns what to tell the person when it fails. */
  signIn(c: Context, username: string, password: string): Promise<string | null>;
  signOut(c: Context): Promise<void>;
  /** /api/signin/start, /api/signin/callback and /api/signin/logout: the steps taken with a sign-in service. */
  routes: Hono;
  accounts(): Promise<{ id: number; username: string; created_at: number }[]>;
  /** Adds an account, or gives an existing one a new password (which ends its sessions). Returns what is wrong, if anything. */
  setAccount(username: string, password: string): Promise<string | null>;
  /** Removes an account and the person it was, with what they were given. Returns what is wrong, if anything. */
  removeAccount(id: number, by: By): Promise<string | null>;
  /** Who is signed in now. */
  people(): Promise<{ sub: string; who: string; method: string; devices: number; seen: number }[]>;
  /** End every session of one person. */
  end(sub: string): Promise<void>;
}

export function accessOf(host: Host): Access {
  const { db, config } = host, o = config.oidc;
  const now = () => host.now();
  const origin = (c: Context) => config.publicUrl ?? new URL(c.req.url).origin;
  const address = (c: Context) => host.caller(c.req.raw, c.env).address;

  const idOf = async (c: Context) => { const t = getCookie(c, SESSION); return t && t.length <= 100 ? sha(`s:${t}`) : null; };
  const find = async (c: Context) => {
    const id = await idOf(c);
    // One statement for the session, the person and everything they were given: no request asks more than this to know who is asking.
    const row = id ? await db.first<Row>(`select s.id, s.sub, s.who, s.method, s.csrf, s.seen, s.exp, p.id as pid, p.admin, p.last_seen as plast,
        (select json_group_array(json_array(a.site_id, a.level)) from access a where a.sub = s.sub) as access,
        ${config.firstAdmin ? "(select 1 from people where admin = 1 limit 1)" : "1"} as anyAdmin
      from sessions s left join people p on p.sub = s.sub where s.id = ?`, [id]) : null;
    if (!row || row.exp <= now() || row.seen + IDLE <= now()) return null;
    // The emergency secret is meant to be set for a short while. Taking it away again ends the sessions it began.
    if (row.method === "emergency" && !config.adminSecret) return null;
    if (row.method === "password" && config.noAccounts) return null;
    return row;
  };
  /** Records someone as a person, with the name they have now. The emergency way in is not a person. */
  const record = (sub: string, who: string): Statement[] => [
    { sql: "insert into people (sub, name, admin, first_seen, last_seen) values (?, ?, 0, ?, ?) on conflict (sub) do update set name = excluded.name, last_seen = excluded.last_seen", params: [sub, who, now(), now()] },
    ...(config.firstAdmin ? claimFirst(sub, who, now()) : []),
  ];
  async function begin(c: Context, sub: string, who: string, method: Method, exp: number) {
    const t = token();
    await db.batch([
      { sql: "delete from sessions where exp <= ? or seen <= ?", params: [now(), now() - IDLE] },
      { sql: "insert into sessions (id, sub, who, method, csrf, began, seen, exp) values (?, ?, ?, ?, ?, ?, ?, ?)", params: [await sha(`s:${t}`), sub, who, method, token(), now(), now(), exp] },
      ...(method === "emergency" ? [] : record(sub, who)),
    ]);
    // Lax, not Strict: after signing in at a service the browser arrives here from another site, and must bring the cookie on the very next page.
    setCookie(c, SESSION, t, { httpOnly: true, sameSite: "Lax", secure: config.secureCookies, path: "/", maxAge: Math.floor(exp - now()) });
  }

  // --- the sign-in service -------------------------------------------------------------------------------
  const issuer = o ? new URL(o.issuer) : null;
  // Unencrypted only for a stand-in service on the same machine, when testing.
  const insecure = !!issuer && issuer.protocol === "http:" && issuer.hostname === "localhost";
  const http = () => ({ [oauth.allowInsecureRequests]: insecure, signal: AbortSignal.timeout(8000) });
  let known: { as: oauth.AuthorizationServer; at: number } | undefined;
  const keys: oauth.JWKSCacheInput = {};
  const service = async () => {
    if (!known || now() - known.at > HOUR) known = { as: await oauth.processDiscoveryResponse(issuer!, await oauth.discoveryRequest(issuer!, http())), at: now() };
    return known.as;
  };
  let logoutKeys: ReturnType<typeof createRemoteJWKSet> | undefined;
  const LOGOUT = "http://schemas.openid.net/event/backchannel-logout";
  const client: oauth.Client = { client_id: o?.clientId ?? "", id_token_signed_response_alg: "RS256" };
  const back = (c: Context) => `${origin(c)}/api/signin/callback`;
  const again = (c: Context, why: string) => c.redirect(`/signin?why=${why}`, 303);
  const flowSig = (v: string) => hmac(config.secret, `o:${v}`);

  const routes = new Hono();
  routes.get("/api/signin/start", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!o) return c.notFound();
    if (!(await host.allowSignIn(address(c)))) return again(c, "busy");
    try {
      const as = await service();
      const verifier = oauth.generateRandomCodeVerifier(), state = oauth.generateRandomState(), nonce = oauth.generateRandomNonce();
      const v = b64(enc.encode(JSON.stringify({ verifier, state, nonce, exp: now() + FLOW_SECONDS })));
      setCookie(c, FLOW, `${v}.${await flowSig(v)}`, { httpOnly: true, sameSite: "Lax", secure: config.secureCookies, path: "/api/signin", maxAge: FLOW_SECONDS });
      const to = new URL(as.authorization_endpoint!);
      for (const [k, x] of Object.entries({
        client_id: client.client_id, redirect_uri: back(c), response_type: "code", scope: "openid profile",
        state, nonce, code_challenge: await oauth.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
      })) to.searchParams.set(k, x);
      return c.redirect(to.toString());
    } catch { return again(c, "down"); }
  });

  routes.get("/api/signin/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!o) return c.notFound();
    let flow: { verifier: string; state: string; nonce: string; exp: number } | null = null;
    const [v, sig] = (getCookie(c, FLOW) ?? "").split(".");
    if (v && sig && (await same(sig, await flowSig(v)))) {
      try { const d = JSON.parse(new TextDecoder().decode(unb64(v))); if (d.exp > now()) flow = d; } catch { /* not ours */ }
    }
    deleteCookie(c, FLOW, { path: "/api/signin" });
    // Nobody here began this sign-in, or it took too long.
    if (!flow) return again(c, "again");
    let as: oauth.AuthorizationServer;
    try { as = await service(); } catch { return again(c, "down"); }
    try {
      const params = oauth.validateAuthResponse(as, client, new URL(c.req.url), flow.state);
      const r = await oauth.authorizationCodeGrantRequest(as, client, oauth.ClientSecretBasic(o.clientSecret), params, back(c), flow.verifier, http());
      const got = await oauth.processAuthorizationCodeResponse(as, client, r, { expectedNonce: flow.nonce, requireIdToken: true });
      await oauth.validateApplicationLevelSignature(as, r, { ...http(), [oauth.jwksCache]: keys });
      const who = oauth.getValidatedIdTokenClaims(got)!;
      // The service may say when the session must end, which is how someone who was removed loses access. It is never extended.
      const ends = who.session_expiry === undefined ? now() + LASTS.service : Number(who.session_expiry);
      const exp = Math.min(ends, now() + LASTS.service);
      if (!(exp > now())) return again(c, "again");
      // A name the service vouches for is preferred to one the person chose for themselves.
      const name = clean(who.record_name) || clean(who.name) || clean(who.sub);
      await begin(c, `service:${who.sub}`, name, "service", exp);
      return c.redirect("/", 303);
    } catch (e) {
      if (e instanceof oauth.AuthorizationResponseError) return again(c, "refused");
      if (e instanceof oauth.ResponseBodyError && e.error === "invalid_grant") return again(c, "again");
      // Which check failed, for the host's log; never the code, the tokens or who it was.
      console.error("sign-in failed:", (e as { code?: string }).code ?? (e as Error).name);
      if (e instanceof oauth.OperationProcessingError && e.code !== oauth.RESPONSE_IS_NOT_CONFORM) return again(c, "again");
      return again(c, "down");
    }
  });

  // The service telling us that someone's access has ended (OpenID Connect Back-Channel Logout). It comes from
  // the service itself, not from a browser: no cookie, no session. The signature is what makes it believable.
  routes.post("/api/signin/logout", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!o) return c.notFound();
    try {
      if (Number(c.req.header("content-length") ?? 0) > 8192) throw new Error("too long");
      const logoutToken = new URLSearchParams((await c.req.text()).slice(0, 8192)).get("logout_token") ?? "";
      const as = await service();
      logoutKeys ??= createRemoteJWKSet(new URL(as.jwks_uri!), { timeoutDuration: 5000 });
      const { payload: p, protectedHeader: h } = await jwtVerify(logoutToken, logoutKeys, {
        issuer: as.issuer, audience: client.client_id, algorithms: ["RS256"], requiredClaims: ["sub", "iat", "exp", "jti"], maxTokenAge: 600, clockTolerance: 60,
      });
      const events = p.events as Record<string, unknown> | undefined;
      // A message of this kind and no other: above all not a sign-in token (those carry a nonce) offered as one.
      if ((h.typ && h.typ.toLowerCase() !== "logout+jwt") || p.nonce !== undefined || !p.sub || typeof events !== "object" || events === null || typeof events[LOGOUT] !== "object") throw new Error("not a sign-out message");
      await db.run("delete from sessions where sub = ?", [`service:${p.sub}`]);
      return c.body(null, 204);
    } catch (e) {
      console.error("sign-out message refused:", (e as { code?: string }).code ?? (e as Error).message);
      return c.json({ error: "invalid_request" }, 400);
    }
  });

  const access: Access = {
    routes,
    async user(c, active = true) {
      const s = await find(c);
      if (!s) return null;
      const user: User = { name: s.who, csrf: s.csrf, sub: s.sub, method: s.method, ends: s.exp, admin: false, access: new Map(), person: null };
      const notes: Statement[] = [];
      // Noted at most once a minute, and only when the person did something.
      if (active && now() - s.seen >= 60) notes.push({ sql: "update sessions set seen = ? where id = ?", params: [now(), s.id] });
      if (s.method === "emergency") {
        // Whoever holds the emergency secret can do everything, and is not on the list of people.
        user.admin = true;
      } else if (s.pid === null || (config.firstAdmin && !s.anyAdmin && s.admin !== 1)) {
        // Signed in before people were recorded, or there is an administrator's place to take: put right now, then read again.
        await db.batch(s.pid === null ? record(s.sub, s.who) : claimFirst(s.sub, s.who, now()));
        const p = await db.first<{ id: number; admin: number }>("select id, admin from people where sub = ?", [s.sub]);
        user.person = p?.id ?? null;
        user.admin = p?.admin === 1;
        user.access = granted(s.access);
      } else {
        user.person = s.pid;
        user.admin = s.admin === 1;
        user.access = granted(s.access);
        if (active && now() - (s.plast ?? 0) >= SEEN_EVERY) notes.push({ sql: "update people set last_seen = ? where id = ?", params: [now(), s.pid] });
      }
      if (notes.length > 0) await db.batch(notes);
      return user;
    },
    async methods() {
      const any = !!config.adminSecret || (!config.noAccounts && !!(await db.first("select 1 from users limit 1")));
      return { service: o?.name, password: any };
    },
    sameOrigin(c) {
      const from = c.req.header("origin");
      if (!from) return c.req.header("sec-fetch-site") === undefined || ["same-origin", "none"].includes(c.req.header("sec-fetch-site")!);
      return from === origin(c) || from === new URL(c.req.url).origin;
    },
    ownForm(c, user, csrf) { return access.sameOrigin(c) && typeof csrf === "string" && csrf.length > 0 && csrf === user.csrf; },
    async signIn(c, username, password) {
      if (!(await host.allowSignIn(address(c)))) return "Too many sign-in attempts. Wait a minute.";
      const name = username.trim().toLowerCase();
      // The emergency way in. The name "admin" cannot be an account while it is set.
      if (config.adminSecret && name === "admin") {
        if (!(await same(password, config.adminSecret))) return "Wrong username or password.";
        await begin(c, "emergency:admin", "admin (emergency access)", "emergency", now() + LASTS.emergency);
        return null;
      }
      if (config.noAccounts) return "Wrong username or password.";
      const u = await db.first<{ id: number; username: string; password_hash: string }>("select id, username, password_hash from users where username = ?", [name]);
      // The work of checking is done even for a name that does not exist, so that the time taken does not give names away.
      const ok = await checkPassword(u?.password_hash ?? "$pbkdf2-sha256$i=100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", password);
      if (!u || !ok) return "Wrong username or password.";
      await begin(c, `password:${u.id}`, u.username, "password", now() + LASTS.password);
      return null;
    },
    async signOut(c) {
      const id = await idOf(c);
      if (id) await db.run("delete from sessions where id = ?", [id]);
      deleteCookie(c, SESSION, { path: "/" });
    },
    accounts: () => db.all("select id, username, created_at from users order by username"),
    async setAccount(username, password) {
      if (config.noAccounts) return "Accounts kept here are switched off on this installation.";
      const name = username.trim().toLowerCase();
      if (!USERNAME.test(name)) return "A username is 1 to 40 lower-case letters, digits, dots, hyphens or underscores, starting with a letter or digit.";
      if (password.length < MIN_PASSWORD) return `A password needs at least ${MIN_PASSWORD} characters.`;
      if (password.length > 200) return "That password is too long.";
      const hash = await hashPassword(password);
      const had = await db.first<{ id: number }>("select id from users where username = ?", [name]);
      await db.run("insert into users (username, password_hash, created_at) values (?, ?, ?) on conflict (username) do update set password_hash = excluded.password_hash", [name, hash, now()]);
      if (had) await db.run("delete from sessions where sub = ?", [`password:${had.id}`]);
      return null;
    },
    async removeAccount(id, by) {
      const sub = `password:${id}`;
      // The last administrator's account stays: without it nobody could put things right from inside.
      if (await db.first(`select 1 from people where sub = ? and admin = 1 and (select count(*) from people where admin = 1) <= 1`, [sub])) return "That account is the only administrator. Make someone else an administrator first.";
      // With the account goes the person: a later account could be given the same number, and must not inherit anything.
      await db.batch([...forget(by, sub, now()), { sql: "delete from sessions where sub = ?", params: [sub] },
        { sql: "delete from users where id = ? and not exists (select 1 from people where sub = ?)", params: [id, sub] }]);
      return null;
    },
    people: () => db.all("select sub, max(who) who, max(method) method, count(*) devices, max(seen) seen from sessions where exp > ? and seen > ? group by sub order by seen desc", [now(), now() - IDLE]),
    async end(sub) { await db.run("delete from sessions where sub = ?", [sub]); },
  };
  return access;
}
