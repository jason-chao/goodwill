// The program is written against these small interfaces, so the same code runs on Cloudflare Workers
// (D1) and on an ordinary server (a SQLite file). Only worker.ts and node.ts know which one it is.

export type Param = string | number | null | Uint8Array;
export interface Statement { sql: string; params?: Param[] }

export interface Db {
  all<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T | null>;
  run(sql: string, params?: Param[]): Promise<{ changes: number; lastId: number }>;
  /** All of the statements or none of them. */
  batch(statements: Statement[]): Promise<void>;
}

/** A binary column as the database returned it: D1 gives a list of numbers, a SQLite file gives a Buffer. */
export function bytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  return new Uint8Array();
}

export interface Collect {
  referrer: boolean; user_agent: boolean; screen: boolean; language: boolean; utm: boolean; props: boolean;
  identify: boolean; performance: boolean;
  location: "none" | "country" | "region" | "city";
}
export interface Settings {
  collect: Collect;
  /** "full": address and user agent are hashed. "masked": only a shortened address is hashed. */
  ip_mode: "full" | "masked";
  /** Addresses or ranges whose events are discarded. */
  ignore_ips: string[];
  /** Addresses or ranges of your own servers, which may send events for visitors without an ingest key. */
  trusted_sources: string[];
  /** Query-string keys kept as part of the page path. */
  keep_query: string[];
}
export interface Site {
  id: number; publicId: string; name: string; domains: string[]; timezone: string; saltInterval: string;
  settings: Settings; ingestKeyHash: Uint8Array | null; createdAt: number;
}

/** The same numbers as the Go edition, so that data can move between the two. */
export const KIND = { pageview: 1, custom: 2, performance: 3, identify: 4 } as const;

export interface Location { country: string; region: string; city: string }

/**
 * What the host, or a trusted sender, knows about a visitor's connection besides where it is. Each part
 * stands alone: "" (null for the number) where it is not known.
 */
export interface Network {
  /** The visitor's timezone as an IANA name, e.g. "Europe/London". */
  tz: string;
  /** The number of the network the visitor connects through (its autonomous system number). */
  asn: number | null;
  /** That network's name. */
  network: string;
  /** "HTTP/1.1", "HTTP/2" or "HTTP/3". */
  http: string;
  /** "TLSv1.2" or "TLSv1.3". */
  tls: string;
  /** The host's data centre that took the request, as three capital letters. */
  colo: string;
}

/** What the host (Worker or server) tells the program about itself. */
export interface Config {
  version: string;
  /** "cloudflare" or "server": shown on the set-up page. */
  host: "cloudflare" | "server";
  /** Signs the short-lived cookie used while someone is away at the sign-in service. */
  secret: string;
  secureCookies: boolean;
  /** The address people use for this installation, e.g. https://stats.example.com. Worked out from the request when absent. */
  publicUrl?: string;
  /** An emergency way in: with this set, "admin" can sign in with it as the password. */
  adminSecret?: string;
  /** While nobody is an administrator, the next person to sign in becomes one. Off unless asked for. */
  firstAdmin?: boolean;
  /** Switches off accounts kept here (username and password), for an installation where a sign-in service is the only way in. */
  noAccounts?: boolean;
  oidc?: { issuer: string; clientId: string; clientSecret: string; name: string };
  /** Events per minute accepted from one address that is not a trusted sender. 0 for no limit. */
  eventsPerMinute: number;
  maxBodyBytes: number;
  /** Credit line for the location data in use, shown where location data is shown. */
  locationCredit?: { text: string; url: string };
}

/** What one request tells the program about who is calling. */
export interface Caller {
  /** The caller's address, or "" when the host cannot tell. */
  address: string;
  /** Where the host says the caller is, when it knows (Cloudflare does; a server may be told by a header). */
  location?: Location | null;
  /** What the host says about the caller's connection, when it knows. */
  network?: Network | null;
}

export interface Host {
  db: Db;
  config: Config;
  caller(req: Request, extra?: unknown): Caller;
  /** Count one more event from this address; false when it has sent too many this minute. */
  allowEvent(address: string): Promise<boolean>;
  /** Count one more sign-in attempt from this address; false when there have been too many. */
  allowSignIn(address: string): Promise<boolean>;
  /** Look an address up in a location database, where the host has one. Never on Cloudflare. */
  lookup?(address: string): Location | null;
  now(): number;
}
