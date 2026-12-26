import { describe, expect, it, vi } from "vitest";
import { contains, formatAddr, maskAddr, parseAddr, parsePrefixes } from "../src/core/net.ts";
import { addDays, dayKey, local, validTimezone, zoned } from "../src/core/time.ts";
import { BEFORE_SALT, identityOf, newSeen, period, VISIT_TIMEOUT } from "../src/core/identity.ts";
import { checkIngestKey, defaultSettings, sitesOf } from "../src/core/sites.ts";
import { checkPassword, hashPassword } from "../src/core/access.ts";
import { openDb } from "../src/core/sqlite.ts";
import { bytes, KIND } from "../src/core/types.ts";
import { VERSION } from "../src/version.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const at = (tz: string, s: string) => { const [d, t] = s.split(" "), [y, m, day] = d!.split("-").map(Number), [h, min] = t!.split(":").map(Number); return zoned(y!, m!, day!, h!, tz) + min! * 60; };

describe("event kinds", () => {
  it("are numbered as the shared cases say", () => {
    expect(KIND).toEqual(JSON.parse(readFileSync(new URL("../../spec/kinds.json", import.meta.url), "utf8")).kinds);
  });
});

describe("version", () => {
  it("is the same in the program as in package.json", () => {
    expect(VERSION).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  });
});

describe("addresses", () => {
  it("writes every address one way", () => {
    for (const [given, want] of [
      ["198.51.100.23", "198.51.100.23"], ["::ffff:198.51.100.23", "198.51.100.23"], ["2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
      ["2001:db8:0:1:0:0:0:1", "2001:db8:0:1::1"], ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"], ["::", "::"], ["::1", "::1"], ["2001:db8::", "2001:db8::"],
      ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2:3:4:5:6"], ["fe80::1%eth0", "fe80::1"], ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ]) expect(formatAddr(parseAddr(given!)!), given).toBe(want);
  });
  it("refuses what is not an address", () => {
    for (const bad of ["", "example.com", "1.2.3", "1.2.3.256", "01.2.3.4", "1:2:3:4:5:6:7", "1::2::3", "12345::", "1.2.3.4.5", "::g"]) expect(parseAddr(bad), bad).toBeNull();
  });
  it("masks and matches ranges", () => {
    expect(formatAddr(maskAddr(parseAddr("198.51.100.23")!))).toBe("198.51.100.0");
    expect(formatAddr(maskAddr(parseAddr("2001:db8:aaaa:bbbb:cccc::1")!))).toBe("2001:db8:aaaa::");
    const list = parsePrefixes(["192.0.2.10", "203.0.113.0/24", "2001:db8::/32", "nonsense", "10.0.0.0/99"]);
    expect(list.length).toBe(3);
    expect(contains(list, parseAddr("192.0.2.10"))).toBe(true);
    expect(contains(list, parseAddr("192.0.2.11"))).toBe(false);
    expect(contains(list, parseAddr("203.0.113.200"))).toBe(true);
    expect(contains(list, parseAddr("2001:db8:1::5"))).toBe(true);
    expect(contains(list, parseAddr("2001:db9::5"))).toBe(false);
    expect(contains(list, null)).toBe(false);
  });
});

describe("local time", () => {
  it("follows the site's clocks", () => {
    expect(validTimezone("Europe/London")).toBe(true);
    expect(validTimezone("Mars/Olympus")).toBe(false);
    // 13:30 UTC on 15 June is 14:30 in London (summer time).
    const l = local(Date.UTC(2026, 5, 15, 13, 30) / 1000, "Europe/London");
    expect([dayKey(l), l.hour, l.minute, l.weekday]).toEqual([20260615, 14, 30, 1]);
    expect(zoned(2026, 6, 15, 0, "Europe/London")).toBe(Date.UTC(2026, 5, 14, 23) / 1000);
    expect(zoned(2026, 1, 15, 0, "Europe/London")).toBe(Date.UTC(2026, 0, 15) / 1000);
    // The day the clocks go forward has 23 hours, the day they go back has 25.
    expect(zoned(2026, 3, 30, 0, "Europe/London") - zoned(2026, 3, 29, 0, "Europe/London")).toBe(23 * 3600);
    expect(zoned(2026, 10, 26, 0, "Europe/London") - zoned(2026, 10, 25, 0, "Europe/London")).toBe(25 * 3600);
    expect(zoned(2026, 12, 32, 0, "UTC")).toBe(Date.UTC(2027, 0, 1) / 1000);
    expect(addDays(2026, 3, 1, -1)).toEqual({ y: 2026, m: 2, d: 28 });
  });
});

describe("salt intervals", () => {
  // The same cases as the Go edition: the first and last moments of one interval, and the first moment of the next.
  const tz = "America/New_York";
  for (const [interval, first, last, next] of [
    ["day", "2026-03-10 00:05", "2026-03-10 23:55", "2026-03-11 00:01"],
    ["day", "2026-03-08 00:30", "2026-03-08 23:30", "2026-03-09 00:00"],     // the clocks go forward this day
    ["week", "2026-03-09 00:00", "2026-03-15 23:59", "2026-03-16 00:00"],
    ["month", "2026-01-01 00:00", "2026-01-31 23:59", "2026-02-01 00:00"],
    ["3d", "2026-03-08 00:00", "2026-03-10 23:59", "2026-03-11 00:00"],
  ] as const) {
    it(`${interval} from ${first}`, () => {
      const a = period(interval, at(tz, first), tz), b = period(interval, at(tz, last), tz), c = period(interval, at(tz, next), tz);
      expect(b.id).toBe(a.id);
      expect(c.id).not.toBe(a.id);
      expect(a.start).toBeLessThanOrEqual(at(tz, first));
      expect(a.end).toBeGreaterThan(at(tz, last));
      expect(a.end).toBeLessThanOrEqual(at(tz, next));
      expect(c.start).toBe(a.end);
    });
  }
});

describe("visitors and visits", async () => {
  const setup = async () => {
    const db = openDb(":memory:");
    let clock = at("Europe/London", "2026-06-15 12:00");
    const sites = sitesOf(db, () => clock);
    const site = await sites.create({ name: "Test", timezone: "Europe/London" });
    return { db, sites, site, id: identityOf(db), now: () => clock, tick: (s: number) => { clock += s; } };
  };
  const ua = "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0", addr = parseAddr("198.51.100.23")!;
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

  it("gives one visitor one hash and one visit, and a new visit after half an hour", async () => {
    const e = await setup();
    const a = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    if (a === BEFORE_SALT) throw new Error("refused");
    expect(a.visitor.length).toBe(8); expect(a.newVisit).toBe(true);
    e.tick(600);
    const b = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    if (b === BEFORE_SALT) throw new Error("refused");
    expect(hex(b.visitor)).toBe(hex(a.visitor)); expect(hex(b.visit)).toBe(hex(a.visit)); expect(b.newVisit).toBe(false);
    e.tick(VISIT_TIMEOUT + 1);
    const c = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    if (c === BEFORE_SALT) throw new Error("refused");
    expect(hex(c.visitor)).toBe(hex(a.visitor)); expect(hex(c.visit)).not.toBe(hex(a.visit)); expect(c.newVisit).toBe(true);
    // Another address, or another browser at the same address, is another visitor.
    const d = await e.id.identify(e.site, parseAddr("198.51.100.24"), ua, e.now(), e.now(), newSeen());
    const f = await e.id.identify(e.site, addr, ua + "x", e.now(), e.now(), newSeen());
    if (d === BEFORE_SALT || f === BEFORE_SALT) throw new Error("refused");
    expect(new Set([hex(a.visitor), hex(d.visitor), hex(f.visitor)]).size).toBe(3);
  });

  it("asks the database once per visitor in a batch, and records the last time seen", async () => {
    const e = await setup(), seen = newSeen();
    const first = await e.id.identify(e.site, addr, ua, e.now(), e.now(), seen);
    const second = await e.id.identify(e.site, addr, ua, e.now() + 20, e.now() + 20, seen);
    if (first === BEFORE_SALT || second === BEFORE_SALT) throw new Error("refused");
    expect(hex(second.visit)).toBe(hex(first.visit));
    await e.db.batch(e.id.finish(seen));
    expect((await e.db.first<{ last_ts: number }>("select last_ts from visits"))!.last_ts).toBe(e.now() + 20);
  });

  it("replaces the salt when the day ends, keeps exactly one, and refuses events from before it", async () => {
    const e = await setup();
    const a = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    const salt1 = hex(bytes((await e.db.first<{ salt: unknown }>("select salt from salts"))!.salt));
    e.tick(13 * 3600);                                                 // 01:00 the next day
    const b = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    if (a === BEFORE_SALT || b === BEFORE_SALT) throw new Error("refused");
    const rows = await e.db.all<{ salt: unknown; period: string }>("select salt, period from salts");
    expect(rows.length).toBe(1);
    expect(rows[0]!.period).toBe("day:2026-06-16");
    expect(hex(bytes(rows[0]!.salt))).not.toBe(salt1);
    expect(hex(b.visitor)).not.toBe(hex(a.visitor));
    expect(b.newVisit).toBe(true);
    expect((await e.db.first<{ n: number }>("select count(*) n from visits"))!.n).toBe(1);   // yesterday's visit is gone
    expect(await e.id.identify(e.site, addr, ua, e.now() - 2 * 3600, e.now(), newSeen())).toBe(BEFORE_SALT);
    // A second copy of the program, which has not seen the new salt, must arrive at the same one.
    const other = await identityOf(e.db).identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    if (other === BEFORE_SALT) throw new Error("refused");
    expect(hex(other.visitor)).toBe(hex(b.visitor));
  });

  it("hashes only a shortened address when the site asks for that", async () => {
    const e = await setup();
    e.site.settings.ip_mode = "masked";
    const a = await e.id.identify(e.site, addr, ua, e.now(), e.now(), newSeen());
    const b = await e.id.identify(e.site, parseAddr("198.51.100.99"), "another browser", e.now(), e.now(), newSeen());
    if (a === BEFORE_SALT || b === BEFORE_SALT) throw new Error("refused");
    expect(hex(b.visitor)).toBe(hex(a.visitor));
  });
});

describe("sites and keys", () => {
  it("creates, updates and refuses bad settings", async () => {
    const db = openDb(":memory:"), sites = sitesOf(db, () => 1000);
    const s = await sites.create({ name: " Shop ", timezone: "Europe/London", domains: ["example.com"] });
    expect(s.id).toBe(1); expect(s.publicId).toMatch(/^[0-9a-f-]{36}$/); expect(s.settings).toEqual(defaultSettings());
    await expect(sites.create({ name: "", timezone: "UTC" })).rejects.toThrow("name");
    await expect(sites.create({ name: "x", timezone: "Nowhere/Land" })).rejects.toThrow("timezone");
    await expect(sites.create({ name: "x", timezone: "UTC", saltInterval: "fortnight" })).rejects.toThrow("salt interval");
    s.settings.collect.location = "city"; s.saltInterval = "week";
    await sites.update(s);
    const again = (await sites.byPublicId(s.publicId))!;
    expect(again.settings.collect.location).toBe("city"); expect(again.saltInterval).toBe("week"); expect(again.name).toBe("Shop");
    expect(await sites.byPublicId("00000000-0000-4000-8000-000000000000")).toBeNull();
  });
  it("keeps only a fingerprint of an ingest key", async () => {
    const db = openDb(":memory:"), sites = sitesOf(db, () => 1000);
    const s = await sites.create({ name: "x", timezone: "UTC" });
    const key = await sites.newIngestKey(s.id);
    expect(key).toMatch(/^gw_[0-9a-f]{48}$/);
    const saved = (await sites.byId(s.id))!;
    expect(await checkIngestKey(saved, key)).toBe(true);
    expect(await checkIngestKey(saved, key + "0")).toBe(false);
    expect(await checkIngestKey(saved, "")).toBe(false);
    expect(Buffer.from(saved.ingestKeyHash!).toString("hex")).not.toContain(key.slice(3, 20));
    const next = await sites.newIngestKey(s.id);
    expect(await checkIngestKey((await sites.byId(s.id))!, key)).toBe(false);
    expect(await checkIngestKey((await sites.byId(s.id))!, next)).toBe(true);
  });
  it("checks passwords", async () => {
    const h = await hashPassword("correct horse battery");
    expect(h).toMatch(/^\$pbkdf2-sha256\$i=100000\$/);
    expect(await checkPassword(h, "correct horse battery")).toBe(true);
    expect(await checkPassword(h, "correct horse batterx")).toBe(false);
    expect(await checkPassword("$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA", "anything")).toBe(false);
    expect(await checkPassword("", "")).toBe(false);
  });
});

describe("an older database", () => {
  // The events table as it was before visitors' network details were kept.
  const OLD = `create table events (id integer primary key, site_id integer not null, ts integer not null, local_day integer not null,
    local_hour integer not null, kind integer not null, name text, visitor blob not null, visit blob not null, host text, path text, title text,
    ref_host text, ref_path text, channel text, utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
    browser text, os text, device text, screen text, lang text, country text, region text, city text, tag text, distinct_id text,
    lcp real, inp real, cls real, fcp real, ttfb real, props text);
    create index events_site_ts on events (site_id, ts);`;
  const LATE = ["tz", "asn", "network", "http", "tls", "colo"];
  const columns = (d: Database.Database) => (d.prepare("pragma table_info(events)").all() as { name: string; type: string }[]);

  it("gains the newer columns when it is opened, and keeps its data", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "goodwill-old-")), "goodwill.db");
    const old = new Database(file);
    old.exec(OLD);
    for (let i = 1; i <= 3; i++) old.prepare("insert into events (site_id, ts, local_day, local_hour, kind, visitor, visit, path, country, props) values (1, ?, 20260615, 13, 1, ?, ?, ?, 'GB', ?)").run(1000 + i, Buffer.from("v" + i), Buffer.from("s" + i), "/p" + i, '{"n":1}');
    const before = old.prepare("select * from events order by id").all();
    expect(columns(old).map((c) => c.name)).not.toContain("network");
    old.close();

    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const db = openDb(file);
    expect(said.mock.calls.flat().join(" ")).toContain("added events.tz, events.asn, events.network, events.http, events.tls, events.colo");
    expect(columns(db.raw).slice(-6)).toEqual([["tz", "TEXT"], ["asn", "INTEGER"], ["network", "TEXT"], ["http", "TEXT"], ["tls", "TEXT"], ["colo", "TEXT"]].map(([name, type]) => ({ name, type })).map((c) => expect.objectContaining(c)));
    const after = db.raw.prepare("select * from events order by id").all() as Record<string, unknown>[];
    expect(after.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !LATE.includes(k))))).toEqual(before);
    for (const r of after) for (const c of LATE) expect(r[c]).toBeNull();
    db.raw.prepare("insert into events (site_id, ts, local_day, local_hour, kind, visitor, visit, network, asn) values (1, 2000, 20260615, 13, 1, 'v', 's', 'Example Mobile', 64496)").run();
    db.close();

    // Opening it again changes nothing and says nothing.
    said.mockClear();
    const again = openDb(file);
    expect(said).not.toHaveBeenCalled();
    expect(columns(again.raw)).toHaveLength(42);
    expect(again.raw.prepare("select count(*) as n from events").get()).toEqual({ n: 4 });
    again.close();
    vi.restoreAllMocks();
  });

  it("ends up with the same columns as a new one, and as the migration file gives", () => {
    const fresh = openDb(":memory:"), byFile = new Database(":memory:");
    byFile.exec(OLD);
    byFile.exec(readFileSync(new URL("../migrations/0002-visitor-network.sql", import.meta.url), "utf8"));
    const shape = (d: Database.Database) => columns(d).map((c) => `${c.name} ${c.type.toLowerCase()}`);
    expect(shape(byFile)).toEqual(shape(fresh.raw));
    // The file is not safe to run twice, and says so; nothing is changed by the second run.
    expect(() => byFile.exec(readFileSync(new URL("../migrations/0002-visitor-network.sql", import.meta.url), "utf8"))).toThrow(/duplicate column name: tz/);
    expect(shape(byFile)).toEqual(shape(fresh.raw));
    fresh.close(); byFile.close();
  });

  it("goes on keeping the location its sites kept, while a new site starts at city", async () => {
    const db = openDb(":memory:"), sites = sitesOf(db, () => 1000);
    const made = await sites.create({ name: "New", timezone: "UTC" });
    expect(made.settings.collect.location).toBe("city");
    expect((await sites.byId(made.id))!.settings.collect.location).toBe("city");
    // A site saved before the change says what it keeps, and goes on keeping that.
    await db.run("update sites set settings = ? where id = ?", [JSON.stringify({ collect: { location: "country" } }), made.id]);
    const older = sitesOf(db, () => 1000);
    expect((await older.byId(made.id))!.settings.collect.location).toBe("country");
    db.close();
  });
});

describe("tidying up", () => {
  it("forgets visits that can no longer continue", async () => {
    const db = openDb(":memory:"), id = identityOf(db);
    for (const [visitor, last] of [[1, 1000], [2, 5000]] as const) await db.run("insert into visits (site_id, visitor, visit, last_ts) values (1, ?, ?, ?)", [new Uint8Array([visitor]), new Uint8Array([9]), last]);
    await id.evict(5000 + VISIT_TIMEOUT - 1);
    expect((await db.all<{ last_ts: number }>("select last_ts from visits")).map((r) => r.last_ts)).toEqual([5000]);
    await id.evict(5000 + VISIT_TIMEOUT + 1);
    expect((await db.all("select 1 from visits")).length).toBe(0);
  });
});
