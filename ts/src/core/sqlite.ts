// A SQLite file as the database: used by the server entry and by the tests. Never part of the Cloudflare build.
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import type { Db } from "./types.ts";

export const SCHEMA_FILE = new URL("../../schema.sql", import.meta.url);

/**
 * Adds the columns that schema.sql gives a table and an older database file lacks. "create table if not
 * exists" leaves an existing table as it is, so without this an upgrade would need a step by hand.
 * Only ever adds: a column the schema no longer names is left alone, and so is all the data.
 */
export function addMissingColumns(d: Database.Database, schema: string): string[] {
  // A copy of the schema in memory says what each table should have.
  const want = new Database(":memory:");
  const added: string[] = [];
  try {
    want.exec(schema);
    const name = (s: string) => '"' + s.replace(/"/g, '""') + '"';
    type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
    for (const t of want.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as { name: string }[]) {
      const have = new Set((d.prepare(`pragma table_info(${name(t.name)})`).all() as Column[]).map((c) => c.name));
      if (have.size === 0) continue;
      for (const c of want.prepare(`pragma table_info(${name(t.name)})`).all() as Column[]) {
        if (have.has(c.name)) continue;
        // A column can be added to a table with rows in it only if it may be empty or has a value to start with.
        if (c.pk || (c.notnull && c.dflt_value == null)) throw new Error(`cannot add column ${t.name}.${c.name} to an existing database`);
        d.exec(`alter table ${name(t.name)} add column ${name(c.name)} ${c.type}${c.notnull ? " not null" : ""}${c.dflt_value != null ? ` default ${c.dflt_value}` : ""}`);
        added.push(`${t.name}.${c.name}`);
      }
    }
  } finally { want.close(); }
  return added;
}

export function openDb(file: string): Db & { close(): void; raw: Database.Database } {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("synchronous = NORMAL");
  d.pragma("foreign_keys = ON");
  d.pragma("busy_timeout = 5000");
  const schema = readFileSync(SCHEMA_FILE, "utf8");
  d.exec(schema);
  const added = addMissingColumns(d, schema);
  if (added.length > 0) console.log(`database upgraded: added ${added.join(", ")}`);
  const many = d.transaction((list: { sql: string; params?: unknown[] }[]) => { for (const s of list) d.prepare(s.sql).run(...(s.params ?? [])); });
  return {
    raw: d,
    async all(sql, params = []) { return d.prepare(sql).all(...params) as never; },
    async first(sql, params = []) { return (d.prepare(sql).get(...params) ?? null) as never; },
    async run(sql, params = []) { const r = d.prepare(sql).run(...params); return { changes: r.changes, lastId: Number(r.lastInsertRowid) }; },
    async batch(list) { many(list); },
    close() { d.close(); },
  };
}
