// A stand-in sign-in service for the tests: just enough OpenID Connect, on this machine, and able to misbehave.
import { createServer } from "node:http";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";

export const CLIENT_ID = "goodwill", CLIENT_SECRET = "s3cret";
const LOGOUT = "http://schemas.openid.net/event/backchannel-logout";

export async function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const now = () => Math.floor(Date.now() / 1000), codes = new Map<string, { nonce: string; challenge: string; back: string }>();
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signed = (head: Record<string, unknown>, claims: Record<string, unknown>, wrongKey = false) => {
    const body = `${part(head)}.${part(claims)}`;
    return `${body}.${createSign("RSA-SHA256").update(body).sign(wrongKey ? other : privateKey, "base64url")}`;
  };
  /** What the next sign-ins do. */
  const p = {
    issuer: "", claims: {} as Record<string, unknown>, refuse: false, wrongKey: false, down: false, close: () => server.close(),
    /** A sign-out message as the service would send it; `over` changes or removes (undefined) claims. */
    logoutToken(over: Record<string, unknown> = {}, opts: { typ?: string; wrongKey?: boolean } = {}) {
      return signed({ alg: "RS256", kid: "k", typ: opts.typ ?? "logout+jwt" },
        { iss: p.issuer, aud: CLIENT_ID, sub: "person-1", iat: now(), exp: now() + 120, jti: `j${Math.random()}`, events: { [LOGOUT]: {} }, ...over }, opts.wrongKey);
    },
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, p.issuer), q = url.searchParams;
    const json = (o: unknown, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (p.down) return json({}, 503);
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({ issuer: p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, jwks_uri: `${p.issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"], response_types_supported: ["code"], subject_types_supported: ["public"], authorization_response_iss_parameter_supported: true });
    }
    if (url.pathname === "/jwks") return json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] });
    if (url.pathname === "/authorize") {
      if (q.get("code_challenge_method") !== "S256" || q.get("scope") !== "openid profile" || q.get("client_id") !== CLIENT_ID) return json({}, 400);
      const to = new URL(q.get("redirect_uri")!), code = `c${codes.size + 1}${Math.random()}`;
      codes.set(code, { nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, back: q.get("redirect_uri")! });
      if (p.refuse) to.searchParams.set("error", "access_denied"); else to.searchParams.set("code", code);
      to.searchParams.set("state", q.get("state")!); to.searchParams.set("iss", p.issuer);
      res.writeHead(302, { location: to.toString() }); return res.end();
    }
    if (url.pathname === "/token") {
      let body = ""; req.on("data", (d) => { body += d; }); req.on("end", () => {
        const f = new URLSearchParams(body), c = codes.get(f.get("code")!); codes.delete(f.get("code")!);
        if (req.headers.authorization !== `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`) return json({ error: "invalid_client" }, 401);
        if (!c || c.back !== f.get("redirect_uri") || createHash("sha256").update(f.get("code_verifier")!).digest("base64url") !== c.challenge) return json({ error: "invalid_grant" }, 400);
        const claims = { iss: p.issuer, aud: CLIENT_ID, sub: "person-1", iat: now(), exp: now() + 300, nonce: c.nonce, name: "Sunny", record_name: "Chan Tai Man", session_expiry: now() + 3600, ...p.claims };
        json({ access_token: "a", token_type: "Bearer", id_token: signed({ alg: "RS256", kid: "k" }, claims, p.wrongKey) });
      }); return;
    }
    json({}, 404);
  });
  await new Promise<void>((r) => server.listen(0, "localhost", r));
  p.issuer = `http://localhost:${(server.address() as AddressInfo).port}`;
  return p;
}
