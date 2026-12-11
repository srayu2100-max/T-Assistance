import * as client from "openid-client";
import type { Technician } from "@t-assistance/protocol";
import { LIMITS } from "@t-assistance/protocol";
import type { OidcConfig } from "../config.js";
import type { Logger } from "../http.js";
import { seal, unseal } from "./seal.js";

interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

export type LoginFailure = "no_role" | "amr_missing" | "oidc_error";
export type LoginResult =
  | { ok: true; user: Technician; amr: string[] }
  | { ok: false; reason: LoginFailure };

/** Only same-site relative paths. */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw === "string" && /^\/(?![/\\])[\x21-\x7e]{0,200}$/.test(raw)) return raw;
  return "/";
}

function asStringList(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return [v];
  return undefined;
}

/** Group -> role/team mapping (configuration, because the IdP is not fixed). */
export function mapGroups(groups: string[], cfg: Pick<OidcConfig, "roleMap" | "teamPrefix">): { roles: Technician["roles"]; teams: string[] } {
  const roles = new Set<Technician["roles"][number]>();
  const teams = new Set<string>();
  for (const g of groups) {
    const role = Object.hasOwn(cfg.roleMap, g) ? cfg.roleMap[g] : undefined;
    if (role) roles.add(role);
    if (cfg.teamPrefix && g.startsWith(cfg.teamPrefix) && g.length > cfg.teamPrefix.length) {
      teams.add(g.slice(cfg.teamPrefix.length).slice(0, LIMITS.shortTextChars));
    }
  }
  return { roles: [...roles], teams: [...teams] };
}

export interface OidcOptions {
  /** Tests only: allow an http:// IdP. Never set in production (config also requires https there). */
  allowInsecure?: boolean;
  logger: Logger;
  sessionSecret: string;
}

/**
 * Backend-for-frontend OIDC login with openid-client: authorization code +
 * PKCE (S256), state and nonce. Discovery, ID token signature, iss, aud, exp,
 * nonce and state are validated by the library; this class adds group -> role
 * mapping and the optional `amr` requirement.
 */
export class OidcAuth {
  private config: client.Configuration | undefined;
  private stopped = false;
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly cfg: OidcConfig,
    private readonly opts: OidcOptions,
  ) {}

  get ready(): boolean {
    return this.config !== undefined;
  }

  /** Discover with retry and backoff; resolves when ready or stopped. */
  async start(): Promise<void> {
    let delay = 1000;
    while (!this.stopped && !this.config) {
      try {
        this.config = await client.discovery(
          new URL(this.cfg.issuerUrl),
          this.cfg.clientId,
          { client_secret: this.cfg.clientSecret, id_token_signed_response_alg: this.cfg.idTokenAlg },
          undefined,
          {
            // The library skips ID token signature checks when the token comes straight from a
            // TLS token endpoint. We want the signature verified against the JWKS regardless.
            execute: this.opts.allowInsecure
              ? [client.allowInsecureRequests, client.enableNonRepudiationChecks]
              : [client.enableNonRepudiationChecks],
          },
        );
        this.opts.logger.info("OIDC discovery complete", { issuer: this.cfg.issuerUrl });
      } catch (err) {
        this.opts.logger.error("OIDC discovery failed; will retry", { error: String(err), retryMs: delay });
        await new Promise<void>((resolve) => {
          this.retryTimer = setTimeout(resolve, delay);
          this.retryTimer.unref();
        });
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  async beginLogin(returnTo: unknown): Promise<{ redirectUrl: string; sealed: string } | undefined> {
    if (!this.config) return undefined;
    const verifier = client.randomPKCECodeVerifier();
    const challenge = await client.calculatePKCECodeChallenge(verifier);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const scope = ["openid", "profile", "email", ...this.cfg.extraScopes].join(" ");
    const url = client.buildAuthorizationUrl(this.config, {
      redirect_uri: this.cfg.redirectUri,
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      nonce,
    });
    const payload: LoginState = { state, nonce, verifier, returnTo: safeReturnTo(returnTo) };
    return { redirectUrl: url.href, sealed: seal(this.opts.sessionSecret, payload, 10 * 60_000) };
  }

  /** Returns where to send the browser afterwards on success. */
  async completeLogin(
    query: string,
    sealed: string | undefined,
  ): Promise<LoginResult & { returnTo?: string }> {
    if (!this.config || !sealed) return { ok: false, reason: "oidc_error" };
    const login = unseal<LoginState>(this.opts.sessionSecret, sealed);
    if (!login) return { ok: false, reason: "oidc_error" };
    try {
      const currentUrl = new URL(this.cfg.redirectUri);
      currentUrl.search = query;
      const tokens = await client.authorizationCodeGrant(this.config, currentUrl, {
        pkceCodeVerifier: login.verifier,
        expectedState: login.state,
        expectedNonce: login.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) return { ok: false, reason: "oidc_error" };

      const amr = asStringList(claims.amr) ?? [];
      if (this.cfg.requiredAmr && !amr.includes(this.cfg.requiredAmr)) {
        return { ok: false, reason: "amr_missing" };
      }

      let groups = asStringList(claims[this.cfg.groupsClaim]);
      if (!groups) {
        const info = await client.fetchUserInfo(this.config, tokens.access_token, claims.sub);
        groups = asStringList((info as Record<string, unknown>)[this.cfg.groupsClaim]) ?? [];
      }
      const { roles, teams } = mapGroups(groups, this.cfg);
      if (roles.length === 0) return { ok: false, reason: "no_role" };

      const str = (v: unknown, max = LIMITS.displayNameChars): string | undefined =>
        typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;
      const email = str(claims.email, LIMITS.shortTextChars);
      const department = str(claims.department, LIMITS.shortTextChars);
      const user: Technician = {
        id: `oidc:${claims.sub}`.slice(0, LIMITS.idChars),
        displayName: str(claims.name) ?? str(claims.preferred_username) ?? email ?? String(claims.sub).slice(0, LIMITS.displayNameChars),
        ...(email ? { email } : {}),
        ...(department ? { department } : {}),
        teams,
        roles,
      };
      return { ok: true, user, amr, returnTo: login.returnTo };
    } catch (err) {
      this.opts.logger.warn("OIDC callback failed", { error: err instanceof Error ? err.message : String(err) });
      return { ok: false, reason: "oidc_error" };
    }
  }
}
