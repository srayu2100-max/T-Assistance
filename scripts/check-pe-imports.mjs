#!/usr/bin/env node
// CI check for the Windows launcher (review M1): node scripts/check-pe-imports.mjs <ta-launch.exe> [more.exe ...]
// Fails when the exe statically imports a DLL that is not a KnownDLL or an API set (userenv.dll, libgcc_s_seh-1.dll, libwinpthread-1.dll ...).
import { readFileSync } from "node:fs";
import { importedDlls, unsafeImports } from "./lib/peimports.mjs";

const files = process.argv.slice(2);
if (!files.length) { console.error("usage: node scripts/check-pe-imports.mjs <exe> [exe ...]"); process.exit(2); }
let bad = 0;
for (const f of files) {
  let names;
  try { names = importedDlls(readFileSync(f)); } catch (e) { console.error(`${f}: ${e.message}`); process.exit(2); }
  const no = unsafeImports(names);
  console.log(`${f}: imports ${names.join(", ") || "(none)"}`);
  if (no.length) { bad++; console.error(`  NOT ALLOWED: ${no.join(", ")} (not a KnownDLL: a copy next to the downloaded file would be loaded first)`); }
}
process.exit(bad ? 1 : 0);
