#!/usr/bin/env node
// Builds the unattended installers from a staged agent folder (design M8b). Unsigned.
//   node scripts/build-unattended.mjs --platform win --stage <dir with ta-helper.exe, node/, app/, agent.config.json> --out <dir> [--version 0.1.0]
//   node scripts/build-unattended.mjs --platform mac --stage <dir with ta-helper (universal), node/, app/, agent.config.json> --out <dir>
// win needs the WiX v4 tool (`wix`) on PATH (a Windows runner: dotnet tool install --global wix --version 4.0.5, then wix extension add --global WixToolset.Util.wixext/4.0.5).
// mac needs pkgbuild and productbuild (a Mac runner) and FAILS unless ta-helper and node both hold arm64 and x86_64.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFat } from "./lib/macho.mjs";
import { unattendedWxs } from "./lib/unattended-win.mjs";
import { AGENT_PLIST_PATH, DAEMON_PLIST_PATH, INSTALL_DIR, PKG_ID, OWNERSHIP, agentPlist, daemonPlist, distributionXml, postinstall, preinstall } from "./lib/unattended-mac.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const platform = opt("--platform");
const stage = resolve(opt("--stage", ""));
const out = resolve(opt("--out", "dist-unattended"));
const version = opt("--version", JSON.parse(readFileSync(join(root, "agents/node-agent/package.json"), "utf8")).version);

/** Architectures of a Mach-O file: `lipo -archs` when there is one, else the fat header. */
export function archsOf(file) {
  try {
    return execFileSync("lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/).sort().join(" ");
  } catch {
    try {
      return readFat(readFileSync(file)).map((s) => s.name).sort().join(" ");
    } catch {
      return "";
    }
  }
}

function listFiles(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1).split(/[\\/]/).join("/")]));
}

if (!platform || !existsSync(stage)) throw new Error("usage: --platform win|mac --stage <dir> [--out dir] [--version x.y.z]");
mkdirSync(out, { recursive: true });

if (platform === "win") {
  for (const f of ["ta-helper.exe", "node/node.exe", "app/main.mjs", "agent.config.json"]) if (!existsSync(join(stage, f))) throw new Error(`missing in the stage folder: ${f}`);
  const msiVersion = version.replace(/[^\d.].*$/, "");
  const wxs = join(out, "T-Assistance-Agent.wxs");
  writeFileSync(wxs, unattendedWxs({ version: msiVersion, files: listFiles(stage) }));
  execFileSync("wix", ["build", wxs, "-ext", "WixToolset.Util.wixext", "-d", `StageDir=${stage}`, "-arch", "x64", "-o", join(out, "T-Assistance-Agent-unattended.msi")], { stdio: "inherit" });
} else if (platform === "mac") {
  for (const f of ["ta-helper", "node/node", "app/main.mjs", "agent.config.json"]) if (!existsSync(join(stage, f))) throw new Error(`missing in the stage folder: ${f}`);
  for (const f of ["ta-helper", "node/node"]) {
    const a = archsOf(join(stage, f));
    if (a !== "arm64 x86_64") throw new Error(`${f} must hold both arm64 and x86_64 (one universal package), found: ${a || "unknown"}`);
  }
  const work = join(out, "work");
  rmSync(work, { recursive: true, force: true });
  const payload = join(work, "payload");
  const inst = join(payload, INSTALL_DIR);
  mkdirSync(dirname(inst), { recursive: true });
  cpSync(stage, inst, { recursive: true });
  for (const [p, text] of [[DAEMON_PLIST_PATH, daemonPlist()], [AGENT_PLIST_PATH, agentPlist()]]) {
    mkdirSync(dirname(join(payload, p)), { recursive: true });
    writeFileSync(join(payload, p), text);
  }
  for (const o of OWNERSHIP) if (existsSync(join(payload, o.path)) && statSync(join(payload, o.path)).isFile()) chmodSync(join(payload, o.path), o.mode);
  const scripts = join(work, "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "postinstall"), postinstall, { mode: 0o755 });
  writeFileSync(join(scripts, "preinstall"), preinstall, { mode: 0o755 });
  const component = join(work, "component.pkg");
  execFileSync("pkgbuild", ["--root", payload, "--identifier", PKG_ID, "--version", version, "--ownership", "recommended", "--scripts", scripts, "--install-location", "/", component], { stdio: "inherit" });
  writeFileSync(join(work, "distribution.xml"), distributionXml(version));
  execFileSync("productbuild", ["--distribution", join(work, "distribution.xml"), "--package-path", work, join(out, "T-Assistance-Agent-unattended-mac-universal.pkg")], { stdio: "inherit" });
} else throw new Error(`unknown platform ${platform}`);
