#!/usr/bin/env node
// Copies the Console's screens into the T-Assistance Console app (apps/tech-desktop/dist/index.html).
// The screens are Talio's own build (bundle.html: its sign-in, two-step and IT Support code), so the app signs in and
// works exactly as Talio's pages do, without opening the Talio website (owner, 13 Dec 2026).
//   node scripts/vendor-console.mjs <path to a Talio-Enterprise-Suite checkout>
// Run it after a Talio change to the Console and rebuild that checkout first (npm run bundle). It records where the copy
// came from in apps/tech-desktop/dist/SOURCE.json; apps/tech-desktop tests check the copy against it.
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const talio = process.argv[2];
if (!talio) { console.error("usage: node scripts/vendor-console.mjs <Talio checkout>"); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url)), dist = join(here, "..", "apps", "tech-desktop", "dist");
const src = join(talio, "bundle.html"), bytes = readFileSync(src);
const html = bytes.toString("utf8");
if (!/tassistOnly|tassist-console/.test(html)) { console.error("This bundle.html has no Console (tassist-console). Rebuild Talio with npm run bundle."); process.exit(1); }
const git = (...a) => execFileSync("git", ["-C", talio, ...a], { encoding: "utf8" }).trim();
const dirty = git("status", "--porcelain", "--", "bundle.html", "src");
if (dirty) { console.error("The Talio checkout has changes that are not committed:\n" + dirty); process.exit(1); }
copyFileSync(src, join(dist, "index.html"));
const source = { from: "srayu2100-max/Talio-Enterprise-Suite", commit: git("rev-parse", "HEAD"), branch: git("rev-parse", "--abbrev-ref", "HEAD"), file: "bundle.html",
  sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, copiedAt: new Date().toISOString() };
writeFileSync(join(dist, "SOURCE.json"), JSON.stringify(source, null, 2) + "\n");
console.log(`copied ${source.bytes} bytes from Talio ${source.commit.slice(0, 8)} (${source.branch})`);
