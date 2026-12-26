// A stand-in host for tests: a SQLite database in memory (or in a file, when a test looks at the bytes on disk),
// a clock the test moves, and a caller described by test-only headers.
import { openDb } from "../src/core/sqlite.ts";
import { suppliedLocation, suppliedNetwork } from "../src/core/enrich.ts";
import type { Config, Host } from "../src/core/types.ts";
import type { User } from "../src/core/access.ts";
import type { Level } from "../src/core/people.ts";

export const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
// Addresses come from the ranges reserved for documentation.
export const CLIENT = "198.51.100.23";

export function testHost(opts: { file?: string; config?: Partial<Config>; lookup?: Host["lookup"] } = {}) {
  const db = openDb(opts.file ?? ":memory:");
  let window = 0, counts = new Map<string, number>(), signIns = 0;
  const state = { now: Date.UTC(2026, 5, 15, 13, 30) / 1000, perMinute: 600, signInLimit: 1000 };
  const host: Host = {
    db,
    config: { version: "test", host: "server", secret: "test-secret", secureCookies: false, eventsPerMinute: 600, maxBodyBytes: 65536, ...opts.config },
    caller(req) {
      const country = req.headers.get("x-test-country");
      // What the host knows of the connection, as JSON under the names a payload would use.
      const net = req.headers.get("x-test-network");
      return {
        address: req.headers.get("x-test-ip") ?? CLIENT,
        location: country ? suppliedLocation(country, req.headers.get("x-test-region") ?? "", req.headers.get("x-test-city") ?? "") : null,
        network: net ? suppliedNetwork(JSON.parse(net)) : null,
      };
    },
    async allowEvent(address) {
      const w = Math.floor(state.now / 60);
      if (w !== window) { window = w; counts = new Map(); }
      const n = (counts.get(address) ?? 0) + 1;
      counts.set(address, n);
      return n <= state.perMinute;
    },
    async allowSignIn() { return ++signIns <= state.signInLimit; },
    lookup: opts.lookup,
    now: () => state.now,
  };
  return { host, db, state };
}

/** Someone signed in, as the pages are handed them: an administrator unless given sites instead. */
export function someone(name = "admin", given?: Record<number, Level>): User {
  return { name, csrf: "token-123", sub: given ? `service:${name}` : "emergency:admin", method: given ? "service" : "emergency", ends: 0, admin: !given, access: new Map(Object.entries(given ?? {}).map(([id, level]) => [Number(id), level])), person: null };
}
