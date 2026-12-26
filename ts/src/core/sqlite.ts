// A SQLite file as the database: used by the server entry and by the tests. Never part of the Cloudflare build.
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import type { Db } from "./types.ts";

export const SCHEMA_FILE = new URL("../../schema.sql", import.meta.url);

export function openDb(file: string): Db & { close(): void; raw: Database.Database } {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("synchronous = NORMAL");
  d.pragma("foreign_keys = ON");
  d.pragma("busy_timeout = 5000");
  d.exec(readFileSync(SCHEMA_FILE, "utf8"));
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
