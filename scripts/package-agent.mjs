#!/usr/bin/env node
// Builds downloadable (unsigned) packages of the node agent: bundled JS + Node runtime + native prebuild per platform.
// Usage: node scripts/package-agent.mjs [--platform win-x64,mac-universal,linux-x64] [--out dist-packages]
//          [--server-url https://<host>/functions/v1/talio-tassist] [--mac-helper path/to/universal/ta-helper]
// Platforms: win-x64, mac-universal (default for "mac": one .app for Apple Silicon + Intel), mac-arm64, mac-x64, linux-x64.
// mac-universal merges the arm64 and x64 Node binaries and node-datachannel prebuilds into fat Mach-O files (scripts/lib/macho.mjs).
//          [--variant support --server-url <the function address> --launcher <ta-launch.exe built from agents/launcher>]
// --variant support builds what Talio's Worker streams to employees (design v2-ways-to-help D-W3..D-W5): a Mac zip holding only the .app
// and a Windows .exe = launcher + agent zip + trailer, both with the server address baked in and NO tenant, cut into <= 24 MiB parts
// with mac.meta.json / win.meta.json (the numbers the Worker needs). Default platforms for it: win-x64,mac-universal.
// Needs: network access to nodejs.org and the npm registry, `zip` and `tar` on PATH, and `npm install` already done.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildFat, readFat, verifyFat } from "./lib/macho.mjs";
import { APP_NAME, appExecutable, compatCommand, infoPlist, runAgentCommand } from "./lib/macapp.mjs";
import { buildWinExe, launcherVersionProblem, macSupport, supportConfig, winSupport } from "./lib/support.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MAJOR = "22"; // the newest v22.x is resolved at build time and checked against nodejs.org's SHASUMS256.txt
const TOP = "T-Assistance-Agent";

const PLATFORMS = {
  "win-x64": { nodeFile: (v) => `node-v${v}-win-x64.zip`, native: "win32-x64-msvc", launcher: "start-agent.bat", exe: "node.exe" },
  "mac-arm64": { nodeFile: (v) => `node-v${v}-darwin-arm64.tar.gz`, native: "darwin-arm64", launcher: "T-Assistance Agent.command", exe: "node" },
  "mac-x64": { nodeFile: (v) => `node-v${v}-darwin-x64.tar.gz`, native: "darwin-x64", launcher: "T-Assistance Agent.command", exe: "node" },
  // Not a download of its own: assembled from the two mac-* entries above (see below).
  "mac-universal": { universal: ["mac-arm64", "mac-x64"], launcher: "T-Assistance Agent.command" },
  "linux-x64": { nodeFile: (v) => `node-v${v}-linux-x64.tar.xz`, native: "linux-x64-gnu", launcher: "start-agent.sh", exe: "node" },
};

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const ALIASES = { mac: "mac-universal" };
const variant = opt("--variant", "full");
if (variant !== "full" && variant !== "support") throw new Error(`unknown --variant ${variant}`);
const support = variant === "support";
const wanted = [...new Set(opt("--platform", support ? "win-x64,mac-universal" : "win-x64,mac-universal,linux-x64").split(",").map((p) => ALIASES[p] ?? p))];
const serverUrl = opt("--server-url", "https://talio.example.invalid/functions/v1/talio-tassist");
const macHelper = opt("--mac-helper", process.env.TA_HELPER_MAC_UNIVERSAL);
const outDir = resolve(root, opt("--out", "dist-packages"));
const cacheDir = join(outDir, ".cache"); // downloads (node runtimes, npm tarballs); git-ignored
for (const p of wanted) if (!PLATFORMS[p]) throw new Error(`unknown platform ${p}`);
if (support) for (const p of wanted) if (p !== "win-x64" && p !== "mac-universal") throw new Error(`the support variant is built for win-x64 and mac-universal only, not ${p}`);

const sha256 = (file) => new Promise((ok, fail) => { const h = createHash("sha256"); createReadStream(file).on("data", (d) => h.update(d)).on("error", fail).on("end", () => ok(h.digest("hex"))); });
const run = (cmd, a, o = {}) => execFileSync(cmd, a, { stdio: ["ignore", "pipe", "inherit"], ...o }).toString();

// zip and unzip are not on a Windows runner. Windows 10 and later ship bsdtar (System32\\tar.exe), which reads and writes zip; Git's GNU tar (first on PATH in bash) does not.
const winTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
// On Windows `npm` is npm.cmd, which Node will not start without a shell; run npm's own script with this node instead. GNU tar from Git reads "D:" as a host name, so bsdtar is used there too.
const npm = (a, o = {}) => (process.env.npm_execpath ? run(process.execPath, [process.env.npm_execpath, ...a], o) : run("npm", a, o));
const tarBin = process.platform === "win32" ? winTar : "tar";
const unzipTo = (archive, dest) => (process.platform === "win32" ? run(winTar, ["-xf", archive, "-C", dest]) : run("unzip", ["-q", archive, "-d", dest]));
const zipUp = (zipPath, cwd, names) => (process.platform === "win32" ? run(winTar, ["-a", "-cf", zipPath, ...names], { cwd }) : run("zip", ["-X", "-q", "-r", zipPath, ...names], { cwd }));

async function download(url, dest) {
  if (existsSync(dest)) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}) for ${url}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

const agentPkg = JSON.parse(readFileSync(join(root, "agents/node-agent/package.json"), "utf8"));
const version = agentPkg.version;
const ndcVersion = JSON.parse(readFileSync(join(root, "node_modules/node-datachannel/package.json"), "utf8")).version;

mkdirSync(cacheDir, { recursive: true });

// 1. Bundle the agent to plain JS (no tsx at runtime). node-datachannel is bundled; its platform binary is loaded by
//    name (require("@node-datachannel/<platform>")) from app/node_modules next to the bundle.
const bundle = join(outDir, "main.mjs");
await build({
  entryPoints: [join(root, "agents/node-agent/src/main.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["bufferutil", "utf-8-validate", "@node-datachannel/*"],
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  legalComments: "none",
  logLevel: "warning",
});

// 2. Node runtime version + checksums.
const shaFile = join(cacheDir, "SHASUMS256.txt");
rmSync(shaFile, { force: true });
await download(`https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/SHASUMS256.txt`, shaFile);
const sums = new Map(readFileSync(shaFile, "utf8").trim().split("\n").map((l) => l.trim().split(/\s+/).reverse()));
const nodeVersion = [...sums.keys()].map((f) => /^node-v(\d+\.\d+\.\d+)-/.exec(f)?.[1]).find(Boolean);
if (!nodeVersion) throw new Error("could not determine the Node version");

const launchers = {
  "win-x64": `@echo off\r\ncd /d "%~dp0"\r\ntitle T-Assistance Agent\r\n".\\node\\node.exe" ".\\app\\main.mjs" %*\r\necho.\r\npause\r\n`,
  unix: `#!/bin/sh\ncd "$(dirname "$0")" || exit 1\n./node/node ./app/main.mjs "$@"\nstatus=$?\necho\nprintf 'Press Enter to close. '\nread _\nexit $status\n`,
};
const configTemplate = support ? JSON.parse(supportConfig(serverUrl)) : {
  transport: "talio",
  serverUrl,
  tenant: "REPLACE_WITH_YOUR_16_CHARACTER_TENANT_KEY",
  requireSas: true,
};
const readme = (name, p) => `T-Assistance Agent ${version} (${name})
Node ${nodeVersion}, node-datachannel ${ndcVersion}. This package is NOT code-signed.

1. SET UP (once, or IT does it for you)
   Open agent.config.json in a text editor and set:
     "serverUrl"  the Talio base URL, for example https://<your-talio-host>/functions/v1/talio-tassist
                  (no trailing slash; it must be https)
     "tenant"     your company's 16 character tenant key
   Leave "transport" as "talio" and "requireSas" as true. If either value is wrong the agent prints a
   one-line message saying which setting to fix and exits.

2. RUN
${
  p === "win-x64"
    ? `   Unzip the whole folder first (do not run from inside the zip), then double-click start-agent.bat.
   A console window opens and shows the agent. Run it as your normal user, NOT as administrator.

   Windows SmartScreen: the first time, Windows may show "Windows protected your PC".
   Click "More info", then "Run anyway". (The package is unsigned on purpose; it is not malware.)
   If the zip itself was blocked: right-click the zip, Properties, tick "Unblock", OK, then unzip again.`
    : p === "mac-universal"
      ? `   Unzip, then double-click "${APP_NAME}.app" (works on Apple Silicon and Intel Macs, macOS 13.3 or newer).
   Terminal opens and shows the agent. Run it as your normal user, never with sudo.
   Settings live inside the app: right-click the app, "Show Package Contents", Contents, Resources, agent.config.json.
   (Old habit: "${APP_NAME}.command" next to the app still works and starts the same thing.)

   macOS Gatekeeper (the app is unsigned on purpose, it is not malware): the first time, macOS says it cannot
   verify the developer. Do NOT double-click; instead RIGHT-CLICK (or Control-click) the app, choose Open, then
   click Open in the dialog. You only have to do this once. On recent macOS the dialog may offer no Open button:
   then go to System Settings -> Privacy & Security, scroll down to the message about "${APP_NAME}" and
   click "Open Anyway". If it still refuses, in Terminal run:
     xattr -dr com.apple.quarantine "<path of the unzipped folder>"`
    : p.startsWith("mac")
      ? `   Unzip, then double-click "T-Assistance Agent.command". Terminal opens and shows the agent.
   Run it as your normal user, never with sudo.

   macOS Gatekeeper: the first time macOS says it cannot verify the developer. Open
   System Settings -> Privacy & Security, scroll to the message about "T-Assistance Agent.command"
   and click "Open Anyway", then confirm. If it still refuses, in Terminal run:
     xattr -dr com.apple.quarantine "<path of the unzipped folder>"
   The bundled node program may be blocked the same way; use "Open Anyway" for "node" too.`
      : `   Unzip, then run ./start-agent.sh from a terminal as a normal user (never as root).`
}

3. STOP
   Type "end" in the agent or press Ctrl+C. Logs stay on your computer.

${p === "mac-universal" ? `Files: ${APP_NAME}.app (Contents/Resources: agent.config.json settings, app/ the agent, node/ Node runtime from nodejs.org).` : "Files: agent.config.json (settings), app/ (the agent), node/ (Node runtime, from nodejs.org)."}
`;

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
/** The Windows launcher (agents/launcher, built with `cargo build --release --target x86_64-pc-windows-gnu`); required for the win-x64 support build. */
function resolveLauncher() {
  const f = opt("--launcher", process.env.TA_LAUNCHER_WIN);
  if (!f || !existsSync(resolve(f))) throw new Error("the Windows support build needs the launcher: build agents/launcher (cargo build --release --target x86_64-pc-windows-gnu) and pass --launcher <ta-launch.exe> (or env TA_LAUNCHER_WIN)");
  const bad = launcherVersionProblem(readFileSync(join(root, "agents/launcher/Cargo.toml"), "utf8"), version);
  if (bad) throw new Error(bad);
  return resolve(f);
}
const manifest = { version, node: nodeVersion, nodeDatachannel: ndcVersion, generatedAt: new Date().toISOString(), packages: [] };
const nativeDir = (n) => join(cacheDir, `native-${n}-${ndcVersion}`);


/** Download + verify the Node runtime for a single-arch platform and copy node(.exe) and its licence into destDir. */
async function fetchNode(p, destDir) {
  const nodeFile = p.nodeFile(nodeVersion);
  const nodeArchive = join(cacheDir, nodeFile);
  await download(`https://nodejs.org/dist/v${nodeVersion}/${nodeFile}`, nodeArchive);
  const expected = sums.get(nodeFile);
  if (!expected || (await sha256(nodeArchive)) !== expected) { rmSync(nodeArchive, { force: true }); throw new Error(`checksum mismatch for ${nodeFile}`); }
  const ex = mkdtempSync(join(tmpdir(), "tassist-node-"));
  if (nodeFile.endsWith(".zip")) unzipTo(nodeArchive, ex);
  else run(tarBin, ["-xf", nodeArchive, "-C", ex]);
  const inner = join(ex, nodeFile.replace(/\.(zip|tar\.gz|tar\.xz)$/, ""));
  const exe = join(destDir, p.exe);
  copyFileSync(p.exe === "node.exe" ? join(inner, "node.exe") : join(inner, "bin", "node"), exe);
  copyFileSync(join(inner, "LICENSE"), join(destDir, "LICENSE-node.txt"));
  if (p.exe === "node") chmodSync(exe, 0o755);
  rmSync(ex, { recursive: true, force: true });
}

/** Native prebuild from the npm package that node-datachannel itself lists as an optional dependency; returns the dir holding node_datachannel.node + package.json. */
function fetchNative(p) {
  const nd = nativeDir(p.native);
  if (!existsSync(join(nd, "package", "node_datachannel.node"))) {
    mkdirSync(nd, { recursive: true });
    const tgz = npm(["pack", `@node-datachannel/${p.native}@${ndcVersion}`, "--pack-destination", nd, "--silent"], { cwd: nd }).trim().split("\n").pop();
    run(tarBin, ["-xzf", join(nd, tgz), "-C", nd]);
  }
  return join(nd, "package");
}

const readBin = (f) => readFileSync(f);
const readFatArchs = (buf) => { try { return readFat(buf).map((x) => x.name); } catch { return []; } };
/** Merge two thin Mach-O files into one fat file and verify both slices are byte-identical to the inputs. */
function mergeFat(thinFiles, destFile) {
  const thins = thinFiles.map(readBin);
  const fat = buildFat(thins);
  if (!verifyFat(fat, thins)) throw new Error(`fat merge verification failed for ${destFile}`);
  writeFileSync(destFile, fat);
}

for (const name of wanted) {
  const p = PLATFORMS[name];
  console.log(`== ${name}`);
  const stage = join(outDir, name);
  rmSync(stage, { recursive: true, force: true });
  // the support variant has no top folder: the Mac zip holds only the .app, and the Windows payload is unpacked by the launcher as it is
  const top = support ? stage : join(stage, TOP);
  mkdirSync(top, { recursive: true });
  const config = JSON.stringify(configTemplate, null, 2) + "\n";
  const readmeText = readme(name, name).replace(/\n/g, name === "win-x64" ? "\r\n" : "\n");

  if (p.universal) {
    // One .app with fat node + fat node-datachannel; layout under Contents/Resources mirrors the single-arch packages.
    const app = join(top, `${APP_NAME}.app`, "Contents");
    const res = join(app, "Resources");
    mkdirSync(join(app, "MacOS"), { recursive: true });
    mkdirSync(join(res, "node"), { recursive: true });
    const [arm, x64] = p.universal.map((n) => PLATFORMS[n]);
    const tmpNode = mkdtempSync(join(tmpdir(), "tassist-thin-"));
    mkdirSync(join(tmpNode, "arm64")); mkdirSync(join(tmpNode, "x64"));
    await fetchNode(arm, join(tmpNode, "arm64"));
    await fetchNode(x64, join(tmpNode, "x64"));
    mergeFat([join(tmpNode, "arm64", "node"), join(tmpNode, "x64", "node")], join(res, "node", "node"));
    chmodSync(join(res, "node", "node"), 0o755);
    copyFileSync(join(tmpNode, "arm64", "LICENSE-node.txt"), join(res, "node", "LICENSE-node.txt"));
    rmSync(tmpNode, { recursive: true, force: true });
    // node-datachannel picks @node-datachannel/darwin-<arch> by name, so the one fat .node goes into both package dirs.
    const nArm = fetchNative(arm), nX64 = fetchNative(x64);
    for (const [pp, srcDir] of [[arm, nArm], [x64, nX64]]) {
      const dest = join(res, "app", "node_modules", "@node-datachannel", pp.native);
      mkdirSync(dest, { recursive: true });
      mergeFat([join(nArm, "node_datachannel.node"), join(nX64, "node_datachannel.node")], join(dest, "node_datachannel.node"));
      copyFileSync(join(srcDir, "package.json"), join(dest, "package.json"));
    }
    copyFileSync(bundle, join(res, "app", "main.mjs"));
    writeFileSync(join(res, "agent.config.json"), config);
    writeFileSync(join(res, "run-agent.command"), runAgentCommand, { mode: 0o755 });
    writeFileSync(join(app, "MacOS", APP_NAME), appExecutable, { mode: 0o755 });
    writeFileSync(join(app, "Info.plist"), infoPlist(version));
    writeFileSync(join(app, "PkgInfo"), "APPL????");
    // HOOK: ta-helper (the privileged helper, built from the Rust crate on feature/v2-m1a). It cannot be built here;
    // build it on a Mac/CI as a universal binary (see .github/workflows/release-agent.yml) and pass --mac-helper.
    if (macHelper) {
      const helper = readBin(resolve(macHelper));
      const slices = readFatArchs(helper);
      if (!(slices.includes("arm64") && slices.includes("x86_64"))) throw new Error(`--mac-helper must be a universal binary (arm64 + x86_64), found: ${slices.join(", ") || "thin"}`);
      writeFileSync(join(app, "MacOS", "ta-helper"), helper, { mode: 0o755 });
    } else console.warn("   note: no --mac-helper given; this package has no ta-helper (see README of the release workflow)");
    if (!support) {
      writeFileSync(join(top, "README.txt"), readmeText);
      writeFileSync(join(top, p.launcher), compatCommand, { mode: 0o755 });
      chmodSync(join(top, p.launcher), 0o755);
    }
  } else {
    mkdirSync(join(top, "app", "node_modules", "@node-datachannel", p.native), { recursive: true });
    mkdirSync(join(top, "node"), { recursive: true });
    await fetchNode(p, join(top, "node"));
    const src = fetchNative(p);
    const dest = join(top, "app", "node_modules", "@node-datachannel", p.native);
    for (const f of ["node_datachannel.node", "package.json"]) copyFileSync(join(src, f), join(dest, f));
    copyFileSync(bundle, join(top, "app", "main.mjs"));
    writeFileSync(join(top, "agent.config.json"), config);
    if (!support) {
      writeFileSync(join(top, "README.txt"), readmeText);
      const launcher = name === "win-x64" ? launchers["win-x64"] : launchers.unix;
      writeFileSync(join(top, p.launcher), launcher, { mode: name === "win-x64" ? 0o644 : 0o755 });
      if (name !== "win-x64") chmodSync(join(top, p.launcher), 0o755);
    }
  }

  if (support) {
    // The employee's download: parts of at most 24 MiB + the numbers the Worker needs (mac.meta.json / win.meta.json).
    if (name === "mac-universal") {
      const zipPath = join(outDir, "support-mac.zip");
      rmSync(zipPath, { force: true });
      zipUp(zipPath, stage, [`${APP_NAME}.app`]);
      const meta = await macSupport({ zipPath, outDir, appName: APP_NAME });
      manifest.packages.push({ version, platform: "support-mac", file: meta.file, size: meta.size, sha256: meta.sha256, parts: meta.parts.length });
      console.log(`   support-mac.zip ${meta.size} bytes in ${meta.parts.length} parts (central directory at ${meta.cdOffset})`);
    } else {
      const payload = join(outDir, "support-win-payload.zip");
      rmSync(payload, { force: true });
      zipUp(payload, stage, ["node", "app", "agent.config.json"]);
      const exe = await buildWinExe(readFileSync(resolveLauncher()), readFileSync(payload));
      rmSync(payload, { force: true });
      writeFileSync(join(outDir, "support-win.exe"), exe);
      const meta = await winSupport({ exe, outDir });
      manifest.packages.push({ version, platform: "support-win", file: meta.file, size: meta.size, sha256: meta.sha256, parts: meta.parts.length });
      console.log(`   support-win.exe ${meta.size} bytes in ${meta.parts.length} parts`);
    }
    continue;
  }

  const zipName = `T-Assistance-Agent-${version}-${name}.zip`;
  const zipPath = join(outDir, zipName);
  rmSync(zipPath, { force: true });
  zipUp(zipPath, stage, [TOP]);
  manifest.packages.push({ version, platform: name, file: zipName, size: statSync(zipPath).size, sha256: await sha256(zipPath) });
  console.log(`   ${zipName} ${statSync(zipPath).size} bytes`);
}
rmSync(bundle, { force: true });
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest: ${join(outDir, "manifest.json")}`);
