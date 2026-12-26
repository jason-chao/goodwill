// Addresses and ranges. Addresses are only ever handled in memory: they are hashed or compared, never stored.

export interface Addr { v: 4 | 6; b: Uint8Array }

function parse4(s: string): Uint8Array | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const p = parts[i]!;
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p) || +p > 255) return null;
    out[i] = +p;
  }
  return out;
}

/** Reads an address. An IPv4 address written inside an IPv6 one (::ffff:192.0.2.1) is returned as IPv4. */
export function parseAddr(input: string): Addr | null {
  let s = input.trim();
  if (!s) return null;
  if (!s.includes(":")) { const b = parse4(s); return b && { v: 4, b }; }
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: Uint8Array | null = null;
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    tail = parse4(s.slice(lastColon + 1));
    if (!tail) return null;
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groups(halves[0]!), rest = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  const b = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = all[i]!;
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    b[i * 2] = n >> 8; b[i * 2 + 1] = n & 255;
  }
  if (tail) b.set(tail, 12);
  const mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255;
  return mapped ? { v: 4, b: b.slice(12) } : { v: 6, b };
}

/** The one standard way of writing an address, so that the same address always hashes the same. */
export function formatAddr(a: Addr): string {
  if (a.v === 4) return a.b.join(".");
  const g: number[] = [];
  for (let i = 0; i < 8; i++) g.push((a.b[i * 2]! << 8) | a.b[i * 2 + 1]!);
  let best = -1, bestLen = 1;
  for (let i = 0; i < 8;) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = (x: number[]) => x.map((n) => n.toString(16)).join(":");
  return best < 0 ? hex(g) : `${hex(g.slice(0, best))}::${hex(g.slice(best + bestLen))}`;
}

/** Keeps the first `bits` bits of an address and clears the rest. */
export function maskTo(a: Addr, bits: number): Addr {
  const b = a.b.slice();
  for (let i = 0; i < b.length; i++) {
    const keep = Math.max(0, Math.min(8, bits - i * 8));
    b[i] = b[i]! & (0xff00 >> keep) & 0xff;
  }
  return { v: a.v, b };
}

/** Drops the part that identifies one device or household: the last number of IPv4, everything after the first 48 bits of IPv6. */
export const maskAddr = (a: Addr) => maskTo(a, a.v === 4 ? 24 : 48);

export interface Prefix { addr: Addr; bits: number }

/** Reads a list of addresses and ranges ("192.0.2.10", "2001:db8::/32"). Entries that cannot be read are skipped. */
export function parsePrefixes(list: string[] | undefined | null): Prefix[] {
  const out: Prefix[] = [];
  for (const raw of list ?? []) {
    const [a, n] = raw.trim().split("/");
    const addr = parseAddr(a ?? "");
    if (!addr) continue;
    const full = addr.v === 4 ? 32 : 128;
    const bits = n === undefined ? full : /^[0-9]{1,3}$/.test(n) ? +n : -1;
    if (bits < 0 || bits > full) continue;
    out.push({ addr: maskTo(addr, bits), bits });
  }
  return out;
}

export function contains(prefixes: Prefix[], a: Addr | null): boolean {
  if (!a) return false;
  return prefixes.some((p) => p.addr.v === a.v && maskTo(a, p.bits).b.every((x, i) => x === p.addr.b[i]));
}
