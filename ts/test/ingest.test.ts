// The same cases as the Go edition's tests of the public endpoints, so that both accept, refuse and store alike.
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ingestRoutes, RETRY_AFTER_MS } from "../src/core/ingest.ts";
import { identityOf } from "../src/core/identity.ts";
import { sitesOf } from "../src/core/sites.ts";
import { KIND, type Site } from "../src/core/types.ts";
import { BROWSER, testHost } from "./helpers.ts";

type Row = Record<string, any>;
async function setup(change?: (s: Site) => void, opts: Parameters<typeof testHost>[0] = {}) {
  const t = testHost(opts), sites = sitesOf(t.db, t.host.now);
  const site = await sites.create({ name: "Test", timezone: "Europe/London" });
  if (change) { change(site); await sites.update(site); }
  const app = ingestRoutes(t.host, sites, identityOf(t.db));
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json", "User-Agent": BROWSER, ...headers } });
  const send = (type: string, payload: Row, headers: Record<string, string> = {}) =>
    post("/api/send", { type, payload: { website: site.publicId, ...payload } }, headers);
  const rows = () => t.db.all<Row>("select * from events order by id");
  const key = async () => ({ Authorization: "Bearer " + (await sites.newIngestKey(site.id)) });
  return { ...t, sites, site, app, post, send, rows, key };
}
const ok = async (r: Response | Promise<Response>, status = 200) => { const res = await r; expect(res.status, await res.clone().text()).toBe(status); return res; };

describe("POST /api/send", () => {
  it("answers the browser's permission request", async () => {
    const e = await setup();
    const r = await e.app.request("/api/send", { method: "OPTIONS", headers: { Origin: "https://example.com", "Access-Control-Request-Method": "POST" } });
    expect(r.status).toBe(204);
    expect(r.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(r.headers.get("Access-Control-Allow-Headers")).toContain("x-umami-cache");
    expect((await (await e.app.request("/api/heartbeat")).json())).toEqual({ ok: true });
  });

  it("stores a page view", async () => {
    const e = await setup();
    const r = await ok(e.send("event", {
      hostname: "www.example.com", language: "en-GB", referrer: "https://www.google.com/search?q=secret+query", screen: "1920x1080",
      title: "Pricing", url: "/pricing?utm_source=newsletter&utm_medium=email&session=abc123",
    }, { Origin: "https://www.example.com", "x-umami-hostname": "www.example.com" }));
    expect(r.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await r.json()).toEqual({ ok: true });                       // and no visitor identifiers
    const rows = await e.rows();
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      kind: KIND.pageview, host: "example.com", path: "/pricing", title: "Pricing", ref_host: "google.com", channel: "email", utm_source: "newsletter",
      browser: "Chrome", os: "Windows", device: "desktop", screen: "2xl", lang: "en-GB", local_day: 20260615, local_hour: 14, name: null, props: null, country: null,
    });
    expect(rows[0]!.visitor.length).toBe(8); expect(rows[0]!.visit.length).toBe(8);
  });

  it("stores a custom event with its properties, and notes the property names", async () => {
    const e = await setup();
    await ok(e.send("event", { hostname: "example.com", url: "/pricing", name: "signup", tag: "variant-b",
      data: { plan: "pro", seats: 3, trial: true, revenue: 29.5, currency: "USD", billing: { cycle: "monthly" } } }));
    const rows = await e.rows();
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ kind: KIND.custom, name: "signup", tag: "variant-b" });
    expect(JSON.parse(rows[0]!.props)).toEqual({ plan: "pro", seats: 3, trial: true, revenue: 29.5, currency: "USD", "billing.cycle": "monthly" });
    const keys = await e.db.all<Row>("select key, type from property_keys where event = 'signup' order by key");
    expect(keys.map((k) => `${k.key}:${k.type}`)).toEqual(["billing.cycle:string", "currency:string", "plan:string", "revenue:number", "seats:number", "trial:boolean"]);
  });

  it("leaves identifying off unless the site switches it on", async () => {
    const e = await setup();
    await ok(e.send("identify", { hostname: "example.com", id: "user-123", data: { plan: "pro" } }));
    await ok(e.send("event", { hostname: "example.com", url: "/", id: "user-123" }));
    for (const r of await e.rows()) expect(r.distinct_id).toBeNull();

    const on = await setup((s) => { s.settings.collect.identify = true; });
    await ok(on.send("identify", { hostname: "example.com", id: "user-123" }));
    await ok(on.send("event", { hostname: "example.com", url: "/" }));
    await ok(on.send("event", { hostname: "example.com", url: "/account", id: "user-123" }));
    const rows = await on.rows();
    expect(rows.map((r) => [r.kind, r.distinct_id])).toEqual([[KIND.identify, "user-123"], [KIND.pageview, null], [KIND.pageview, "user-123"]]);
    // Signing in must not turn one visitor into two.
    expect(Buffer.from(rows[1]!.visitor).equals(Buffer.from(rows[2]!.visitor))).toBe(true);
    expect(Buffer.from(rows[1]!.visit).equals(Buffer.from(rows[2]!.visit))).toBe(true);
  });

  it("stores performance figures within bounds", async () => {
    const e = await setup();
    await ok(e.send("performance", { hostname: "example.com", url: "/docs", lcp: 1234.5, cls: 0.02, inp: 999999 }));
    const rows = await e.rows();
    expect(rows[0]).toMatchObject({ kind: KIND.performance, lcp: 1234.5, cls: 0.02, inp: null });
  });

  it("collects nothing a site has switched off", async () => {
    const e = await setup((s) => { s.settings.collect = { referrer: false, user_agent: false, screen: false, language: false, utm: false, props: false, identify: false, performance: false, location: "none" }; });
    await ok(e.send("event", { hostname: "example.com", url: "/a?utm_source=x", referrer: "https://example.org/", screen: "800x600", language: "fr", name: "click", data: { k: "v" } }, { "x-test-country": "FR" }));
    await ok(e.send("performance", { hostname: "example.com", url: "/a", lcp: 100 }));
    const rows = await e.rows();
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ ref_host: null, utm_source: null, browser: null, os: null, screen: null, lang: null, country: null, props: null });
  });

  it("lets only a trusted sender speak for someone else", async () => {
    const e = await setup(), auth = await e.key();
    const payload = () => ({ hostname: "example.com", url: "/checkout", name: "purchase", ip: "203.0.113.77",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", timestamp: e.state.now - 2 * 3600 });
    await ok(e.send("event", payload()));
    await ok(e.send("event", payload(), auth));
    await ok(e.send("event", payload(), { Authorization: "Bearer gw_wrong" }));
    const [plain, keyed, wrong] = await e.rows();
    expect([plain!.ts, plain!.browser]).toEqual([e.state.now, "Chrome"]);
    expect([keyed!.ts, keyed!.browser]).toEqual([e.state.now - 7200, "Safari"]);
    expect(Buffer.from(plain!.visitor).equals(Buffer.from(keyed!.visitor))).toBe(false);
    expect([wrong!.ts, wrong!.browser]).toEqual([e.state.now, "Chrome"]);
    // Refused: not an address, in the future, from before today's salt.
    await ok(e.send("event", { ...payload(), ip: "not-an-address" }, auth), 400);
    await ok(e.send("event", { ...payload(), timestamp: e.state.now + 3600 }, auth), 400);
    await ok(e.send("event", { ...payload(), timestamp: 1.5 }, auth), 400);
    await ok(e.send("event", { ...payload(), timestamp: e.state.now - 86400 }, auth), 400);
    await ok(e.send("event", { ...payload(), timestamp: String(e.state.now - 60) }, auth));
    expect((await e.rows()).length).toBe(4);
  });

  it("takes a location from a trusted sender only", async () => {
    const e = await setup((s) => { s.settings.collect.location = "city"; }), auth = await e.key();
    const where = (country: string) => ({ hostname: "example.com", url: "/", country, region: "ENG", city: "Leeds" });
    await ok(e.send("event", where("gb")));
    await ok(e.send("event", where("gb"), auth));
    await ok(e.send("event", where("XX"), auth));
    const rows = await e.rows();
    expect([rows[0]!.country, rows[0]!.region, rows[0]!.city]).toEqual([null, null, null]);
    expect([rows[1]!.country, rows[1]!.region, rows[1]!.city]).toEqual(["GB", "GB-ENG", "Leeds"]);
    expect(rows[2]!.country).toBeNull();
  });

  it("keeps only as much of a location as the site allows", async () => {
    for (const [setting, want] of Object.entries({ none: [null, null, null], country: ["GB", null, null], region: ["GB", "GB-ENG", null], city: ["GB", "GB-ENG", "Leeds"] })) {
      const e = await setup((s) => { s.settings.collect.location = setting as never; });
      await ok(e.send("event", { hostname: "example.com", url: "/", country: "GB", region: "ENG", city: "Leeds" }, await e.key()));
      const [r] = await e.rows();
      expect([r!.country, r!.region, r!.city], setting).toEqual(want);
    }
  });

  it("uses what the host knows about the connection, but never for someone else's event", async () => {
    const e = await setup((s) => { s.settings.collect.location = "region"; }), auth = await e.key();
    const place = { "x-test-country": "DE", "x-test-region": "BE", "x-test-city": "Berlin" };
    await ok(e.send("event", { hostname: "example.com", url: "/" }, place));                               // a browser, straight to us
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9" }, { ...auth, ...place })); // a server, for a visitor elsewhere
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9", country: "FR" }, { ...auth, ...place }));
    const rows = await e.rows();
    expect(rows.map((r) => [r.country, r.region, r.city])).toEqual([["DE", "DE-BE", null], [null, null, null], ["FR", null, null]]);
  });

  const NET = { timezone: "Europe/London", asn: 64496, network: "Example Broadband Ltd", protocol: "HTTP/3", tls: "TLSv1.3", colo: "LHR" };
  const STORED = { tz: "Europe/London", asn: 64496, network: "Example Broadband Ltd", http: "HTTP/3", tls: "TLSv1.3", colo: "LHR" };
  const NOTHING = { tz: null, asn: null, network: null, http: null, tls: null, colo: null };
  const net = (r: Row) => ({ tz: r.tz, asn: r.asn, network: r.network, http: r.http, tls: r.tls, colo: r.colo });

  it("takes the visitor's network and connection from a trusted sender only", async () => {
    const e = await setup(), auth = await e.key();
    await ok(e.send("event", { hostname: "example.com", url: "/", ...NET }));
    await ok(e.send("event", { hostname: "example.com", url: "/", ...NET }, auth));
    await ok(e.send("event", { hostname: "example.com", url: "/", ...NET, asn: "64496", colo: "lhr", network: "  Example \t Broadband\u0000 Ltd " }, auth));
    const rows = await e.rows();
    expect(rows.map(net)).toEqual([NOTHING, STORED, STORED]);
    // A trusted address counts as much as a key.
    const t = await setup((s) => { s.settings.trusted_sources = ["192.0.2.0/28"]; });
    await ok(t.send("event", { hostname: "example.com", url: "/", ...NET }, { "x-test-ip": "192.0.2.5" }));
    await ok(t.send("event", { hostname: "example.com", url: "/", ...NET }, { "x-test-ip": "192.0.2.77" }));
    expect((await t.rows()).map(net)).toEqual([STORED, NOTHING]);
  });

  it("keeps them whatever the site's settings say, for every kind of event", async () => {
    const e = await setup((s) => { s.settings.collect = { referrer: false, user_agent: false, screen: false, language: false, utm: false, props: false, identify: true, performance: true, location: "none" }; });
    const auth = await e.key();
    await ok(e.send("event", { hostname: "example.com", url: "/", country: "GB", ...NET }, auth));
    await ok(e.send("event", { hostname: "example.com", url: "/", name: "signup", ...NET }, auth));
    await ok(e.send("identify", { hostname: "example.com", id: "u1", ...NET }, auth));
    await ok(e.send("performance", { hostname: "example.com", url: "/", lcp: 1200, ...NET }, auth));
    const rows = await e.rows();
    expect(rows.map((r) => r.kind)).toEqual([KIND.pageview, KIND.custom, KIND.identify, KIND.performance]);
    expect(rows.map(net)).toEqual([STORED, STORED, STORED, STORED]);
    expect(rows[0]!.country).toBeNull();
  });

  it("drops a bad value alone, and never refuses the event over one", async () => {
    const e = await setup(), auth = await e.key();
    const bad: [Row, Row][] = [
      [{ timezone: "Europe/ London" }, { tz: null }], [{ timezone: 60 }, { tz: null }], [{ timezone: ["Europe/London"] }, { tz: null }],
      [{ asn: 0 }, { asn: null }], [{ asn: "AS64496" }, { asn: null }], [{ asn: 4294967296 }, { asn: null }], [{ asn: { n: 1 } }, { asn: null }], [{ asn: true }, { asn: null }],
      [{ network: "\u0000 \t" }, { network: null }], [{ network: 12 }, { network: null }], [{ network: { name: "x" } }, { network: null }],
      [{ protocol: "SPDY/3" }, { http: null }], [{ protocol: 2 }, { http: null }],
      [{ tls: "none" }, { tls: null }], [{ tls: false }, { tls: null }],
      [{ colo: "LONDON" }, { colo: null }], [{ colo: null }, { colo: null }], [{ colo: [] }, { colo: null }],
    ];
    for (const [sent] of bad) await ok(e.send("event", { hostname: "example.com", url: "/", ...NET, ...sent }, auth));
    // Everything wrong at once, and as one event of a batch among good ones.
    await ok(e.send("event", { hostname: "example.com", url: "/", timezone: {}, asn: [], network: 1, protocol: null, tls: 13, colo: true }, auth));
    const rows = await e.rows();
    expect(rows).toHaveLength(bad.length + 1);
    bad.forEach(([sent, lost], i) => expect(net(rows[i]!), JSON.stringify(sent)).toEqual({ ...STORED, ...lost }));
    expect(net(rows.at(-1)!)).toEqual(NOTHING);

    const batch = await ok(e.post("/api/batch", [
      { type: "event", payload: { website: e.site.publicId, hostname: "example.com", url: "/a", ...NET } },
      { type: "event", payload: { website: e.site.publicId, hostname: "example.com", url: "/b", ...NET, asn: "x", tls: 1, network: { a: 1 } } },
      { type: "event", payload: { website: e.site.publicId, hostname: "example.com", url: "/c" } },
    ], auth));
    expect(await batch.json()).toMatchObject({ size: 3, processed: 3, errors: 0 });
    expect((await e.rows()).slice(-3).map(net)).toEqual([STORED, { ...STORED, asn: null, tls: null, network: null }, NOTHING]);
  });

  it("uses what the host knows about a connection, but never for someone else's event", async () => {
    const e = await setup(), auth = await e.key();
    const hosts = { "x-test-network": JSON.stringify({ timezone: "Europe/Berlin", asn: 64511, network: "Example Hosting GmbH", protocol: "HTTP/2", tls: "TLSv1.2", colo: "FRA" }) };
    const HOSTS = { tz: "Europe/Berlin", asn: 64511, network: "Example Hosting GmbH", http: "HTTP/2", tls: "TLSv1.2", colo: "FRA" };
    await ok(e.send("event", { hostname: "example.com", url: "/" }, hosts));                                   // a browser, straight to us
    await ok(e.send("event", { hostname: "example.com", url: "/", ...NET }, hosts));                           // which cannot say otherwise
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9" }, { ...auth, ...hosts })); // a server, for a visitor elsewhere
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9", network: "Example Mobile", colo: "HKG" }, { ...auth, ...hosts }));
    await ok(e.send("event", { hostname: "example.com", url: "/", network: "Example Mobile", tls: "none" }, { ...auth, ...hosts })); // a trusted sender about itself
    expect((await e.rows()).map(net)).toEqual([
      HOSTS, HOSTS, NOTHING, { ...NOTHING, network: "Example Mobile", colo: "HKG" },
      // What it supplied wins, part by part; the rest is the host's, as it is the one connected.
      { ...HOSTS, network: "Example Mobile" },
    ]);
  });

  it("stores events without those values in a database that has not been given the columns yet", async () => {
    const e = await setup(), auth = await e.key();
    for (const c of ["tz", "asn", "network", "http", "tls", "colo"]) e.db.raw.exec(`alter table events drop column ${c}`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const timers = vi.spyOn(globalThis, "setTimeout");
    await ok(e.send("event", { hostname: "example.com", url: "/a", ...NET, country: "GB" }, auth));
    await ok(e.send("event", { hostname: "example.com", url: "/b", name: "signup", data: { plan: "free" } }));
    const batch = await ok(e.post("/api/batch", [1, 2, 3].map((i) => ({ type: "event", payload: { website: e.site.publicId, hostname: "example.com", url: `/c${i}`, ...NET } })), auth));
    expect(await batch.json()).toMatchObject({ processed: 3, errors: 0 });
    // At once, not after the waits meant for a busy database; and said once, not for every event.
    expect(timers).not.toHaveBeenCalled();
    expect(said.mock.calls.filter((c) => String(c[0]).includes("0002-visitor-network.sql"))).toHaveLength(1);
    const rows = await e.rows();
    expect(rows.map((r) => r.path)).toEqual(["/a", "/b", "/c1", "/c2", "/c3"]);
    expect(rows[0]).toMatchObject({ country: "GB", browser: "Chrome" });
    expect(rows[1]!.props).toBe('{"plan":"free"}');
    expect(Object.keys(rows[0]!)).not.toContain("network");
    // Once the columns are there, the same program fills them.
    e.db.raw.exec(readFileSync(new URL("../migrations/0002-visitor-network.sql", import.meta.url), "utf8"));
    await ok(e.send("event", { hostname: "example.com", url: "/d", ...NET }, auth));
    expect(net((await e.rows()).at(-1)!)).toEqual(STORED);
    vi.restoreAllMocks();
  });

  it("looks an address up only where the installation has a location database", async () => {
    const e = await setup(undefined, { lookup: (a) => (a === "203.0.113.9" ? { country: "NL", region: "", city: "" } : null) }), auth = await e.key();
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9" }, auth));
    await ok(e.send("event", { hostname: "example.com", url: "/", ip: "203.0.113.9", country: "FR" }, auth));
    expect((await e.rows()).map((r) => r.country)).toEqual(["NL", "FR"]);
  });

  it("trusts a listed address without a key", async () => {
    const e = await setup((s) => { s.settings.trusted_sources = ["192.0.2.0/28"]; });
    // The stock server-side client sends this kind of user agent and no key.
    await ok(e.send("event", { hostname: "example.com", url: "/", name: "job", ip: "203.0.113.5" }, { "x-test-ip": "192.0.2.5", "User-Agent": "Mozilla/5.0 Umami/v22.0.0" }));
    expect((await e.rows()).length).toBe(1);
  });

  it("restricts a site to its domains", async () => {
    const e = await setup((s) => { s.domains = ["example.com", "*.example.org"]; });
    for (const [hostname, origin, want] of [
      ["example.com", "https://example.com", 200], ["www.example.com", "https://www.example.com", 200], ["app.example.org", "https://app.example.org", 200],
      ["example.org", "https://example.org", 200], ["evil.example", "https://evil.example", 403],
      // The hostname in the body is chosen by the sender; the browser's Origin header is not.
      ["example.com", "https://evil.example", 403], ["sub.example.com", "", 403], ["localhost", "http://localhost:3000", 403], ["", "", 403],
    ] as const) {
      const r = await e.send("event", { hostname, url: "/" }, origin ? { Origin: origin } : {});
      expect(r.status, `hostname ${hostname} origin ${origin}`).toBe(want);
    }
  });

  it("drops crawlers, scripts and ignored addresses without saying so", async () => {
    const e = await setup((s) => { s.settings.ignore_ips = ["198.51.100.99", "2001:db8:aaaa::/48"]; });
    for (const headers of <Record<string, string>[]>[
      { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" }, { "User-Agent": "curl/8.5.0" }, { "User-Agent": "" },
      { "x-test-ip": "198.51.100.99" }, { "x-test-ip": "2001:db8:aaaa:1::5" },
    ]) {
      await ok(e.send("event", { hostname: "example.com", url: "/" }, headers));
      expect((await e.rows()).length, JSON.stringify(headers)).toBe(0);
    }
  });

  it("refuses what it cannot accept", async () => {
    const e = await setup(), w = e.site.publicId;
    for (const [name, body] of [
      ["not JSON", "{"],
      ["unknown website", { type: "event", payload: { website: "00000000-0000-4000-8000-000000000000", url: "/" } }],
      ["no website", { type: "event", payload: { url: "/" } }],
      ["unknown type", { type: "delete", payload: { website: w } }],
      ["formula in name", { type: "event", payload: { website: w, url: "/", name: "=HYPERLINK(1)" } }],
      ["data is not an object", { type: "event", payload: { website: w, name: "x", data: "text" } }],
      ["a number where text belongs", { type: "event", payload: { website: w, url: 5 } }],
      ["oversized", `{"type":"event","payload":{"title":"${"x".repeat(70 << 10)}"}}`],
    ] as const) expect((await e.post("/api/send", body)).status, name).toBe(400);
    expect((await e.rows()).length).toBe(0);
  });

  it("takes the website id from a header", async () => {
    const e = await setup();
    await ok(e.post("/api/send", { type: "event", payload: { hostname: "example.com", url: "/" } }, { "x-umami-website-id": e.site.publicId }));
    expect((await e.rows()).length).toBe(1);
  });

  it("limits how many events one address may send in a minute", async () => {
    const e = await setup();
    e.state.perMinute = 5;
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await e.send("event", { hostname: "example.com", url: "/" })).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
    await ok(e.send("event", { hostname: "example.com", url: "/" }, { "x-test-ip": "198.51.100.24" }));
    e.state.now += 60;
    await ok(e.send("event", { hostname: "example.com", url: "/" }));
  });

  it("continues a visit and records how it arrived once", async () => {
    const e = await setup();
    await ok(e.send("event", { hostname: "example.com", url: "/", referrer: "https://www.google.com/" }));
    e.state.now += 60;
    await ok(e.send("event", { hostname: "example.com", url: "/pricing", referrer: "https://example.com/" }));
    await ok(e.send("event", { hostname: "example.com", url: "/pricing", name: "click" }));
    e.state.now += 31 * 60;
    await ok(e.send("event", { hostname: "example.com", url: "/docs" }));
    const rows = await e.rows(), visit = (r: Row) => Buffer.from(r.visit).toString("hex");
    expect(rows.map((r) => r.channel)).toEqual(["search", null, null, "direct"]);
    expect(visit(rows[1]!)).toBe(visit(rows[0]!)); expect(visit(rows[2]!)).toBe(visit(rows[0]!)); expect(visit(rows[3]!)).not.toBe(visit(rows[0]!));
  });
});

describe("POST /api/batch", () => {
  it("needs an ingest key, and reports each event that failed", async () => {
    const e = await setup(), w = e.site.publicId;
    const batch = [
      { type: "event", payload: { website: w, hostname: "example.com", url: "/a" } },
      { type: "event", payload: { website: w, hostname: "example.com", url: "/b", name: "x" } },
      { type: "event", payload: { website: "00000000-0000-4000-8000-000000000000", url: "/c" } },
    ];
    expect(await (await ok(e.post("/api/batch", batch))).json()).toMatchObject({ size: 3, processed: 0, errors: 3 });
    const res = await (await ok(e.post("/api/batch", batch, await e.key()))).json() as Row;
    expect(res).toMatchObject({ size: 3, processed: 2, errors: 1 });
    expect(res.details).toEqual([{ index: 2, status: 400, message: "Website not found." }]);
    const rows = await e.rows();
    expect(rows.length).toBe(2);
    expect(Buffer.from(rows[0]!.visit).equals(Buffer.from(rows[1]!.visit))).toBe(true);
    expect(await ok(e.post("/api/batch", Array(501).fill(batch[0]), {}), 400)).toBeTruthy();
    expect(await ok(e.post("/api/batch", { not: "a list" }), 400)).toBeTruthy();
  });

  it("stores the events of many visitors passed on by a server", async () => {
    const e = await setup(), auth = await e.key();
    const batch = Array.from({ length: 40 }, (_, i) => ({ type: "event", payload: { website: e.site.publicId, hostname: "example.com", url: `/p${i % 4}`, name: i % 2 ? "tap" : undefined,
      ip: `203.0.113.${i % 10}`, userAgent: BROWSER, timestamp: e.state.now - 100 + i, country: "GB" } }));
    expect(await (await ok(e.post("/api/batch", batch, auth))).json()).toMatchObject({ size: 40, processed: 40, errors: 0 });
    const n = await e.db.first<Row>("select count(*) events, count(distinct visitor) visitors, count(distinct visit) visits, count(distinct country) countries from events");
    expect(n).toEqual({ events: 40, visitors: 10, visits: 10, countries: 1 });
    expect((await e.db.first<Row>("select count(*) n, min(last_ts) low from visits"))).toEqual({ n: 10, low: e.state.now - 100 + 30 });
  });
});

describe("a busy database", () => {
  it("is tried again, and the sender is told when it stays busy", async () => {
    const e = await setup(), write = e.host.db.batch.bind(e.host.db);
    await ok(e.send("event", { hostname: "example.com", url: "/first" }));
    let refusals = 2;
    e.host.db.batch = async (list) => { if (refusals-- > 0) throw new Error("D1_ERROR: D1 DB is overloaded."); return write(list); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    // The waits between attempts are skipped; the rest of the work is real and takes its own time.
    const settle = async (sent: Promise<Response> | Response) => {
      const r = Promise.resolve(sent);
      let done = false; void r.finally(() => { done = true; });
      while (!done) { await vi.advanceTimersByTimeAsync(Math.max(...RETRY_AFTER_MS)); await new Promise((next) => setImmediate(next)); }
      return r;
    };
    const first = e.send("event", { hostname: "example.com", url: "/" });
    await ok(settle(first));
    expect((await e.rows()).length).toBe(2);
    refusals = 99;
    const second = e.send("event", { hostname: "example.com", url: "/again" });
    await ok(settle(second), 503);
    vi.useRealTimers();
    expect((await e.rows()).length).toBe(2);
  });
});

describe("what reaches the disk", () => {
  it("never includes an address or a user agent", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "goodwill-")), file = path.join(dir, "test.db");
    const e = await setup((s) => { s.settings.collect.location = "city"; }, { file }), auth = await e.key();
    const marker = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0 UniqueMarker/9";
    await ok(e.send("event", { hostname: "example.com", url: "/", referrer: "https://example.org/x" }, { "User-Agent": marker, "x-test-ip": "198.51.100.77" }));
    await ok(e.send("event", { hostname: "example.com", url: "/signup", name: "signup", data: { plan: "pro" } }, { "User-Agent": marker, "x-test-ip": "2001:db8:1234:5678::77" }));
    // A trusted sender passing a visitor's details on.
    await ok(e.send("event", { hostname: "example.com", url: "/checkout", name: "order", ip: "203.0.113.200", userAgent: marker + " Relayed", country: "GB" }, auth));
    await ok(e.post("/api/batch", [{ type: "event", payload: { website: e.site.publicId, url: "/b", ip: "203.0.113.201", userAgent: marker } }], auth));
    expect((await e.rows()).length).toBe(4);
    e.db.raw.pragma("wal_checkpoint(TRUNCATE)");
    for (const name of readdirSync(dir)) {
      const data = readFileSync(path.join(dir, name)).toString("latin1");
      for (const secret of ["198.51.100.77", "2001:db8:1234:5678", "203.0.113.200", "203.0.113.201", "UniqueMarker", "Relayed", "Gecko/20100101"]) {
        expect(data.includes(secret), `${name} contains ${secret}`).toBe(false);
      }
    }
    e.db.close();
  });
});
