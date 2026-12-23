// The Talio licence report of the installed agent (src/licence.ts): the licence file is checked with Talio's public keys,
// and the report sends only the install number, the computer's name, the system, the version and the licence file.
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installId, readLicence, reportOnce } from "../src/licence.js";

const test = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = test.publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
const file = (o: Record<string, unknown>) => { const payload = Buffer.from(JSON.stringify({ v: 1, app: 1, id: "TAP-2026-000004", product: "tassist", customer: "Lotus Hotel", count: "device", devices: 20, issued: "2026-12-23", expires: "2099-01-01", ...o })).toString("base64url");
  return JSON.stringify({ talio_licence: 1, payload, sig: sign("sha256", Buffer.from(payload), { key: test.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") }); };

describe("Talio licence report", () => {
  afterEach(() => { delete process.env.TALIO_LICENCE_TEST_DIR; });
  it("reads a T-Assistance licence and refuses the rest", async () => {
    expect((await readLicence(file({}), [jwk])).state).toBe("licensed");
    expect((await readLicence(file({ product: "tplay" }), [jwk])).state).toBe("other_app");
    expect((await readLicence(file({ expires: "2020-01-01" }), [jwk])).state).toBe("ended");
    expect((await readLicence(file({}))).state).toBe("invalid");                  // the real keys did not sign it
    expect((await readLicence("", [jwk])).state).toBe("none");
    expect((await readLicence("hello", [jwk])).state).toBe("invalid");
    const suite = file({ app: undefined, product: undefined, apps: ["hrm", "tassist"] });
    expect((await readLicence(suite, [jwk])).state).toBe("licensed");
  });
  it("keeps one install number", () => {
    const d = mkdtempSync(join(tmpdir(), "tl-"));
    expect(installId(d)).toBe(installId(d));
  });
  it("reports only the install, the computer, the version and the licence file", async () => {
    const d = mkdtempSync(join(tmpdir(), "tl-")); process.env.TALIO_LICENCE_TEST_DIR = d;
    writeFileSync(join(d, "tassist.lic"), file({}));
    const sent: Record<string, unknown>[] = [], logged: unknown[] = [];
    const fetchImpl = (async (_u: string, o: { body: string }) => { sent.push(JSON.parse(o.body)); return new Response(JSON.stringify({ ok: true, state: "licensed" })); }) as unknown as typeof fetch;
    const r = await reportOnce({ version: "0.1.0", dataDir: d, fetchImpl, log: (e) => logged.push(e) });
    expect(r.ok).toBe(true);
    expect(Object.keys(sent[0]!).sort()).toEqual(["device", "install", "licence", "os", "product", "site", "version"]);
    expect(sent[0]!.product).toBe("tassist");
    expect(String(sent[0]!.licence)).toContain("talio_licence");
    expect(logged).toHaveLength(1);
    const off = await reportOnce({ version: "0.1.0", dataDir: d, fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch });
    expect(off.ok).toBe(false);
  });
});
