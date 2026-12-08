import type { NextFunction, Request, Response } from "express";
import type { Technician } from "@t-assistance/protocol";

declare module "express-serve-static-core" {
  interface Request {
    technician?: Technician;
  }
}

/**
 * STUB. Technician authentication is not implemented.
 *
 * TODO: verify an OIDC ID token from the company identity provider with a
 * maintained library (signature, issuer, audience, expiry, nonce), map groups
 * to roles, and require MFA through the provider. Do not hand-roll token
 * verification.
 *
 * Until then every technician route answers 501, so the service cannot be
 * used to open sessions by anyone who can reach it.
 */
export function requireTechnician(_req: Request, res: Response, _next: NextFunction): void {
  res.status(501).json({
    error: "not_implemented",
    message: "Technician sign-in (OIDC) is not implemented yet.",
  });
}
