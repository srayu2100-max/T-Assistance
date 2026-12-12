import { createHash, randomBytes } from "node:crypto";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIMITS, computeSasCommitment, newSasNonce, type CtlEvent, type CtlRequest } from "@t-assistance/protocol";
import { createDtlsIdentity, type DtlsIdentity } from "../../../agents/node-agent/src/dtls.js";
import { AgentClient, AgentError, type PeerConnectionCtor } from "../src/index.js";

const Ctor = RTCPeerConnection as unknown as PeerConnectionCtor;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A scripted stand-in for the agent: speaks just enough ctl protocol to test the client. */
class StubAgent {
  pc: RTCPeerConnection;
  ctl?: RTCDataChannel;
  requests: CtlRequest[] = [];
  frames: number[] = [];
  received: Uint8Array[] = [];
  onRequest: (r: CtlRequest) => void = () => undefined;
  onFileFrame: (label: string, chunk: Uint8Array, ch: RTCDataChannel) => void = () => undefined;

  send(ev: CtlEvent): void {
    this.ctl!.send(JSON.stringify(ev));
  }

  constructor(
    readonly hello: Extract<CtlEvent, { t: "hello" }>,
    readonly identity: DtlsIdentity,
  ) {
    this.pc = new (Ctor as unknown as new (c?: RTCConfiguration) => RTCPeerConnection)({ iceServers: [], ...identity.rtcConfig } as RTCConfiguration);
    this.pc.ondatachannel = (e) => {
      const ch = e.channel;
      ch.binaryType = "arraybuffer";
      if (ch.label === "ctl") {
        this.ctl = ch;
        ch.onmessage = (m) => {
          const r = JSON.parse(String(m.data)) as CtlRequest;
          this.requests.push(r);
          this.onRequest(r);
        };
        const hello = () => this.send(this.hello);
        if (ch.readyState === "open") hello();
        else ch.onopen = hello;
      } else {
        ch.onmessage = (m) => {
          const chunk = new Uint8Array(m.data as ArrayBuffer);
          this.frames.push(chunk.length);
          this.onFileFrame(ch.label, chunk, ch);
        };
      }
    };
  }
}

const HELLO: Extract<CtlEvent, { t: "hello" }> = {
  t: "hello",
  agentVersion: "stub",
  platform: "linux",
  shells: ["sh"],
  effective: ["chat", "sysinfo", "shell", "files_push", "files_pull"],
  sasConfirmed: true,
  maxFileBytes: 100 * 1024 * 1024,
};

interface PairOptions {
  /** Overrides what the stub commits to (a relay that swapped the certificate after the commitment). */
  commitTo?: (identity: DtlsIdentity, nonce: string) => Promise<string>;
  nonce?: (real: string) => string;
}

async function pair(po: PairOptions = {}) {
  const identity = await createDtlsIdentity();
  const stub = new StubAgent(HELLO, identity);
  const nonce = newSasNonce();
  const client: AgentClient = new AgentClient({
    RTCPeerConnection: Ctor,
    sendSignal: (m) => {
      if (m.type === "commit_request") {
        void (async () => {
          const commitment = po.commitTo ? await po.commitTo(identity, nonce) : await computeSasCommitment(identity.fingerprint, nonce);
          await client.handleSignal({ type: "commit", from: "endpoint", commitment });
        })();
      } else if (m.type === "offer") {
        void (async () => {
          await stub.pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
          const ans = await stub.pc.createAnswer();
          await stub.pc.setLocalDescription(ans);
          await client.handleSignal({ type: "answer", from: "endpoint", sdp: stub.pc.localDescription!.sdp, nonce: po.nonce ? po.nonce(nonce) : nonce });
        })();
      } else {
        void stub.pc.addIceCandidate({ candidate: m.candidate.candidate, sdpMid: m.candidate.sdpMid ?? null, sdpMLineIndex: m.candidate.sdpMLineIndex ?? null }).catch(() => undefined);
      }
    },
  });
  stub.pc.onicecandidate = (e) => {
    if (e.candidate) void client.handleSignal({ type: "ice", from: "endpoint", candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex } });
  };
  const hello = await client.connect(15_000);
  return { stub, client, hello };
}

let current: { client: AgentClient; stub: StubAgent } | undefined;
afterEach(() => {
  current?.client.close();
  current?.stub.pc.close();
  current = undefined;
});

describe("AgentClient against a stub agent (real loopback WebRTC)", () => {
  it("connects, receives hello and computes a 6-digit SAS", async () => {
    current = await pair();
    expect(current.client.hello?.agentVersion).toBe("stub");
    expect(current.client.sas).toMatch(/^\d{6}$/);
    expect(current.client.formattedSas()).toMatch(/^\d{3} \d{3}$/);
    expect(current.client.effective).toContain("shell");
  });

  it("on* handlers return an unsubscribe and are not called afterwards (audit M4)", async () => {
    current = await pair();
    const { client, stub } = current;
    const seen: string[] = [];
    const off = client.onChat((t) => seen.push(`a:${t}`));
    client.onChat((t) => seen.push(`b:${t}`));
    stub.send({ t: "chat", id: "c1", text: "one" });
    await vi.waitFor(() => expect(seen).toEqual(["a:one", "b:one"]));
    off();
    off(); // idempotent
    stub.send({ t: "chat", id: "c2", text: "two" });
    await vi.waitFor(() => expect(seen).toEqual(["a:one", "b:one", "b:two"]));
    for (const sub of [client.onCaps(() => undefined), client.onClose(() => undefined), client.onError(() => undefined), client.onTrack(() => undefined), client.onSas(() => undefined)]) {
      expect(typeof sub).toBe("function");
      sub();
    }
  });

  it("sends commit_request first and creates no offer until the commitment arrived", async () => {
    const sent: string[] = [];
    const client: AgentClient = new AgentClient({ RTCPeerConnection: Ctor, sendSignal: (m) => void sent.push(m.type) });
    const p = client.connect(400).catch((e) => e);
    await new Promise((r) => setTimeout(r, 150));
    expect(sent).toEqual(["commit_request"]);
    expect(((await p) as AgentError).code).toBe("timeout");
    expect(sent).not.toContain("offer");
    client.close();
  });

  it("generates a fresh certificate for each round, only after the commitment arrived (review N4)", async () => {
    const order: string[] = [];
    const configs: RTCConfiguration[] = [];
    class Spy extends (Ctor as unknown as new (c?: RTCConfiguration) => RTCPeerConnection) {
      static generateCertificate = async () => (order.push("generate"), { fake: order.length } as unknown as RTCCertificate);
      constructor(c?: RTCConfiguration) {
        // the fake certificate cannot be given to the native stack; record it and build a normal connection
        configs.push(c ?? {});
        super({ iceServers: [] });
        order.push("pc");
      }
    }
    for (let round = 0; round < 2; round++) {
      const client: AgentClient = new AgentClient({
        RTCPeerConnection: Spy as unknown as PeerConnectionCtor,
        sendSignal: (m) => {
          order.push(m.type);
          if (m.type === "commit_request") void client.handleSignal({ type: "commit", from: "endpoint", commitment: "ab".repeat(32) });
        },
      });
      await client.connect(300).catch(() => undefined);
      client.close();
    }
    expect(order.slice(0, 3)).toEqual(["commit_request", "generate", "pc"]);
    expect(order.indexOf("offer")).toBeGreaterThan(order.indexOf("pc"));
    expect(order.filter((x) => x === "generate")).toHaveLength(2);
    expect(configs[0]!.certificates).toHaveLength(1);
    expect(configs[1]!.certificates![0]).not.toBe(configs[0]!.certificates![0]);
  });

  it("refuses an answer whose certificate is not the one committed to (a relay swapped it)", async () => {
    // The commitment names another fingerprint, as it would if the server replaced the endpoint's certificate.
    const other = await createDtlsIdentity();
    const err = await pair({ commitTo: (_id, nonce) => computeSasCommitment(other.fingerprint, nonce) }).catch((e) => e);
    expect((err as AgentError).code).toBe("sas_commitment_failed");
  });

  it("refuses an answer whose revealed nonce is not the committed one", async () => {
    const err = await pair({ nonce: () => "0".repeat(32) }).catch((e) => e);
    expect((err as AgentError).code).toBe("sas_commitment_failed");
  });

  it("push: sends exactly the file in chunks of at most 16 KiB and reports the agent's save", async () => {
    const { stub, client } = (current = await pair());
    const data = new Uint8Array(randomBytes(5 * 1024 * 1024 + 123));
    let got = 0;
    stub.onRequest = (r) => {
      if (r.t === "file.push.offer") {
        expect(r.size).toBe(data.length);
        expect(r.sha256).toBe(sha(data));
        stub.send({ t: "file.push.ready", id: r.id, transferId: r.transferId, chunkBytes: 1 << 20 }); // asks for more than allowed
      }
    };
    stub.onFileFrame = (_label, chunk) => {
      stub.received.push(chunk);
      got += chunk.length;
      if (got === data.length) {
        const r = stub.requests.find((x) => x.t === "file.push.offer") as Extract<CtlRequest, { t: "file.push.offer" }>;
        stub.send({ t: "file.push.done", transferId: r.transferId, savedAs: "x.bin", sha256: sha(Buffer.concat(stub.received)) });
      }
    };
    const progress: number[] = [];
    const res = await client.push("x.bin", data, { onProgress: (s) => progress.push(s) });
    expect(res.savedAs).toBe("x.bin");
    expect(Math.max(...stub.frames)).toBeLessThanOrEqual(LIMITS.fileChunkBytes);
    expect(stub.frames.length).toBe(Math.ceil(data.length / LIMITS.fileChunkBytes));
    expect(Buffer.concat(stub.received).equals(Buffer.from(data))).toBe(true);
    expect(progress.at(-1)).toBe(data.length);
  }, 30_000);

  it("push: an error from the agent rejects with its code and never leaves a hanging request", async () => {
    const { stub, client } = (current = await pair());
    stub.onRequest = (r) => {
      if (r.t === "file.push.offer") stub.send({ t: "error", id: r.id, transferId: r.transferId, code: "unsafe_path", message: "no" });
    };
    const err = await client.push("../x", new Uint8Array(10)).catch((e) => e as AgentError);
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("unsafe_path");
  });

  function servePull(stub: StubAgent, data: Uint8Array, opts: { channelFirst?: boolean; hash?: string; extra?: number } = {}) {
    stub.onRequest = (r) => {
      if (r.t !== "file.pull.request") return;
      const transferId = "tr-" + Math.random().toString(36).slice(2);
      const offer: CtlEvent = { t: "file.pull.offer", id: r.id, transferId, name: "f.bin", size: data.length, sha256: opts.hash ?? sha(data) };
      const sendData = () => {
        const ch = stub.pc.createDataChannel(`file:${transferId}`, { ordered: true });
        ch.binaryType = "arraybuffer";
        ch.onopen = () => {
          // Extra bytes go first so the overrun is detected deterministically on the last real chunk.
          if (opts.extra) ch.send(new Uint8Array(opts.extra));
          for (let o = 0; o < data.length; o += LIMITS.fileChunkBytes) ch.send(data.slice(o, o + LIMITS.fileChunkBytes));
        };
      };
      if (opts.channelFirst) {
        sendData();
        setTimeout(() => stub.send(offer), 400); // channel and bytes arrive before the offer
      } else {
        stub.send(offer);
        sendData();
      }
    };
  }

  it("pull: collects bytes and verifies the SHA-256 (offer first)", async () => {
    const { stub, client } = (current = await pair());
    const data = new Uint8Array(randomBytes(200_000));
    servePull(stub, data);
    const r = await client.pull("/some/file");
    expect(Buffer.from(r.data).equals(Buffer.from(data))).toBe(true);
    expect(r.sha256).toBe(sha(data));
    expect(r.name).toBe("f.bin");
  });

  it("pull: buffers a file channel that arrives before file.pull.offer", async () => {
    const { stub, client } = (current = await pair());
    const data = new Uint8Array(randomBytes(100_000));
    servePull(stub, data, { channelFirst: true });
    const r = await client.pull("/some/file");
    expect(Buffer.from(r.data).equals(Buffer.from(data))).toBe(true);
  });

  it("pull: a wrong hash is rejected and the bytes are discarded", async () => {
    const { stub, client } = (current = await pair());
    servePull(stub, new Uint8Array(randomBytes(5000)), { hash: "0".repeat(64) });
    const err = (await client.pull("/p").catch((e) => e)) as AgentError;
    expect(err.code).toBe("hash_mismatch");
  });

  it("pull: more bytes than announced is rejected", async () => {
    const { stub, client } = (current = await pair());
    servePull(stub, new Uint8Array(randomBytes(5000)), { extra: 100 });
    const err = (await client.pull("/p").catch((e) => e)) as AgentError;
    expect(err.code).toBe("too_large");
  });

  it("pull: a decline from the employee rejects", async () => {
    const { stub, client } = (current = await pair());
    stub.onRequest = (r) => {
      if (r.t === "file.pull.request") stub.send({ t: "error", id: r.id, code: "declined_by_employee", message: "no" });
    };
    expect(((await client.pull("/p").catch((e) => e)) as AgentError).code).toBe("declined_by_employee");
  });

  it("shell: streams output, resolves on exit, and cancel sends shell.cancel", async () => {
    const { stub, client } = (current = await pair());
    stub.onRequest = (r) => {
      if (r.t === "shell.exec") {
        stub.send({ t: "shell.started", id: r.id });
        stub.send({ t: "shell.output", id: r.id, stream: "stdout", data: "hi\n", seq: 0 });
        stub.send({ t: "shell.exit", id: r.id, exitCode: 0, signal: null, timedOut: false, truncated: false, durationMs: 3 });
      }
    };
    let out = "";
    const h = client.exec("sh", "echo hi", { onOutput: (_s, d) => (out += d) });
    expect((await h.done).exitCode).toBe(0);
    expect(out).toBe("hi\n");
    h.cancel();
    await new Promise((r) => setTimeout(r, 200));
    expect(stub.requests.some((x) => x.t === "shell.cancel" && x.id === h.id)).toBe(true);
  });

  it("unmatched errors reach onError; invalid agent messages are ignored", async () => {
    const { stub, client } = (current = await pair());
    const errs: AgentError[] = [];
    client.onError((e) => errs.push(e));
    stub.ctl!.send("not json");
    stub.ctl!.send(JSON.stringify({ t: "shell.exit", id: "x" })); // fails the strict schema
    stub.send({ t: "error", code: "not_granted", message: "nope" });
    await new Promise((r) => setTimeout(r, 300));
    expect(errs.map((e) => e.code)).toEqual(["not_granted"]);
  });

  it("closing rejects pending requests", async () => {
    const { client } = (current = await pair());
    const p = client.sysinfo(5000).catch((e) => e as AgentError);
    client.close();
    expect(((await p) as AgentError).code).toBe("session_ended");
  });
});
