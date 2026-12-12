// T5: the agent's TalioTransport against transcripts copied from Talio (supabase/functions/talio-tassist/test-vectors/*.json,
// written by scripts/tassist-vectors.mjs there). The replies are real answers of the talio-tassist function; `expect` is what the
// agent must send. Refresh the copies when Talio's vectors change.
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TaJoinResponseSchema, TaPollResponseSchema, TaSendResponseSchema, TaJoinRequestSchema, TaSendRequestSchema, PROTOCOL_VERSION } from "@t-assistance/protocol";
import { TalioTransport, SignalClosed } from "../src/transport.js";
import { loadAgentConfig, ConfigError } from "../src/config.js";

const vec = (n: string) => JSON.parse(readFileSync(new URL(`./talio-vectors/${n}.json`, import.meta.url), "utf8")).step;
const BASE = "https://x.invalid/functions/v1/talio-tassist", TENANT = "AAAAAAAAAAAAAAAA";
const cfg = { dev: false, serverUrl: BASE, transport: "talio" as const, tenant: TENANT, requireSas: true, maxFileBytes: 1, downloadDir: null };
const proofOk = async (h: Record<string, string>, body: string, pub: CryptoKey, session: string, action: string) => {
  const digest = Buffer.from(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(body))).toString("hex");
  const raw = Buffer.from(h["x-ta-proof"]!, "base64url");
  return raw.length === 64 && (await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, raw, new TextEncoder().encode(`tassist-http-v2\n${action}\n${session}\n${h["x-ta-counter"]}\n${digest}`)));
};

describe("TalioTransport against the Talio vectors", () => {
  it("the server's replies are valid protocol 2 envelopes", () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(TaJoinResponseSchema.safeParse(vec("join").reply.body).success).toBe(true);
    expect(TaPollResponseSchema.safeParse(vec("poll").reply.body).success).toBe(true);
    expect(TaSendResponseSchema.safeParse(vec("send").reply.body).success).toBe(true);
    expect(TaSendRequestSchema.safeParse(vec("send").request).success).toBe(true);
  });

  it("joins, proves every call, turns the first snapshot into the welcome and relays sends", async () => {
    const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const calls: Array<{ action: string; headers: Record<string, string>; body: string }> = [];
    let polls = 0;
    const fetchFn = (async (url: string, init: any) => {
      const action = String(url).slice(BASE.length + 1), headers = init.headers as Record<string, string>;
      calls.push({ action, headers, body: init.body });
      const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (action === "join") return reply(200, vec("join").reply.body);
      if (action === "endpoint.ice-servers") return reply(200, vec("ice-servers").reply.body);
      if (action === "endpoint.send") return reply(200, vec("send").reply.body);
      if (action === "endpoint.poll") { polls++; if (polls === 1) return reply(200, vec("poll").reply.body); await new Promise((r) => setTimeout(r, 30)); return reply(200, { msgs: [], next: vec("poll").reply.body.next, live: polls < 4 }); }
      return reply(404, {});
    }) as unknown as typeof fetch;
    const t = new TalioTransport(cfg as any, () => pair.privateKey, fetchFn);

    const j = await t.join({ code: "123456789", endpoint: { kind: "agent", platform: "windows" }, deviceKey: { kty: "EC", crv: "P-256", x: "x", y: "y" } });
    const sent = JSON.parse(calls[0]!.body);
    expect(calls[0]!.action).toBe("join");
    expect(Object.keys(sent).sort()).toEqual([...vec("join").expect.bodyKeys].sort());
    expect(sent.protocol).toBe(2);
    expect(sent.tenant).toMatch(new RegExp(vec("join").expect.tenantPattern));
    expect(TaJoinRequestSchema.safeParse({ ...sent, endpoint: { kind: "agent", platform: "windows" }, deviceKey: { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) } }).success).toBe(true);
    const sessionId = j.body!.sessionId as string;
    t.setSession(sessionId, j.body!.endpointToken as string);

    expect(Array.isArray(await t.iceServers())).toBe(true);

    const got: any[] = []; let closed = 0;
    const link = await t.connect({ onMessage: (m) => got.push(m), onInvalid: () => undefined, onClose: (c) => (closed = c) });
    await new Promise((r) => setTimeout(r, 20));
    expect(got[0].type).toBe("welcome");                                   // the first snapshot, as over a WebSocket
    expect(got[0].session.id).toBe(sessionId);
    expect(got.slice(1).map((m) => m.type)).toContain("participant_request"); // held until after the welcome

    expect(link.send({ type: "consent", participantId: vec("send").request.msgs[0].participantId, granted: ["view", "chat"] } as any)).toBe(true);
    await new Promise((r) => setTimeout(r, 120));
    await link.close({ sendEnd: false });

    const pub = pair.publicKey, counters: number[] = [];
    for (const c of calls.filter((x) => x.action.startsWith("endpoint."))) {
      for (const h of vec("poll").expect.headers) expect(c.headers[h], `${c.action} ${h}`).toBeTruthy();
      expect(c.headers.authorization).toBe("Bearer test-endpoint-token");
      expect(c.headers["x-ta-session"]).toBe(sessionId);
      expect(await proofOk(c.headers, c.body, pub, sessionId, c.action), `${c.action} proof`).toBe(true);
      counters.push(Number(c.headers["x-ta-counter"]));
    }
    expect(counters).toEqual([...counters].sort((a, b) => a - b));
    expect(new Set(counters).size).toBe(counters.length);                  // strictly increasing, never reused
    const send = calls.find((c) => c.action === "endpoint.send")!;
    expect(Object.keys(JSON.parse(send.body))).toEqual(vec("send").expect.bodyKeys);
    expect(vec("send").expect.msgTypes).toContain(JSON.parse(send.body).msgs[0].type);
    expect(closed).toBeGreaterThanOrEqual(0);
  });

  it("sends go out one at a time, in order, however fast they are queued (review M3), and the proof covers the action (L3)", async () => {
    const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const seen: number[] = []; let inFlight = 0, maxInFlight = 0; const calls: Array<{ action: string; headers: Record<string, string>; body: string }> = [];
    const fetchFn = (async (url: string, init: any) => {
      const action = String(url).slice(BASE.length + 1);
      calls.push({ action, headers: init.headers, body: init.body });
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 10)));   // replies of different speed
      inFlight--; seen.push(Number((init.headers as Record<string, string>)["x-ta-counter"]));
      return new Response(JSON.stringify(vec("send").reply.body), { status: 200 });
    }) as unknown as typeof fetch;
    const t = new TalioTransport(cfg as any, () => pair.privateKey, fetchFn);
    t.setSession("s1", "tok");
    const link = await (async () => { (t as any).stopped = false; return { send: (m: unknown) => (t as any).send(m, { onMessage: () => undefined }) }; })();
    await Promise.all(Array.from({ length: 10 }, (_, i) => link.send({ type: "chat", participantId: "p", text: String(i) })));
    expect(maxInFlight).toBe(1);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen).toHaveLength(10);
    expect(await proofOk(calls[0]!.headers, calls[0]!.body, pair.publicKey, "s1", "endpoint.send")).toBe(true);
    expect(await proofOk(calls[0]!.headers, calls[0]!.body, pair.publicKey, "s1", "endpoint.poll")).toBe(false);   // another action: not valid
  });

  it("a refused proof ends the connection with 4403 and is not retried", async () => {
    const pair = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    let n = 0;
    const t = new TalioTransport(cfg as any, () => pair.privateKey, (async () => { n++; return new Response(JSON.stringify(vec("denied").reply.body), { status: vec("denied").reply.status }); }) as any);
    t.setSession("s", "tok");
    await expect(t.connect({ onMessage: () => undefined, onInvalid: () => undefined, onClose: () => undefined })).rejects.toBeInstanceOf(SignalClosed);
    expect(n).toBe(1);
  });
});

describe("config: transport and tenant", () => {
  const load = (f: unknown) => loadAgentConfig({ fileContents: f, env: {}, home: "/home/u" });
  it("defaults to ws, accepts talio with a tenant key, and refuses the rest", () => {
    expect(load({ serverUrl: "https://a.example.com" }).transport).toBe("ws");
    expect(load({ serverUrl: "https://a.example.com", transport: "talio", tenant: TENANT })).toMatchObject({ transport: "talio", tenant: TENANT });
    expect(load({ serverUrl: "https://a.example.com", transport: "talio" }).tenant).toBeUndefined();   // W1b: the support build has no tenant (it joins by link, then remembers the company)
    expect(() => load({ serverUrl: "https://a.example.com", transport: "talio", tenant: "short" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", transport: "carrier-pigeon" })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "https://a.example.com", tenant: TENANT })).toThrow(ConfigError);
    expect(() => load({ serverUrl: "http://localhost:1", transport: "talio", tenant: TENANT })).toThrow(ConfigError);
  });
});
