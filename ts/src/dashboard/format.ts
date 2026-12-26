// How numbers are written on the dashboard. The Go edition is the reference: the same number is written the
// same way by both.
import { raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";

/**
 * x with a fixed number of decimals, as Go's %.Nf writes it. JavaScript's toFixed differs in one case: a
 * value exactly halfway between two results (0.25 to one decimal) goes to the even one in Go, and up in
 * JavaScript.
 */
export function fixed(x: number, digits: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "+Inf" : "-Inf";
  const size = Math.abs(x);
  // Halfway values are exactly the odd multiples of 1/2^(digits+1): no other is halfway in binary.
  const scaled = size * 2 ** (digits + 1);
  if (Number.isSafeInteger(scaled) && scaled % 2 === 1) {
    const cut = size.toFixed(digits + 1).slice(0, -1).replace(/\.$/, "");
    if (Number(cut.at(-1)) % 2 === 0) return (x < 0 ? "-" : "") + cut;
  }
  return (Object.is(x, -0) ? "-" : "") + x.toFixed(digits);
}

/** Thousands separators: 12345 becomes "12,345". */
export function formatInt(n: number): string {
  const whole = Math.trunc(n);
  let s = Number.isSafeInteger(whole) ? String(whole) : Number.isFinite(whole) ? BigInt(whole).toString() : "0";
  const neg = s.startsWith("-");
  if (neg) s = s.slice(1);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ",";
    out += s[i];
  }
  return neg ? "-" + out : out;
}

/** Whole numbers without decimals and others with up to two. */
export function formatFloat(f: number): string {
  if (f === Math.trunc(f) && Math.abs(f) < 1e15) return formatInt(f);
  const whole = Math.trunc(f);
  let frac = fixed(Math.abs(f - whole), 2);
  if (frac.startsWith("0")) frac = frac.slice(1);
  frac = frac.replace(/0+$/, "").replace(/\.$/, "");
  return formatInt(whole) + frac;
}

/** Seconds as "45s", "3m 05s" or "1h 02m". */
export function formatDuration(seconds: number): string {
  const s = Math.trunc(seconds + 0.5);
  const two = (n: number) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.trunc(s / 60)}m ${two(s % 60)}s`;
  return `${Math.trunc(s / 3600)}h ${two(Math.trunc((s % 3600) / 60))}m`;
}

/**
 * A small trend line. It has no axis: the overview shows the numbers beside it, and the site page has the
 * full chart.
 */
export function sparkline(values: number[]): HtmlEscapedString {
  const w = 120, h = 28, pad = 4;
  const peak = Math.max(0, ...values);
  const pts: string[] = [];
  let lastX = 0, lastY = 0;
  values.forEach((v, i) => {
    const x = pad + (i / (values.length - 1)) * (w - 2 * pad);
    const y = peak > 0 ? h - pad - (v / peak) * (h - 2 * pad) : h - pad;
    pts.push(`${fixed(x, 1)},${fixed(y, 1)}`);
    lastX = x; lastY = y;
  });
  // Built from numbers only, so there is nothing in it to escape.
  return raw(`<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">` +
    `<polyline points="${pts.join(" ")}" fill="none"/><circle cx="${fixed(lastX, 1)}" cy="${fixed(lastY, 1)}" r="4"/></svg>`);
}
