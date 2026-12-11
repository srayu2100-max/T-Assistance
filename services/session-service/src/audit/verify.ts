import { resolve } from "node:path";
import { verifyFile } from "./log.js";

/** CLI: `npm run audit:verify [path]`. Exit code 0 when the chain is intact, 1 otherwise. */
const path = resolve(process.argv[2] ?? process.env.AUDIT_LOG_PATH ?? "./data/audit.jsonl");
const result = verifyFile(path);
if (result.ok) {
  console.log(`OK: ${result.records} record(s) verified in ${path}`);
  process.exit(0);
}
console.error(`FAIL: audit chain broken at seq ${result.firstBadSeq} (of ${result.records}) in ${path}`);
process.exit(1);
