// The cases here are shared with the Go edition (see spec/README.md), so that both give the same answer
// for the same input. They are data: to change what a function does, change the case first.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  channel, host, language, parseAgent, parsePage, parseReferrer, props, screenBucket, suppliedLocation, suppliedNetwork, truncate,
  type SuppliedNetwork,
} from "../src/core/enrich.ts";
import type { Location } from "../src/core/types.ts";

function read<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../spec/${name}`, import.meta.url), "utf8")) as T;
}

interface StringCase { in: string; want: string }
interface EnrichSpec {
  parseAgent: { ua: string; want: { browser: string; os: string; device: string } }[];
  screenBucket: StringCase[];
  language: StringCase[];
  truncate: { in: string; n: number; want: string }[];
  host: StringCase[];
  parsePage: { url: string; hostname: string; keepQuery: string[]; want: Record<string, string> }[];
  parseReferrer: { raw: string; pageHost: string; want: { host: string; path: string } }[];
  channel: { refHost: string; utmSource: string; utmMedium: string; want: string }[];
  props: { note: string; data: Record<string, unknown>; want: Record<string, unknown> }[];
}
interface LocationSpec {
  cases: { name: string; supplied: { country?: string; region?: string; city?: string }; want: Location | null }[];
}

const spec = read<EnrichSpec>("enrich.json");
const locations = read<LocationSpec>("location.json");

/**
 * Runs every case of one section and reports all that fail together, each with its input, so that one
 * wrong answer does not hide the rest.
 */
function check<C extends { want: unknown }>(name: keyof EnrichSpec, run: (c: C) => unknown): void {
  it(name, () => {
    const cases = spec[name] as unknown as C[];
    expect(cases.length).toBeGreaterThan(0);
    const wrong: unknown[] = [];
    for (const c of cases) {
      const got = run(c);
      try {
        expect(got).toEqual(c.want);
      } catch {
        wrong.push({ ...c, got });
      }
    }
    expect(wrong).toEqual([]);
  });
}

describe("spec/enrich.json", () => {
  check<EnrichSpec["parseAgent"][number]>("parseAgent", (c) => parseAgent(c.ua));
  check<StringCase>("screenBucket", (c) => screenBucket(c.in));
  check<StringCase>("language", (c) => language(c.in));
  check<EnrichSpec["truncate"][number]>("truncate", (c) => truncate(c.in, c.n));
  check<StringCase>("host", (c) => host(c.in));
  check<EnrichSpec["parsePage"][number]>("parsePage", (c) => parsePage(c.url, c.hostname, c.keepQuery));
  check<EnrichSpec["parseReferrer"][number]>("parseReferrer", (c) => parseReferrer(c.raw, c.pageHost));
  check<EnrichSpec["channel"][number]>("channel", (c) => channel(c.refHost, c.utmSource, c.utmMedium));
  check<EnrichSpec["props"][number]>("props", (c) => props(c.data));

  it("props: keys come back in the order Go writes them", () => {
    // Keys that look like whole numbers are left out: JavaScript always lists those first.
    const sorted = (keys: string[]) => keys.map((k) => Buffer.from(k)).sort(Buffer.compare).map(String);
    for (const c of spec.props) {
      const keys = Object.keys(props(c.data)).filter((k) => !/^(0|[1-9][0-9]*)$/.test(k));
      expect(keys, c.note).toEqual(sorted(keys));
    }
  });
});

describe("spec/location.json", () => {
  it("suppliedLocation", () => {
    expect(locations.cases.length).toBeGreaterThan(0);
    for (const c of locations.cases) {
      const got = suppliedLocation(c.supplied.country ?? "", c.supplied.region ?? "", c.supplied.city ?? "");
      expect(got, c.name).toEqual(c.want);
    }
  });
});

describe("spec/network.json", () => {
  const spec = read<{ cases: { name: string; supplied: SuppliedNetwork; want: Record<string, string | number> }[] }>("network.json");
  /** Only what would be stored: the spec leaves out what is dropped. */
  const kept = (n: ReturnType<typeof suppliedNetwork>) => Object.fromEntries(Object.entries(n).filter(([, v]) => v !== "" && v !== null));

  it("suppliedNetwork", () => {
    expect(spec.cases.length).toBeGreaterThan(40);
    for (const c of spec.cases) expect(kept(suppliedNetwork(c.supplied)), c.name).toEqual(c.want);
  });

  it("never fails, whatever it is given", () => {
    const odd: unknown[] = [null, undefined, "text", 42, true, [], [1], {}, { nested: { a: 1 } }, () => 1, Symbol("s"), NaN, Infinity, -0, 2 ** 53, "\ud800", new Date(0), Object.create(null)];
    for (const whole of odd) expect(kept(suppliedNetwork(whole as never))).toEqual({});
    for (const [i, v] of odd.entries()) {
      const got = suppliedNetwork({ timezone: v, asn: v, network: v, protocol: v, tls: v, colo: v });
      // 42 is a network number, and "text" could be a name of either kind. Nothing else here is anything.
      expect(kept(got), `value ${i}`).toEqual(v === 42 ? { asn: 42 } : v === "text" ? { tz: "text", network: "text" } : {});
    }
    // An object that answers for every name, and badly.
    const hostile = new Proxy({}, { get: () => { throw new Error("no"); } });
    expect(kept(suppliedNetwork(hostile as never))).toEqual({});
  });
});

describe("props", () => {
  // Go only ever sees an object here; in JavaScript anything can arrive.
  it("gives nothing for data that is not an object", () => {
    for (const data of [null, undefined, "text", 42, true, [1, 2], [{ a: 1 }]]) expect(props(data)).toEqual({});
  });
});
