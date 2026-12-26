// Sites and their settings.
import { bytes, type Db, type Settings, type Site } from "./types.ts";
import { validTimezone } from "./time.ts";

export const defaultSettings = (): Settings => ({
  collect: { referrer: true, user_agent: true, screen: true, language: true, utm: true, props: true, identify: false, performance: true, location: "country" },
  ip_mode: "full", ignore_ips: [], trusted_sources: [], keep_query: [],
});

const INTERVAL = /^(day|week|month|[1-9][0-9]{0,2}d)$/;
export const validSaltInterval = (v: string) => INTERVAL.test(v);

/** Why a site cannot be saved as it is, or null when it can. */
export function siteProblem(s: Pick<Site, "name" | "timezone" | "saltInterval" | "settings">): string | null {
  if (!s.name.trim()) return "site name is required";
  if (!validTimezone(s.timezone)) return `unknown timezone "${s.timezone}"`;
  if (!validSaltInterval(s.saltInterval)) return `salt interval "${s.saltInterval}": want day, week, month or <n>d`;
  if (!["none", "country", "region", "city"].includes(s.settings.collect.location)) return `location "${s.settings.collect.location}": want none, country, region or city`;
  if (!["full", "masked"].includes(s.settings.ip_mode)) return `ip mode "${s.settings.ip_mode}": want full or masked`;
  return null;
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const sha256 = async (s: string | Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", typeof s === "string" ? new TextEncoder().encode(s) : (s as Uint8Array<ArrayBuffer>)));

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export async function checkIngestKey(site: Site, key: string): Promise<boolean> {
  if (!key || !site.ingestKeyHash || site.ingestKeyHash.length === 0) return false;
  return equalBytes(await sha256(key), site.ingestKeyHash);
}

interface Row { id: number; public_id: string; name: string; domains: string; timezone: string; salt_interval: string; settings: string; ingest_key_hash: unknown; created_at: number }
const COLUMNS = "id, public_id, name, domains, timezone, salt_interval, settings, ingest_key_hash, created_at";

function fromRow(r: Row): Site {
  const d = defaultSettings();
  let saved: Partial<Settings> = {}, domains: string[] = [];
  try { saved = JSON.parse(r.settings) ?? {}; } catch { /* keep the defaults */ }
  try { domains = JSON.parse(r.domains) ?? []; } catch { /* none */ }
  return {
    id: r.id, publicId: r.public_id, name: r.name, domains, timezone: r.timezone, saltInterval: r.salt_interval, createdAt: r.created_at,
    ingestKeyHash: r.ingest_key_hash == null ? null : bytes(r.ingest_key_hash),
    settings: {
      collect: { ...d.collect, ...(saved.collect ?? {}) },
      ip_mode: saved.ip_mode ?? d.ip_mode,
      ignore_ips: saved.ignore_ips ?? [], trusted_sources: saved.trusted_sources ?? [], keep_query: saved.keep_query ?? [],
    },
  };
}

export interface Sites {
  list(): Promise<Site[]>;
  byId(id: number): Promise<Site | null>;
  /** Asked for every event, so answers are remembered for a short while: a change to a site can take half a minute to reach every part of the service. */
  byPublicId(publicId: string): Promise<Site | null>;
  create(s: { name: string; domains?: string[]; timezone: string; saltInterval?: string; settings?: Settings; publicId?: string }): Promise<Site>;
  update(s: Site): Promise<void>;
  /** Makes a new ingest key, cancels the old one, and returns the new one. Only its fingerprint is kept, so it cannot be shown again. */
  newIngestKey(id: number): Promise<string>;
  removeIngestKey(id: number): Promise<void>;
}

const REMEMBER_SECONDS = 30;

export function sitesOf(db: Db, now: () => number): Sites {
  const cache = new Map<string, { site: Site | null; at: number }>();
  const forget = () => cache.clear();
  return {
    async list() { return (await db.all<Row>(`select ${COLUMNS} from sites order by id`)).map(fromRow); },
    async byId(id) { const r = await db.first<Row>(`select ${COLUMNS} from sites where id = ?`, [id]); return r && fromRow(r); },
    async byPublicId(publicId) {
      const hit = cache.get(publicId);
      if (hit && now() - hit.at < REMEMBER_SECONDS) return hit.site;
      const r = await db.first<Row>(`select ${COLUMNS} from sites where public_id = ?`, [publicId]);
      const site = r && fromRow(r);
      if (cache.size > 1000) cache.clear();
      cache.set(publicId, { site, at: now() });
      return site;
    },
    async create(s) {
      const site: Site = {
        id: 0, publicId: s.publicId ?? crypto.randomUUID(), name: s.name.trim(), domains: s.domains ?? [], timezone: s.timezone,
        saltInterval: s.saltInterval ?? "day", settings: s.settings ?? defaultSettings(), ingestKeyHash: null, createdAt: now(),
      };
      const problem = siteProblem(site);
      if (problem) throw new Error(problem);
      const r = await db.run("insert into sites (public_id, name, domains, timezone, salt_interval, settings, created_at) values (?, ?, ?, ?, ?, ?, ?)",
        [site.publicId, site.name, JSON.stringify(site.domains), site.timezone, site.saltInterval, JSON.stringify(site.settings), site.createdAt]);
      site.id = r.lastId;
      forget();
      return site;
    },
    async update(s) {
      const problem = siteProblem(s);
      if (problem) throw new Error(problem);
      await db.run("update sites set name = ?, domains = ?, timezone = ?, salt_interval = ?, settings = ? where id = ?",
        [s.name.trim(), JSON.stringify(s.domains), s.timezone, s.saltInterval, JSON.stringify(s.settings), s.id]);
      forget();
    },
    async newIngestKey(id) {
      const key = "gw_" + hex(random(24));
      await db.run("update sites set ingest_key_hash = ? where id = ?", [await sha256(key), id]);
      forget();
      return key;
    },
    async removeIngestKey(id) { await db.run("update sites set ingest_key_hash = null where id = ? ", [id]); forget(); },
  };
}
