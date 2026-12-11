import { HELLO_PROOF_DOMAIN, type JsonWebKeyLike } from "@t-assistance/protocol";

export interface DeviceKey {
  /** Non-extractable: the browser never lets script read it. */
  privateKey: CryptoKey;
  publicJwk: JsonWebKeyLike;
}

/** ECDSA P-256 key pair; the private key is not extractable. */
export async function generateDeviceKey(): Promise<DeviceKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, publicJwk: { kty: String(jwk.kty), crv: String(jwk.crv), x: String(jwk.x), y: String(jwk.y) } };
}

export function helloProofData(sessionId: string, nonce: string): Uint8Array {
  return new TextEncoder().encode(HELLO_PROOF_DOMAIN + sessionId + "\n" + nonce);
}

function b64url(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** base64url IEEE P1363 ECDSA-SHA256 signature over the hello proof data (WebCrypto's native format). */
export async function signHello(key: CryptoKey, sessionId: string, nonce: string): Promise<string> {
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, helloProofData(sessionId, nonce) as BufferSource);
  return b64url(sig);
}
