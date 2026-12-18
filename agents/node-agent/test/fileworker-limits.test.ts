// Review R3: a worker is the person's own process; whatever it sends, the SYSTEM service stays bounded and kills it.
import { describe, expect, it } from "vitest";
import { WorkerFileIo } from "../src/service/fileworker.js";

const SCRIPT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const r = JSON.parse(l);
  const ok = (o) => process.stdout.write(JSON.stringify({ id: r.id, ok: true, ...o }) + "\\n");
  if (r.op === "init") return ok({});
  if (r.op === "pull.open") return ok({ prepared: { resolvedPath: "/x", name: "x", size: 10, sha256: "0".repeat(64), dev: 1, ino: 1 } });
  if (r.op === "pull.next") {
    if (process.env.MODE === "huge") return process.stdout.write("x".repeat(5 * 1024 * 1024));
    if (process.env.MODE === "extra") return ok({ data: Buffer.alloc(64).toString("base64") });
    if (process.env.MODE === "short") return ok({ done: true });
  }
  if (r.op === "pull.close") return ok({});
});
`;
const io = (mode: string) =>
  new WorkerFileIo({ exec: { runsAs: "user", home: "/tmp", user: "u" }, command: () => ({ file: process.execPath, args: ["-e", SCRIPT], env: { MODE: mode, PATH: process.env.PATH ?? "" } }), replyTimeoutMs: 5000 });

async function drain(mode: string): Promise<unknown> {
  const src = await io(mode).openPull("/x", { maxBytes: 1000, forbiddenDirs: [] });
  try {
    for await (const _ of src.chunks()) void _;
    return "ok";
  } catch (e) {
    return e;
  } finally {
    await src.close();
  }
}

describe("worker replies are bounded (R3)", () => {
  it("a reply line of megabytes without an end is refused and the worker is killed", async () => {
    expect(await drain("huge")).toMatchObject({ code: "internal" });
  });
  it("more bytes than the file's size are refused", async () => {
    expect(await drain("extra")).toMatchObject({ code: "too_large" });
  });
  it("a worker that ends the file short is refused", async () => {
    expect(await drain("short")).toMatchObject({ code: "hash_mismatch" });
  });
});
