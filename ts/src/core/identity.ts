// Turns a request into a visitor hash and a visit id, without keeping the address or user agent it came from.
//
// A visitor hash is an HMAC of the address and user agent under a random salt kept per site. The salt is
// replaced at the end of each interval (a day unless the site says otherwise) by overwriting the old one,
// so hashes from an earlier interval cannot be worked out again or linked to later ones.
//
// Nothing here is kept in memory between requests except a copy of the current salt: on Cloudflare a
// request may be answered by any of many short-lived copies of the program, so visits in progress live
// in the database (the visits table).
import { bytes, type Db, type Site, type Statement } from "./types.ts";
import { formatAddr, maskAddr, type Addr } from "./net.ts";
import { addDays, isoDate, local, zoned } from "./time.ts";
import { equalBytes } from "./sites.ts";

/** How long a visitor can do nothing before their next event starts a new visit. */
export const VISIT_TIMEOUT = 30 * 60;

export interface Period { id: string; start: number; end: number }

/**
 * The interval containing unix second ts, in the timezone tz. "<n>d" intervals are counted in whole local
 * days from 1 January 1970, so their boundaries do not depend on when the site was created.
 */
export function period(interval: string, ts: number, tz: string): Period {
  const { y, m, d, weekday } = local(ts, tz);
  const span = (back: number, days: number): Period => {
    const from = addDays(y, m, d, -back);
    return { id: `${interval}:${isoDate(from)}`, start: zoned(from.y, from.m, from.d, 0, tz), end: zoned(from.y, from.m, from.d + days, 0, tz) };
  };
  if (interval === "week") return span((weekday + 6) % 7, 7);           // weeks start on Monday
  if (interval === "month") return { id: `${interval}:${isoDate({ y, m, d: 1 })}`, start: zoned(y, m, 1, 0, tz), end: zoned(y, m + 1, 1, 0, tz) };
  const n = /^[1-9][0-9]*d$/.test(interval) ? parseInt(interval, 10) : 1;
  const dayNo = Date.UTC(y, m - 1, d) / 86_400_000;                     // the calendar date's number, whatever the clocks did
  return span(dayNo % n, n);
}

interface Salt { value: Uint8Array; start: number; end: number }
interface SaltRow { salt: unknown; interval: string; period: string }

export interface Identified { visitor: Uint8Array; visit: Uint8Array; newVisit: boolean }
export const BEFORE_SALT = "before-salt";

export interface Identity {
  /**
   * The visitor hash and visit for one event. `now` decides which salt is current; ts is when the event
   * happened, which differs only for an earlier event passed on by a trusted sender. Those are refused
   * (BEFORE_SALT) when they are from before the current salt: the salt that would have hashed them is gone.
   *
   * An id given through identify() is deliberately not part of the hash: signing in must not turn one visitor into two.
   */
  identify(site: Site, addr: Addr | null, userAgent: string, ts: number, now: number, seen: Seen): Promise<Identified | typeof BEFORE_SALT>;
  /** The statements that record when each visitor in `seen` was last active. */
  finish(seen: Seen): Statement[];
  /** Forget visits that can no longer continue. */
  evict(now: number): Promise<void>;
}

/** The visits met while handling one request, so that a batch asks the database once per visitor, not once per event. */
export type Seen = Map<string, { site: number; visitor: Uint8Array; visit: Uint8Array; last: number; dirty: boolean }>;
export const newSeen = (): Seen => new Map();

const text = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export function identityOf(db: Db): Identity {
  const salts = new Map<number, Salt>();

  async function salt(site: Site, now: number): Promise<Salt> {
    const held = salts.get(site.id);
    if (held && now >= held.start && now < held.end) return held;
    const read = () => db.first<SaltRow>("select salt, interval, period from salts where site_id = ?", [site.id]);
    let row = await read();
    // A change to the site's interval takes effect at the next boundary of the interval the current salt was made under.
    let p = row ? period(row.interval, now, site.timezone) : null;
    if (!row || p!.id !== row.period) {
      p = period(site.saltInterval, now, site.timezone);
      // Several copies of the program may notice at the same moment that the salt is out of date. Only the
      // first to write wins; the others find the period already current, change nothing, and read the winner's salt.
      await db.batch([
        {
          sql: `insert into salts (site_id, salt, interval, period, rotated_at) values (?, ?, ?, ?, ?)
            on conflict (site_id) do update set salt = excluded.salt, interval = excluded.interval, period = excluded.period, rotated_at = excluded.rotated_at
            where salts.period <> excluded.period or salts.interval <> excluded.interval`,
          params: [site.id, crypto.getRandomValues(new Uint8Array(32)), site.saltInterval, p.id, now],
        },
        // Visits hashed under the old salt can never be continued.
        { sql: "delete from visits where site_id = ? and last_ts < ?", params: [site.id, p.start] },
      ]);
      row = await read();
      if (!row) throw new Error("salt could not be stored");
      p = period(row.interval, now, site.timezone);
    }
    const s = { value: bytes(row.salt), start: p!.start, end: p!.end };
    salts.set(site.id, s);
    return s;
  }

  return {
    async identify(site, addr, userAgent, ts, now, seen) {
      const s = await salt(site, now);
      if (ts < s.start) return BEFORE_SALT;
      const who = addr ? (site.settings.ip_mode === "masked" ? formatAddr(maskAddr(addr)) : `${formatAddr(addr)}\0${userAgent}`) : `invalid IP\0${userAgent}`;
      const key = await crypto.subtle.importKey("raw", s.value as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const visitor = new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(`${site.id}\0${who}`))).slice(0, 8);

      const k = `${site.id}:${hex(visitor)}`, known = seen.get(k);
      if (known && Math.abs(ts - known.last) <= VISIT_TIMEOUT) {
        if (ts > known.last) { known.last = ts; known.dirty = true; }
        return { visitor, visit: known.visit, newVisit: false };
      }
      // One statement both reads and writes, so two events arriving together for a new visitor cannot start two visits.
      const offered = crypto.getRandomValues(new Uint8Array(8));
      const row = await db.first<{ visit: unknown; last_ts: number }>(
        `insert into visits (site_id, visitor, visit, last_ts) values (?, ?, ?, ?)
         on conflict (site_id, visitor) do update set
           visit   = case when abs(excluded.last_ts - visits.last_ts) > ${VISIT_TIMEOUT} then excluded.visit else visits.visit end,
           last_ts = case when abs(excluded.last_ts - visits.last_ts) > ${VISIT_TIMEOUT} then excluded.last_ts else max(visits.last_ts, excluded.last_ts) end
         returning visit, last_ts`, [site.id, visitor, offered, ts]);
      const visit = row ? bytes(row.visit) : offered;
      seen.set(k, { site: site.id, visitor, visit, last: row?.last_ts ?? ts, dirty: false });
      return { visitor, visit, newVisit: equalBytes(visit, offered) };
    },
    finish(seen) {
      const out: Statement[] = [];
      for (const v of seen.values()) {
        if (v.dirty) out.push({ sql: "update visits set last_ts = max(last_ts, ?) where site_id = ? and visitor = ? and visit = ?", params: [v.last, v.site, v.visitor, v.visit] });
      }
      return out;
    },
    async evict(now) { await db.run("delete from visits where last_ts < ?", [now - VISIT_TIMEOUT]); },
  };
}
