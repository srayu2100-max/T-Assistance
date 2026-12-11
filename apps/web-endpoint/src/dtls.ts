import { normalizeFingerprint } from "@t-assistance/protocol";

/** A DTLS certificate fixed before the offer arrives, so the endpoint can commit to its fingerprint first. */
export interface DtlsIdentity {
  /** "AA:BB:..." SHA-256 fingerprint exactly as it will appear in the SDP. */
  fingerprint: string;
  /** Extra RTCConfiguration fields (browsers: `certificates`). */
  rtcConfig: Record<string, unknown>;
}

/** Browser implementation: RTCPeerConnection.generateCertificate (ECDSA P-256), reused for exactly one connection. */
export async function createBrowserDtlsIdentity(): Promise<DtlsIdentity> {
  const cert = await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" } as EcKeyGenParams);
  const fp = cert.getFingerprints().find((f) => f.algorithm?.toLowerCase() === "sha-256");
  const fingerprint = fp?.value ? normalizeFingerprint(fp.value) : null;
  if (!fingerprint) throw new Error("This browser did not give a SHA-256 certificate fingerprint");
  return { fingerprint, rtcConfig: { certificates: [cert] } };
}
