import { describe, expect, it } from "vitest";
import { SystemInfoSchema } from "@t-assistance/protocol";
import { collectSystemInfo } from "../src/ops/sysinfo.js";

describe("collectSystemInfo", () => {
  it("returns data that passes the strict protocol schema", async () => {
    const info = await collectSystemInfo({ agentVersion: "0.0.0-test" });
    const parsed = SystemInfoSchema.safeParse(info);
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
    expect(info.memory.totalBytes).toBeGreaterThan(0);
    expect(info.cpu.logicalCores).toBeGreaterThan(0);
  });
});
