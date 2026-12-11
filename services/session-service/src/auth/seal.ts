import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * AES-256-GCM sealing for the short-lived OIDC login cookie (state, nonce, PKCE verifier).
 * The key is derived from SESSION_SECRET with HKDF; format: base64url(iv | tag | ciphertext).
 */
function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "tassist-seal-v1", "oidc-login-cookie", 32));
}

export function seal(secret: string, payload: unknown, ttlMs: number, now: number = Date.now()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const plaintext = Buffer.from(JSON.stringify({ exp: now + ttlMs, p: payload }), "utf8");
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
}

export function unseal<T>(secret: string, sealed: string, now: number = Date.now()): T | undefined {
  try {
    const buf = Buffer.from(sealed, "base64url");
    if (buf.length < 12 + 16 + 1) return undefined;
    const decipher = createDecipheriv("aes-256-gcm", key(secret), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const pt = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
    const obj = JSON.parse(pt.toString("utf8")) as { exp: number; p: T };
    if (typeof obj.exp !== "number" || obj.exp < now) return undefined;
    return obj.p;
  } catch {
    return undefined;
  }
}
