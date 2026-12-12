import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { verifyFile } from "./log.js";

/**
 * CLI: `npm run audit:verify -- [path]` (from the repo root or the service folder).
 * Exit code 0 when the chain is intact, 1 when it is broken, 2 when the file does not exist.
 * A relative path is resolved against the directory npm was started in.
 */
const base = process.env.INIT_CWD ?? process.cwd();
const path = resolve(base, process.argv[2] ?? process.env.AUDIT_LOG_PATH ?? "./data/audit.jsonl");
if (!existsSync(path)) {
  console.error(`No audit log at ${path}`);
  process.exit(2);
}
const result = await verifyFile(path);
if (result.ok) {
  console.log(`OK: ${result.records} record(s) verified in ${path}`);
  process.exit(0);
}
console.error(`FAIL: audit chain broken at seq ${result.firstBadSeq} (of ${result.records}) in ${path}`);
process.exit(1);
