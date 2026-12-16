import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVICE_NAME, unattendedWxs } from "../lib/unattended-win.mjs";
import { AGENT_LABEL, AGENT_PLIST_PATH, DAEMON_LABEL, DAEMON_PLIST_PATH, INSTALL_DIR, OWNERSHIP, agentPlist, daemonPlist, distributionXml, postinstall } from "../lib/unattended-mac.mjs";

const files = ["ta-helper.exe", "agent.config.json", "app/main.mjs", "node/node.exe", "node/lib/x.dll"];
const wxs = unattendedWxs({ version: "0.1.0", files });
const hasXmllint = spawnSync("xmllint", ["--version"]).error === undefined;
const lint = (text, ext = "xml") => {
  const d = mkdtempSync(join(tmpdir(), "ta-xml-"));
  try {
    const f = join(d, `x.${ext}`);
    writeFileSync(f, text);
    execFileSync("xmllint", ["--noout", f]);
    return true;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
};

describe("unattended MSI (.wxs)", () => {
  it("is well-formed XML", () => {
    if (hasXmllint) expect(lint(wxs, "wxs")).toBe(true);
  });
  it("installs the service TAssistAgent as LocalSystem, delayed automatic start", () => {
    expect(SERVICE_NAME).toBe("TAssistAgent");
    expect(wxs).toMatch(/<ServiceInstall [^>]*Name="TAssistAgent"/);
    expect(wxs).toMatch(/<ServiceInstall [^>]*Account="LocalSystem"/);
    expect(wxs).toMatch(/<ServiceInstall [^>]*Start="auto"/);
    expect(wxs).toMatch(/<ServiceInstall [^>]*Type="ownProcess"/);
    expect(wxs).toMatch(/<ServiceConfig DelayedAutoStart="yes"/);
  });
  it("restarts the service after every failure", () => {
    const m = /<util:ServiceConfig ([^>]*)\/>/.exec(wxs)[1];
    for (const k of ["FirstFailureActionType", "SecondFailureActionType", "ThirdFailureActionType"]) expect(m).toContain(`${k}="restart"`);
    expect(m).toContain("RestartServiceDelayInSeconds=");
  });
  it("the service only exists with MODE=unattended, and the deployment files are copied only then", () => {
    expect(wxs).toContain('<Property Id="MODE" Value="attended"');
    // removal must also select the feature, or uninstall leaves the service and files behind (found by the Windows smoke job)
    expect(wxs).toContain('<Level Value="1" Condition=\'MODE = "unattended" OR REMOVE ~= "ALL"\' />');
    expect(wxs).toContain('<Property Id="ENROLFILE"');
    expect(wxs).toContain('<Property Id="CONFIGFILE"');
    expect(wxs).toMatch(/Action="CopyEnrol"[^>]*Condition='MODE = "unattended" AND ENROLFILE/);
    expect(wxs).toMatch(/Action="CopyConfig"[^>]*Condition='MODE = "unattended" AND CONFIGFILE/);
    expect(wxs).toContain("[DATADIR]enrol.json");
  });
  it("the data folder belongs to SYSTEM and Administrators", () => {
    expect(wxs).toMatch(/icacls\.exe" "\[DATADIR\]\." \/inheritance:r \/grant:r \*S-1-5-18:\(OI\)\(CI\)F \*S-1-5-32-544:\(OI\)\(CI\)F/);
    expect(wxs).not.toMatch(/PermissionEx/);
    expect(wxs).not.toMatch(/\((Everyone|Users)\)|S-1-1-0|S-1-5-32-545/);
    // closed before anything is copied into the folder
    expect(wxs.indexOf('Action="CloseDataDir"')).toBeLessThan(wxs.indexOf('Action="CopyEnrol" After'));
  });
  it("has every staged file once and refuses a bad version or a missing helper", () => {
    for (const f of files) expect(wxs).toContain(f.split("/").pop().replace(/\//g, "\\"));
    expect(() => unattendedWxs({ version: "x", files })).toThrow();
    expect(() => unattendedWxs({ version: "1.0.0", files: ["app/main.mjs"] })).toThrow();
  });
});

describe("unattended macOS package", () => {
  it("LaunchDaemon: root service at load, kept alive, runs the agent in service mode", () => {
    const p = daemonPlist();
    expect(p).toContain(`<string>${DAEMON_LABEL}</string>`);
    expect(p).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(p).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(p).toContain("<string>service</string>");
    expect(p).toContain(`${INSTALL_DIR}/node/node`);
    expect(p).not.toContain("UserName");
    if (hasXmllint) expect(lint(p, "plist")).toBe(true);
  });
  it("LaunchAgent: per user, graphical sessions only", () => {
    const p = agentPlist();
    expect(p).toContain(`<string>${AGENT_LABEL}</string>`);
    expect(p).toMatch(/<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    expect(p).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(p).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    if (hasXmllint) expect(lint(p, "plist")).toBe(true);
  });
  it("both plists are installed root:wheel 0644", () => {
    for (const path of [DAEMON_PLIST_PATH, AGENT_PLIST_PATH]) expect(OWNERSHIP.find((o) => o.path === path)).toMatchObject({ owner: "root", group: "wheel", mode: 0o644 });
    expect(DAEMON_PLIST_PATH.startsWith("/Library/LaunchDaemons/")).toBe(true);
    expect(AGENT_PLIST_PATH.startsWith("/Library/LaunchAgents/")).toBe(true);
  });
  it("one universal package for macOS 13.3 and newer", () => {
    const d = distributionXml("0.1.0");
    expect(d).toContain('hostArchitectures="arm64,x86_64"');
    expect(d).toContain('os-version min="13.3"');
    if (hasXmllint) expect(lint(d)).toBe(true);
  });
  it("the postinstall sets modes, the spool, and starts both jobs", () => {
    expect(postinstall).toContain("chmod 1733");
    expect(postinstall).toContain(`bootstrap system "${DAEMON_PLIST_PATH}"`);
    expect(postinstall).toContain("bootstrap gui/$CONSOLE_UID");
    const sh = spawnSync("sh", ["-n"], { input: postinstall });
    expect(sh.status).toBe(0);
  });
});

describe("release workflow (review H3, M5)", () => {
  const wf = readFileSync(new URL("../../.github/workflows/release-agent.yml", import.meta.url), "utf8");
  it("pins WiX and its extension to the same version", () => {
    expect(wf).toMatch(/WIX_VERSION: \d+\.\d+\.\d+/);
    expect(wf).toContain("dotnet tool install --global wix --version $env:WIX_VERSION");
    expect(wf).toContain("WixToolset.Util.wixext/$env:WIX_VERSION");
    expect(wf).not.toMatch(/install --global wix\s*$/m);
  });
  it("gives pull request jobs a read-only token and only the release job write access", () => {
    expect(wf).toMatch(/^permissions:\n  contents: read$/m);
    const idx = wf.indexOf("  package:");
    expect(wf.slice(0, idx)).not.toContain("contents: write");
    expect(wf.slice(idx)).toContain("contents: write");
  });
});
