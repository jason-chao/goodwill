// Who may see what. Everyone who signs in is a person; a person is an administrator, who sees and changes
// everything, or has been given some sites, each as a viewer (its figures) or a manager (its settings too).
// Someone given nothing sees nothing. Every change is written down in the same step that makes it.
import type { Db, Param, Statement } from "./types.ts";

export const LEVELS = ["viewer", "manager"] as const;
export type Level = (typeof LEVELS)[number];
/** What someone is to one site. */
export type Standing = "admin" | Level;
export const isLevel = (v: unknown): v is Level => v === "viewer" || v === "manager";

/** As much of the signed-in person as deciding takes. */
export interface Holder { admin: boolean; access: ReadonlyMap<number, Level> }

/**
 * The one place that decides what a person is to a site: null means the site does not exist for them.
 * What it is given was read from the database for this request, so a change applies to the next one.
 */
export function levelOf(user: Holder | null | undefined, siteId: number): Standing | null {
  if (!user) return null;
  if (user.admin === true) return "admin";
  const level = user.access.get(siteId);
  return isLevel(level) ? level : null;
}
const RANK: Record<Standing, number> = { viewer: 1, manager: 2, admin: 3 };
/** Whether what someone is to a site is enough for something that needs `need`. */
export const atLeast = (have: Standing | null, need: Standing): boolean => have !== null && RANK[have] >= RANK[need];

export interface Person { id: number; sub: string; name: string; admin: boolean; firstSeen: number; lastSeen: number; access: Map<number, Level> }
export interface Change { at: number; byName: string; name: string; what: string }
/** Whoever makes a change, for the log. */
export interface By { sub: string; name: string }

/** The words the log uses when someone became an administrator without being made one by somebody else. */
export const FIRST = "administrator (first to sign in)";
const LOG = "insert into access_log (at, by_sub, by_name, sub, name, what)";
// True while removing or demoting this person leaves an administrator. The emergency way in is not a person and does not count.
const SPARE = "(admin = 0 or (select count(*) from people where admin = 1) > 1)";

/**
 * Makes sub an administrator if nobody is one, and writes that down. Safe when two arrive together: the
 * first statement changes a row for one of them only, and the second writes only for whoever it changed.
 */
export function claimFirst(sub: string, name: string, at: number): Statement[] {
  return [
    { sql: "update people set admin = 1 where sub = ? and not exists (select 1 from people where admin = 1)", params: [sub] },
    {
      // Not for someone who is an administrator because another made them one, or whose claim is already written down.
      sql: `${LOG} select ?, ?, '', ?, ?, ? where exists (select 1 from people where sub = ? and admin = 1)
        and not exists (select 1 from access_log l where l.sub = ? and l.what in ('administrator', ?)
          and l.id > coalesce((select max(id) from access_log where sub = ? and what in ('no longer administrator', 'removed')), 0))`,
      params: [at, sub, sub, name, FIRST, sub, sub, FIRST, sub],
    },
  ];
}

/** Forgets a person: what they were given, their sessions and their row, with a line in the log. Does nothing to the last administrator. */
export function forget(by: By, sub: string, at: number): Statement[] {
  const allowed = `exists (select 1 from people where sub = ? and ${SPARE})`;
  return [
    { sql: `${LOG} select ?, ?, ?, sub, name, 'removed' from people where sub = ? and ${SPARE}`, params: [at, by.sub, by.name, sub] },
    { sql: `delete from access where sub = ? and ${allowed}`, params: [sub, sub] },
    { sql: `delete from sessions where sub = ? and ${allowed}`, params: [sub, sub] },
    { sql: `delete from people where sub = ? and ${SPARE}`, params: [sub] },
  ];
}

export interface People {
  list(): Promise<Person[]>;
  byId(id: number): Promise<Person | null>;
  /** The latest changes, newest first: all of them, or those about one person. */
  changes(limit: number, sub?: string): Promise<Change[]>;
  /**
   * Makes a person an administrator or not, and sets what they are to each site named in `levels` (null for
   * nothing). `names` gives the sites that exist, by id. Returns what to tell whoever asked when it cannot be done.
   */
  save(by: By, person: Person, admin: boolean, levels: Map<number, Level | null>, names: Map<number, string>): Promise<string | null>;
  /** Sets what several people are to one site. */
  saveSite(by: By, siteId: number, siteName: string, levels: Map<number, Level | null>): Promise<void>;
  remove(by: By, person: Person): Promise<string | null>;
}

interface Row { id: number; sub: string; name: string; admin: number; first_seen: number; last_seen: number }
const COLUMNS = "id, sub, name, admin, first_seen, last_seen";
const fromRow = (r: Row): Person => ({ id: r.id, sub: r.sub, name: r.name, admin: r.admin === 1, firstSeen: r.first_seen, lastSeen: r.last_seen, access: new Map() });

export function peopleOf(db: Db, now: () => number): People {
  const administrators = async () => (await db.first<{ n: number }>("select count(*) as n from people where admin = 1"))?.n ?? 0;

  /** The statements that take one person from what they are to a site to what they should be, with the line for the log. */
  function setLevel(by: By, person: Person, siteId: number, siteName: string, to: Level | null): Statement[] {
    const from = person.access.get(siteId) ?? null;
    if (from === to) return [];
    const what = from === null ? `${to} of ${siteName}` : to === null ? `no longer ${from} of ${siteName}` : `no longer ${from} of ${siteName}, ${to}`;
    const change: Statement = to === null
      ? { sql: "delete from access where sub = ? and site_id = ?", params: [person.sub, siteId] }
      // Only for a person and a site that are still there when this runs.
      : { sql: `insert into access (sub, site_id, level) select ?, ?, ? where exists (select 1 from people where sub = ?) and exists (select 1 from sites where id = ?)
          on conflict (sub, site_id) do update set level = excluded.level`, params: [person.sub, siteId, to, person.sub, siteId] };
    return [change, { sql: `${LOG} values (?, ?, ?, ?, ?, ?)`, params: [now(), by.sub, by.name, person.sub, person.name, what] }];
  }

  const people: People = {
    async list() {
      const all = (await db.all<Row>(`select ${COLUMNS} from people order by admin desc, name collate nocase, id`)).map(fromRow);
      const bySub = new Map(all.map((p) => [p.sub, p]));
      for (const a of await db.all<{ sub: string; site_id: number; level: string }>("select sub, site_id, level from access")) {
        if (isLevel(a.level)) bySub.get(a.sub)?.access.set(a.site_id, a.level);
      }
      return all;
    },
    async byId(id) {
      const r = await db.first<Row>(`select ${COLUMNS} from people where id = ?`, [id]);
      if (!r) return null;
      const person = fromRow(r);
      for (const a of await db.all<{ site_id: number; level: string }>("select site_id, level from access where sub = ?", [r.sub])) if (isLevel(a.level)) person.access.set(a.site_id, a.level);
      return person;
    },
    async changes(limit, sub) {
      const params: Param[] = sub === undefined ? [limit] : [sub, limit];
      return db.all<Change>(`select at, by_name as byName, name, what from access_log ${sub === undefined ? "" : "where sub = ?"} order by id desc limit ?`, params);
    },
    async save(by, person, admin, levels, names) {
      const out: Statement[] = [];
      if (admin && !person.admin) {
        out.push({ sql: "update people set admin = 1 where id = ?", params: [person.id] },
          { sql: `${LOG} values (?, ?, ?, ?, ?, 'administrator')`, params: [now(), by.sub, by.name, person.sub, person.name] });
      } else if (!admin && person.admin) {
        if ((await administrators()) <= 1) return `${person.name} is the only administrator. Make someone else an administrator first.`;
        // Checked again as it is done, in case another administrator is being demoted at the same moment.
        out.push({ sql: `update people set admin = 0 where id = ? and ${SPARE}`, params: [person.id] },
          { sql: `${LOG} select ?, ?, ?, ?, ?, 'no longer administrator' where (select admin from people where id = ?) = 0`, params: [now(), by.sub, by.name, person.sub, person.name, person.id] });
      }
      for (const [siteId, to] of levels) {
        const name = names.get(siteId);
        if (name !== undefined) out.push(...setLevel(by, person, siteId, name, to));
      }
      if (out.length > 0) await db.batch(out);
      return null;
    },
    async saveSite(by, siteId, siteName, levels) {
      const out: Statement[] = [];
      for (const person of await people.list()) {
        // An administrator already sees every site; there is nothing to give or take away.
        if (person.admin || !levels.has(person.id)) continue;
        out.push(...setLevel(by, person, siteId, siteName, levels.get(person.id)!));
      }
      if (out.length > 0) await db.batch(out);
    },
    async remove(by, person) {
      if (person.admin && (await administrators()) <= 1) return `${person.name} is the only administrator. Make someone else an administrator first.`;
      await db.batch(forget(by, person.sub, now()));
      return null;
    },
  };
  return people;
}
