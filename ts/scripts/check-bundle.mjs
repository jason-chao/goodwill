// Builds the Cloudflare version without deploying it, and fails if anything that belongs only on an
// ordinary server found its way in: above all a location database reader, which is redundant on
// Cloudflare (the network already says where a visitor is) and must never be shipped there.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const out = mkdtempSync(path.join(tmpdir(), "goodwill-bundle-"));
try {
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--config", "wrangler.example.jsonc", "--outdir", out], { stdio: ["ignore", "ignore", "inherit"] });
  const forbidden = ["mmdb", "better-sqlite3", "node:fs", "node:child_process", "@hono/node-server"];
  let size = 0, bad = [];
  for (const name of readdirSync(out)) {
    if (!name.endsWith(".js")) continue;
    const code = readFileSync(path.join(out, name), "utf8");
    size += code.length;
    for (const word of forbidden) if (code.includes(word)) bad.push(`${name} contains "${word}"`);
  }
  if (size === 0) throw new Error("the build produced no code");
  if (bad.length > 0) throw new Error("server-only code is in the Cloudflare build:\n  " + bad.join("\n  "));
  console.log(`Cloudflare build is clean: ${(size / 1024).toFixed(0)} KB, no server-only code`);
} finally {
  rmSync(out, { recursive: true, force: true });
}
