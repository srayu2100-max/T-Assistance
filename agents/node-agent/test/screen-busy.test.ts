import { describe, expect, it } from "vitest";
import type { CtlEvent } from "@t-assistance/protocol";
import { osRefusal, ScreenService, type ScreenHost } from "../src/ops/screen.js";

describe("a second technician asking for a screen that is being viewed", () => {
  it("is told who is viewing it", async () => {
    const sent: Array<[string, CtlEvent]> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const host = {
      log: { append: () => undefined },
      policy: { mayPerform: () => ({ ok: true }) },
      ui: {},
      platform: "linux",
      allowSynthetic: true,
      makeHelper: () => {
        throw new Error("no helper in this test");
      },
      opAuthorize: async () => (await gate, { ok: false as const, code: "not_authorized_by_server" as const }),
      opResult: () => undefined,
      nameOf: (pid: string) => (pid === "p1" ? "Somchai" : "Dara"),
      sendCtl: (pid: string, ev: CtlEvent) => (sent.push([pid, ev]), true),
      sink: () => undefined,
      revokeLocal: async () => undefined,
    } as unknown as ScreenHost;
    const svc = new ScreenService(host);
    // p1 is being served (stalled in authorisation); the helper start is replaced by a stub
    (svc as unknown as { ensureHelper: () => Promise<null> }).ensureHelper = async () => null;
    const first = svc.start("p1", { id: "a", display: 0, maxFps: 10, maxWidth: 640, codecs: ["jpeg"] });
    await new Promise((r) => setTimeout(r, 20));
    await svc.start("p2", { id: "b", display: 0, maxFps: 10, maxWidth: 640, codecs: ["jpeg"] });
    const e = sent.find(([pid]) => pid === "p2")?.[1] as { t: string; code?: string; message?: string } | undefined;
    expect(e?.t).toBe("error");
    expect(e?.code).toBe("busy");
    expect(e?.message).toBe("Somchai is viewing this screen");
    release();
    await first;
  });
});

describe("a helper that refuses an unsupported operating system", () => {
  const why = "the helper refused to start: os_unsupported: T-Assistance needs macOS 13.3 or newer for screen sharing; this Mac has macOS 12.7.6. Update macOS to use it.";

  it("keeps the reason for the technician", () => {
    expect(osRefusal(why)).toContain("macOS 13.3 or newer");
    expect(osRefusal("the helper did not answer in time")).toBeUndefined();
    expect(osRefusal("the helper refused to start: busy: x")).toBeUndefined();
  });

  it("is told at capture start and at displays, with the code unchanged", async () => {
    const sent: Array<[string, CtlEvent]> = [];
    const host = {
      log: { append: () => undefined },
      policy: { mayPerform: () => ({ ok: true }) },
      ui: {},
      platform: "darwin",
      makeHelper: () => {
        throw new Error("not used");
      },
      opAuthorize: async () => ({ ok: false as const, code: "not_authorized_by_server" as const }),
      opResult: () => undefined,
      nameOf: () => "x",
      sendCtl: (pid: string, ev: CtlEvent) => (sent.push([pid, ev]), true),
      sink: () => undefined,
      revokeLocal: async () => undefined,
    } as unknown as ScreenHost;
    const svc = new ScreenService(host);
    (svc as unknown as { ensureHelper: () => Promise<string> }).ensureHelper = async () => why;
    await svc.start("p1", { id: "a", display: 0, maxFps: 10, maxWidth: 640, codecs: ["jpeg"] });
    svc.displays("p1", "b");
    await new Promise((r) => setTimeout(r, 20));
    const errs = sent.map(([, e]) => e as { t: string; code?: string; message?: string });
    expect(errs).toHaveLength(2);
    for (const e of errs) {
      expect(e.code).toBe("helper_unavailable");
      expect(e.message).toContain("macOS 13.3 or newer");
    }
  });
});
