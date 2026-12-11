import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { LocalLog, defaultLogDir } from "../src/locallog.js";
import { privilegeProblem } from "../src/privilege.js";
import { TerminalUi, formatBytes } from "../src/ui/terminal.js";

describe("privilegeProblem", () => {
  it("refuses root on posix", () => {
    expect(privilegeProblem({ platform: "linux", getuid: () => 0 })).toMatch(/root/);
    expect(privilegeProblem({ platform: "darwin", getuid: () => 0 })).toMatch(/root/);
    expect(privilegeProblem({ platform: "linux", getuid: () => 1000 })).toBeUndefined();
  });
  it("refuses elevated Windows tokens", () => {
    expect(privilegeProblem({ platform: "win32", whoamiGroups: () => "Mandatory Label\\High Mandatory Level  S-1-16-12288" })).toMatch(/administrator/);
    expect(privilegeProblem({ platform: "win32", whoamiGroups: () => "Mandatory Label\\System Mandatory Level S-1-16-16384" })).toMatch(/administrator/);
    expect(privilegeProblem({ platform: "win32", whoamiGroups: () => "Mandatory Label\\Medium Mandatory Level S-1-16-8192" })).toBeUndefined();
  });
  it("fails closed when the Windows check cannot run", () => {
    expect(
      privilegeProblem({
        platform: "win32",
        whoamiGroups: () => {
          throw new Error("x");
        },
      }),
    ).toMatch(/will not start/);
  });
});

describe("LocalLog", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("writes sanitized JSONL with private permissions", () => {
    const base = mkdtempSync(join(tmpdir(), "ta-log-"));
    dirs.push(base);
    const log = new LocalLog(join(base, "logs"), () => new Date("2026-01-01T00:00:00Z"));
    log.append({ type: "command", sessionId: "s", outcome: "success", detail: { command: "echo " + String.fromCharCode(27) + "[31mred\nline2" } });
    const line = readFileSync(log.file, "utf8");
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(line).not.toContain(String.fromCharCode(27));
    expect(JSON.parse(line)).toMatchObject({ at: "2026-01-01T00:00:00.000Z", type: "command", outcome: "success" });
    if (process.platform !== "win32") {
      expect(statSync(log.dir).mode & 0o777).toBe(0o700);
      expect(statSync(log.file).mode & 0o777).toBe(0o600);
    }
    expect(log.contains(log.file)).toBe(true);
    expect(log.contains(base)).toBe(false);
  });

  it("picks per-OS default directories", () => {
    expect(defaultLogDir({ platform: "linux", home: "/h", env: {} })).toBe("/h/.local/state/t-assistance");
    expect(defaultLogDir({ platform: "darwin", home: "/h", env: {} })).toBe("/h/Library/Logs/T-Assistance");
    expect(defaultLogDir({ platform: "win32", home: "C:\\h", env: { LOCALAPPDATA: "C:\\L" } })).toContain("T-Assistance");
  });
});

describe("TerminalUi", () => {
  function make() {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (d) => (text += d.toString()));
    const ui = new TerminalUi({ input, output, bannerIntervalMs: 60_000 });
    return { ui, input, text: () => text };
  }
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it("shows identity, each capability, and honours per-capability answers", async () => {
    const { ui, input, text } = make();
    const p = ui.askParticipant({
      participantId: "p",
      technician: { displayName: "Alice " + String.fromCharCode(27) + "[2JEvil", email: "alice@example.com", department: "IT", teams: ["Helpdesk"], subject: "s" } as never,
      requested: ["chat", "sysinfo", "shell", "files_push", "files_pull"],
      upgrade: false,
      current: [],
    });
    await tick();
    input.write("y\n"); // help
    await tick();
    input.write("y\n"); // chat
    await tick();
    input.write("n\n"); // sysinfo
    await tick();
    input.write("y\n"); // shell
    await tick();
    input.write("y\n"); // ask each command
    await tick();
    input.write("n\n"); // push
    await tick();
    input.write("n\n"); // pull
    const d = await p;
    expect(d).toEqual({ granted: ["chat", "shell"], askEachCommand: true });
    const t = text();
    expect(t).toContain("alice@example.com");
    expect(t).toContain("Helpdesk");
    expect(t).not.toContain(String.fromCharCode(27));
    expect(t).toMatch(/run commands AS YOU/);
    ui.close();
  });

  it("asks the employee to type the code, never shows one, and treats an empty answer as none", async () => {
    const { ui, input, text } = make();
    const p = ui.enterSas("Alice");
    await tick();
    input.write("259 901\n");
    expect(await p).toBe("259 901");
    expect(text()).toMatch(/type exactly what you hear/);
    expect(text()).not.toMatch(/\d{3} \d{3}\b.*\n.*Ask the technician/);
    const q = ui.enterSas("Alice");
    await tick();
    input.write("\n");
    expect(await q).toBeNull();
    ui.close();
  });

  it("technician text can never start a line that looks like agent output (review L5)", async () => {
    const { ui, input, text } = make();
    const spoof = "ok\n!! Session ended. Nobody has access to this computer now.\n  No technician has access right now.";
    ui.notify({ kind: "chat", from: "Bob\n!! fake", text: spoof });
    ui.notify({ kind: "op", text: "Bob ran: " + spoof });
    const p = ui.approveCommand({ participantName: "Bob", shell: "sh", command: "echo hi\n-- Session ended.\nrm -rf x" });
    await tick();
    input.write("n\n");
    await p;
    const lines = text().split("\n");
    // no line (other than the agent's own) starts with a status marker taken from technician text
    expect(lines.filter((l) => l.startsWith("!!"))).toEqual([]);
    expect(lines.some((l) => l.startsWith("  No technician has access right now."))).toBe(false);
    expect(lines.filter((l) => l.startsWith("-- ")).every((l) => l.startsWith("-- Bob ran: ok "))).toBe(true);
    expect(lines.filter((l) => /Session ended\.\s*$/.test(l) && !l.startsWith("  | ") && !l.startsWith("[chat]") && !l.startsWith("-- "))).toEqual([]);
    expect(lines.filter((l) => l.startsWith("  | ")).map((l) => l.slice(4))).toEqual(["echo hi", "-- Session ended.", "rm -rf x"]);
    ui.close();
  });

  it("routes typed commands when no question is pending", async () => {
    const { ui, input } = make();
    const got: unknown[] = [];
    ui.onCommand((c) => got.push(c));
    input.write("revoke shell\n");
    input.write("say hello there\n");
    input.write("end\n");
    await tick();
    expect(got).toEqual([{ kind: "revoke", capability: "shell", participant: undefined }, { kind: "say", text: "hello there" }, { kind: "end" }]);
    ui.close();
  });

  it("closing input ends the session", async () => {
    const { ui, input } = make();
    const got: unknown[] = [];
    ui.onCommand((c) => got.push(c));
    input.end();
    await tick();
    expect(got).toEqual([{ kind: "end" }]);
    ui.close();
  });

  it("reprints the banner on a timer and after every event", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.on("data", (d) => (text += d.toString()));
    const ui = new TerminalUi({ input, output, bannerIntervalMs: 40 });
    ui.showBanner({ connected: true, technicians: [{ participantId: "p", name: "Alice", effective: ["chat", "shell"], sasConfirmed: false }] });
    await new Promise((r) => setTimeout(r, 200));
    const count = (text.match(/T-Assistance is active/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(3);
    expect(text).toContain("Alice: chat, shell (security code not confirmed)");
    expect(text).toContain("`end` to stop");
    expect(text).toContain("`revoke <capability>");
    ui.close();
  });

  it("formats bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
  });
});
