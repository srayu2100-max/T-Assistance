import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";

export interface IdpKnobs {
  /** Override claims in the next ID token(s). */
  claims: Record<string, unknown>;
  /** Replace the nonce claim. */
  nonce?: string;
  aud?: string;
  /** Seconds relative to now. */
  expOffset: number;
  /** Return groups only from /userinfo. */
  groupsViaUserinfo: boolean;
  groups: string[];
  amr?: string[];
  sub: string;
  name: string;
  email: string;
  /** Sign with a key that is not in the JWKS. */
  signWithWrongKey: boolean;
}

export interface MockIdp {
  issuer: string;
  clientId: string;
  knobs: IdpKnobs;
  /** Last authorize request parameters, to assert PKCE/state/nonce were sent. */
  lastAuthorize?: URLSearchParams;
  reset(): void;
  close(): Promise<void>;
}

const defaults = (): IdpKnobs => ({
  claims: {},
  expOffset: 300,
  groupsViaUserinfo: false,
  groups: ["it-seniors", "tassist-team-helpdesk"],
  sub: "u-1001",
  name: "Sam Senior",
  email: "sam@example.test",
  signWithWrongKey: false,
});

/** An in-process OIDC provider: discovery, JWKS (ES256), /authorize, /token, /userinfo. */
export async function startMockIdp(clientId = "tassist-test"): Promise<MockIdp> {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const other = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const codes = new Map<string, { nonce: string; challenge: string }>();
  const idp = { knobs: defaults() } as MockIdp & { knobs: IdpKnobs };
  const app = express();
  app.use(express.urlencoded({ extended: false }));

  let server!: Server;
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  app.get("/.well-known/openid-configuration", (_req, res) => {
    res.json({
      issuer: base(),
      authorization_endpoint: `${base()}/authorize`,
      token_endpoint: `${base()}/token`,
      userinfo_endpoint: `${base()}/userinfo`,
      jwks_uri: `${base()}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
    });
  });
  app.get("/jwks", (_req, res) => {
    res.json({ keys: [jwk] });
  });
  app.get("/authorize", (req, res) => {
    const q = new URLSearchParams(req.query as Record<string, string>);
    idp.lastAuthorize = q;
    const code = randomUUID();
    codes.set(code, { nonce: q.get("nonce") ?? "", challenge: q.get("code_challenge") ?? "" });
    const back = new URL(q.get("redirect_uri") ?? "");
    back.searchParams.set("code", code);
    back.searchParams.set("state", q.get("state") ?? "");
    res.redirect(302, back.href);
  });
  app.post("/token", async (req, res) => {
    const entry = codes.get(String(req.body.code));
    codes.delete(String(req.body.code));
    const verifier = String(req.body.code_verifier ?? "");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!entry || entry.challenge !== challenge) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    const k = idp.knobs;
    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      name: k.name,
      email: k.email,
      ...(k.groupsViaUserinfo ? {} : { groups: k.groups }),
      ...(k.amr ? { amr: k.amr } : {}),
      nonce: k.nonce ?? entry.nonce,
      ...k.claims,
    };
    const signer: CryptoKey = k.signWithWrongKey ? other.privateKey : privateKey;
    const idToken = await new SignJWT(payload)
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(base())
      .setSubject(k.sub)
      .setAudience(k.aud ?? clientId)
      .setIssuedAt(now)
      .setExpirationTime(now + k.expOffset)
      .sign(signer);
    res.json({ access_token: "at-" + randomUUID(), token_type: "Bearer", expires_in: 300, id_token: idToken });
  });
  app.get("/userinfo", (_req, res) => {
    res.json({ sub: idp.knobs.sub, groups: idp.knobs.groups });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  idp.issuer = base();
  idp.clientId = clientId;
  idp.reset = () => {
    idp.knobs = defaults();
    idp.lastAuthorize = undefined;
  };
  idp.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return idp;
}
