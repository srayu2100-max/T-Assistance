// The "support" variant of the agent packages (docs/design/v2-ways-to-help.md D-W3, D-W4, D-W5): what Talio's Worker streams, plus the
// per-release numbers it needs. Everything that decides bytes lives here so scripts/test/support.test.mjs can run it without a network.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..", "..");
export const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

let dlModule;
/** The protocol's pure download.ts, bundled on the fly (zod included) so any Node >= 22.12 can run it from this .mjs script. */
export async function loadDownload() {
  if (dlModule) return dlModule;
  const out = await build({ entryPoints: [join(ROOT, "packages/protocol/src/download.ts")], bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent" });
  dlModule = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  return dlModule;
}

/** The agent.config.json of a support build: the server address is baked in, there is NO tenant (the agent joins by link, then remembers the company). */
export function supportConfig(serverUrl) {
  if (!/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(serverUrl) || /\.invalid(\/|$)/.test(serverUrl)) throw new Error("--server-url must be the real https address of the talio-tassist function for a support build");
  return JSON.stringify({ transport: "talio", serverUrl: serverUrl.replace(/\/+$/, ""), requireSas: true }, null, 2) + "\n";
}

/** The launcher crate and the agent must carry the same version (the unpack folder is named from it). */
export function launcherVersionProblem(cargoToml, agentVersion) {
  const v = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
  return v === agentVersion ? null : `agents/launcher/Cargo.toml has version ${v}, the agent is ${agentVersion}: make them equal`;
}

/** MS-DOS date and time (2 s resolution, local fields taken from UTC so the build is the same everywhere). */
export function dosStamp(d = new Date()) {
  const y = Math.max(1980, d.getUTCFullYear());
  return { dosDate: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(), dosTime: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1) };
}

function tailOf(file, n) {
  const fd = openSync(file, "r");
  try { const size = fstatSync(fd).size, len = Math.min(n, size), b = Buffer.alloc(len); readSync(fd, b, 0, len, size - len); return { tail: new Uint8Array(b), size }; }
  finally { closeSync(fd); }
}

/** Reads the end record of a zip on disk; throws (so nothing is published) for zip64, a comment, 65 535 entries or 4 GiB. */
export async function zipEndOrThrow(zipPath) {
  const dl = await loadDownload();
  const { tail, size } = tailOf(zipPath, 65_557);
  const end = dl.readZipEnd(tail, size), problem = dl.zipAppendProblem(end, size);
  if (problem) throw new Error(`${zipPath}: cannot be used for a support download: ${problem}`);
  return { end, size };
}

/** Cuts `buf` along `plan` into files `<base>.part000...` (then `<base>.cd` and `<base>.end`), returns their descriptions. */
export function writeParts(buf, plan, outDir, base) {
  mkdirSync(outDir, { recursive: true });
  let n = 0;
  return plan.map((p) => {
    const slice = buf.subarray(p.start, p.end), name = p.role === "cd" || p.role === "end" ? `${base}.${p.role}` : `${base}.part${String(n++).padStart(3, "0")}`;
    writeFileSync(join(outDir, name), slice);
    return { name, size: slice.length, sha256: sha256Hex(slice), role: p.role };
  });
}

/**
 * The Mac side: `zipPath` holds the .app (and nothing else). Writes the parts and returns MacMeta (also written as mac.meta.json).
 * `maxPart` is a test hook; the real limit is 24 MiB (static assets are capped at 25 MiB a file).
 */
export async function macSupport({ zipPath, outDir, appName, base = "support-mac", maxPart, now }) {
  const dl = await loadDownload();
  const { end, size } = await zipEndOrThrow(zipPath);
  const buf = readFileSync(zipPath);
  const names = dl.readZipDirectory(new Uint8Array(buf.subarray(end.cdOffset, end.cdOffset + end.cdSize)), end.entries).map((e) => e.name);
  const joinPath = `${appName}.app/Contents/Resources/${dl.JOIN_FILE}`;
  if (!names.some((n) => n.startsWith(`${appName}.app/`))) throw new Error(`${zipPath}: the app folder "${appName}.app" is not at the top of the zip`);
  if (names.some((n) => !n.startsWith(`${appName}.app/`))) throw new Error(`${zipPath}: the support zip must hold "${appName}.app" and nothing else`);
  if (names.includes(joinPath)) throw new Error(`${zipPath} already holds ${joinPath}`);
  const parts = writeParts(buf, dl.planParts(size, end.cdOffset, maxPart), outDir, base);
  const meta = { file: `${base}.zip`, size, sha256: sha256Hex(buf), cdOffset: end.cdOffset, cdSize: end.cdSize, entries: end.entries, joinPath, ...dosStamp(now), parts };
  const bad = dl.macMetaProblem(meta);
  if (bad) throw new Error(`mac.meta: ${bad}`);
  writeFileSync(join(outDir, "mac.meta.json"), JSON.stringify(meta, null, 2) + "\n");
  return meta;
}

/** The Windows exe: `[launcher][agent zip][package trailer]` (the Worker appends the join trailer after it). */
export async function buildWinExe(launcher, payloadZip) {
  const dl = await loadDownload();
  if (launcher.length < 64 || launcher[0] !== 0x4d || launcher[1] !== 0x5a) throw new Error("the launcher is not a Windows program (no MZ header)");
  const sha = createHash("sha256").update(payloadZip).digest();
  return Buffer.concat([launcher, payloadZip, Buffer.from(dl.encodePkgTrailer(launcher.length, payloadZip.length, new Uint8Array(sha)))]);
}
export function winSupport({ exe, outDir, base = "support-win", maxPart }) {
  return loadDownload().then((dl) => {
    const parts = writeParts(exe, dl.planParts(exe.length, null, maxPart), outDir, base).map(({ role, ...p }) => p);
    const meta = { file: `${base}.exe`, size: exe.length, sha256: sha256Hex(exe), parts };
    writeFileSync(join(outDir, "win.meta.json"), JSON.stringify(meta, null, 2) + "\n");
    return meta;
  });
}
