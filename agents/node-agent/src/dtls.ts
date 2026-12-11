import "reflect-metadata";
import { createHash, webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";

/**
 * A DTLS identity the agent fixes BEFORE it sees the technician's offer, so it can commit to the
 * certificate fingerprint first (commit-before-reveal, see protocol/sas.ts). The certificate is made
 * by @peculiar/x509 (no hand-written ASN.1); libdatachannel then uses it for the handshake and
 * checks the peer against the SDP fingerprints.
 */
export interface DtlsIdentity {
  /** "AA:BB:..." SHA-256 over the certificate, as it appears in the SDP. */
  fingerprint: string;
  /** Extra RTCConfiguration fields understood by node-datachannel's native peer connection. */
  rtcConfig: { certificatePemFile: string; keyPemFile: string };
}

export type DtlsIdentityFactory = () => Promise<DtlsIdentity>;

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

function pem(label: string, der: Uint8Array): string {
  const b64 = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

export async function createDtlsIdentity(): Promise<DtlsIdentity> {
  const alg = { name: "ECDSA", namedCurve: "P-256" } as const;
  const keys = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: Buffer.from(webcrypto.getRandomValues(new Uint8Array(8))).toString("hex").replace(/^([89a-f])/, "0$1"),
    name: "CN=t-assistance",
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 24 * 3600_000),
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    keys,
  });
  const der = new Uint8Array(cert.rawData);
  const digest = createHash("sha256").update(der).digest("hex").toUpperCase();
  const fingerprint = digest.match(/../g)!.join(":");
  const pkcs8 = new Uint8Array(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey));
  return { fingerprint, rtcConfig: { certificatePemFile: pem("CERTIFICATE", der), keyPemFile: pem("PRIVATE KEY", pkcs8) } };
}
