export const config = {
  port: Number(process.env.PORT ?? 8080),
  publicUrl: process.env.PUBLIC_URL ?? "http://localhost:8080",
  sessionCodeTtlSeconds: Number(process.env.SESSION_CODE_TTL_SECONDS ?? 600),
  turnUrls: (process.env.TURN_URLS ?? "").split(",").filter(Boolean),
  turnSharedSecret: process.env.TURN_SHARED_SECRET ?? "",
  oidc: {
    issuerUrl: process.env.OIDC_ISSUER_URL ?? "",
    clientId: process.env.OIDC_CLIENT_ID ?? "",
  },
};
