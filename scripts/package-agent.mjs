#!/usr/bin/env node
// Builds downloadable (unsigned) packages of the node agent: bundled JS + Node runtime + native prebuild per platform.
// Usage: node scripts/package-agent.mjs [--platform win-x64,mac-arm64,mac-x64,linux-x64] [--out dist-packages]
// Needs: network access to nodejs.org and the npm registry, `zip` and `tar` on PATH, and `npm install` already done.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MAJOR = "22"; // the newest v22.x is resolved at build time and checked against nodejs.org's SHASUMS256.txt
const TOP = "T-Assistance-Agent";

const PLATFORMS = {
  "win-x64": { nodeFile: (v) => `node-v${v}-win-x64.zip`, native: "win32-x64-msvc", launcher: "start-agent.bat", exe: "node.exe" },
  "mac-arm64": { nodeFile: (v) => `node-v${v}-darwin-arm64.tar.gz`, native: "darwin-arm64", launcher: "T-Assistance Agent.command", exe: "node" },
  "mac-x64": { nodeFile: (v) => `node-v${v}-darwin-x64.tar.gz`, native: "darwin-x64", launcher: "T-Assistance Agent.command", exe: "node" },
  "linux-x64": { nodeFile: (v) => `node-v${v}-linux-x64.tar.xz`, native: "linux-x64-gnu", launcher: "start-agent.sh", exe: "node" },
};

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const wanted = opt("--platform", Object.keys(PLATFORMS).join(",")).split(",");
const outDir = resolve(root, opt("--out", "dist-packages"));
const cacheDir = join(outDir, ".cache"); // downloads (node runtimes, npm tarballs); git-ignored
for (const p of wanted) if (!PLATFORMS[p]) throw new Error(`unknown platform ${p}`);

const sha256 = (file) => new Promise((ok, fail) => { const h = createHash("sha256"); createReadStream(file).on("data", (d) => h.update(d)).on("error", fail).on("end", () => ok(h.digest("hex"))); });
const run = (cmd, a, o = {}) => execFileSync(cmd, a, { stdio: ["ignore", "pipe", "inherit"], ...o }).toString();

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
const configTemplate = {
  transport: "talio",
  serverUrl: "https://talio.example.invalid/functions/v1/talio-tassist",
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

Files: agent.config.json (settings), app/ (the agent), node/ (Node runtime, from nodejs.org).
`;

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
const manifest = { version, node: nodeVersion, nodeDatachannel: ndcVersion, generatedAt: new Date().toISOString(), packages: [] };
const nativeDir = (n) => join(cacheDir, `native-${n}-${ndcVersion}`);

for (const name of wanted) {
  const p = PLATFORMS[name];
  console.log(`== ${name}`);
  const stage = join(outDir, name);
  rmSync(stage, { recursive: true, force: true });
  const top = join(stage, TOP);
  mkdirSync(join(top, "app", "node_modules", "@node-datachannel", p.native), { recursive: true });
  mkdirSync(join(top, "node"), { recursive: true });

  // Node runtime, verified against nodejs.org's checksum list.
  const nodeFile = p.nodeFile(nodeVersion);
  const nodeArchive = join(cacheDir, nodeFile);
  await download(`https://nodejs.org/dist/v${nodeVersion}/${nodeFile}`, nodeArchive);
  const expected = sums.get(nodeFile);
  if (!expected || (await sha256(nodeArchive)) !== expected) { rmSync(nodeArchive, { force: true }); throw new Error(`checksum mismatch for ${nodeFile}`); }
  const ex = mkdtempSync(join(tmpdir(), "tassist-node-"));
  if (nodeFile.endsWith(".zip")) run("unzip", ["-q", nodeArchive, "-d", ex]);
  else run("tar", ["-xf", nodeArchive, "-C", ex]);
  const inner = join(ex, nodeFile.replace(/\.(zip|tar\.gz|tar\.xz)$/, ""));
  copyFileSync(p.exe === "node.exe" ? join(inner, "node.exe") : join(inner, "bin", "node"), join(top, "node", p.exe));
  copyFileSync(join(inner, "LICENSE"), join(top, "node", "LICENSE-node.txt"));
  if (p.exe === "node") chmodSync(join(top, "node", "node"), 0o755);
  rmSync(ex, { recursive: true, force: true });

  // Native prebuild from the npm package that node-datachannel itself lists as an optional dependency.
  const nd = nativeDir(p.native);
  if (!existsSync(join(nd, "package", "node_datachannel.node"))) {
    mkdirSync(nd, { recursive: true });
    const tgz = run("npm", ["pack", `@node-datachannel/${p.native}@${ndcVersion}`, "--pack-destination", nd, "--silent"], { cwd: nd }).trim().split("\n").pop();
    run("tar", ["-xzf", join(nd, tgz), "-C", nd]);
  }
  const dest = join(top, "app", "node_modules", "@node-datachannel", p.native);
  for (const f of ["node_datachannel.node", "package.json"]) copyFileSync(join(nd, "package", f), join(dest, f));

  copyFileSync(bundle, join(top, "app", "main.mjs"));
  writeFileSync(join(top, "agent.config.json"), JSON.stringify(configTemplate, null, 2) + "\n");
  writeFileSync(join(top, "README.txt"), readme(name, name).replace(/\n/g, name === "win-x64" ? "\r\n" : "\n"));
  const launcher = name === "win-x64" ? launchers["win-x64"] : launchers.unix;
  writeFileSync(join(top, p.launcher), launcher, { mode: name === "win-x64" ? 0o644 : 0o755 });
  if (name !== "win-x64") chmodSync(join(top, p.launcher), 0o755);

  const zipName = `T-Assistance-Agent-${version}-${name}.zip`;
  const zipPath = join(outDir, zipName);
  rmSync(zipPath, { force: true });
  run("zip", ["-X", "-q", "-r", zipPath, TOP], { cwd: stage });
  manifest.packages.push({ version, platform: name, file: zipName, size: statSync(zipPath).size, sha256: await sha256(zipPath) });
  console.log(`   ${zipName} ${statSync(zipPath).size} bytes`);
}
rmSync(bundle, { force: true });
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest: ${join(outDir, "manifest.json")}`);
