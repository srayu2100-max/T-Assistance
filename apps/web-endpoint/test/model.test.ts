import { createPublicKey, verify, webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateDeviceKey, helloProofData, signHello } from "../src/crypto.js";
import { ConsentModel, bannerText, buildJoinRequest, normalizeCode, promptText, webCapabilities } from "../src/model.js";

const tech = (name: string) => ({ displayName: name, teams: [] });

describe("banner text", () => {
  it("names everyone who can see the screen", () => {
    expect(bannerText([])).toBe("Your screen is not being shared");
    expect(bannerText(["Alice"])).toBe("Your screen is shared with Alice");
    expect(bannerText(["Alice", "Bob"])).toBe("Your screen is shared with Alice, Bob");
  });
});

describe("prompt text (consent matrix)", () => {
  it("matches design 5.3 for the capabilities a browser has", () => {
    expect(promptText("view", "Alice")).toBe("Show your screen to Alice");
    expect(promptText("chat", "Alice")).toBe("Chat with Alice");
    expect(promptText("shell", "Alice")).toMatch(/not available in the browser/);
  });
  it("offers only view and chat", () => {
    expect(webCapabilities(["view", "chat", "shell", "files_push", "sysinfo", "files_pull"])).toEqual(["view", "chat"]);
  });
});

describe("join request builder", () => {
  const jwk = { kty: "EC", crv: "P-256", x: "xx", y: "yy" };
  it("normalises the code and sends only the public key", () => {
    expect(normalizeCode("123 456-789")).toBe("123456789");
    expect(normalizeCode("12345678")).toBeNull();
    expect(normalizeCode("12345678a")).toBeNull();
    const r = buildJoinRequest("123 456 789", { ...jwk, d: "PRIVATE" } as never);
    expect(r).toEqual({ code: "123456789", endpoint: { kind: "web", platform: "web" }, deviceKey: jwk });
    expect(JSON.stringify(r)).not.toContain("PRIVATE");
    expect(buildJoinRequest("nope", jwk)).toBeNull();
  });
});

describe("ConsentModel", () => {
  it("shares only with participants who were granted view while a capture is active", () => {
    const m = new ConsentModel();
    m.approve("a", tech("Alice"), ["view", "chat"]);
    m.approve("b", tech("Bob"), ["chat"]);
    expect(m.mayView("a")).toBe(false); // no capture yet
    m.screenActive = true;
    expect(m.mayView("a")).toBe(true);
    expect(m.mayView("b")).toBe(false);
    expect(m.mayView("nobody")).toBe(false);
    expect(m.viewers()).toEqual(["Alice"]);
    expect(m.mayChat("b")).toBe(true);
  });
  it("drops capabilities a browser cannot provide, even if granted", () => {
    const m = new ConsentModel();
    m.approve("a", tech("Alice"), ["chat", "shell", "files_pull"] as never);
    expect(m.grantedTo("a")).toEqual(["chat"]);
  });
  it("stop removes view for everyone and keeps chat", () => {
    const m = new ConsentModel();
    m.approve("a", tech("Alice"), ["view", "chat"]);
    m.approve("b", tech("Bob"), ["view"]);
    m.screenActive = true;
    expect(m.revokeViewForAll().sort()).toEqual(["a", "b"]);
    expect(m.screenActive).toBe(false);
    expect(m.viewers()).toEqual([]);
    expect(m.grantedTo("a")).toEqual(["chat"]);
    expect(m.needsCapture()).toBe(false);
  });
  it("revoke and remove", () => {
    const m = new ConsentModel();
    m.approve("a", tech("Alice"), ["view", "chat"]);
    expect(m.revoke("a", "view")).toEqual(["chat"]);
    expect(m.revoke("zzz", "view")).toEqual([]);
    m.remove("a");
    expect(m.hasAny()).toBe(false);
  });
});

describe("device key and hello proof", () => {
  it("keeps the private key non-extractable and signs the exact message the server verifies", async () => {
    const key = await generateDeviceKey();
    await expect(webcrypto.subtle.exportKey("jwk", key.privateKey)).rejects.toThrow();
    expect(Object.keys(key.publicJwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    const proof = await signHello(key.privateKey, "sess-1", "nonce-abc");
    const sig = Buffer.from(proof, "base64url");
    expect(sig.length).toBe(64); // IEEE P1363: r || s
    const ok = verify("sha256", Buffer.from(helloProofData("sess-1", "nonce-abc")), { key: createPublicKey({ key: key.publicJwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, sig);
    expect(ok).toBe(true);
    expect(Buffer.from(helloProofData("sess-1", "nonce-abc")).toString()).toBe("tassist-hello-v1\nsess-1\nnonce-abc");
    // a different session or nonce does not verify
    const bad = verify("sha256", Buffer.from(helloProofData("sess-2", "nonce-abc")), { key: createPublicKey({ key: key.publicJwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, sig);
    expect(bad).toBe(false);
  });
});
