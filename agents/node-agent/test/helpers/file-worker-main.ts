// Test stand-in for `agent file-worker`: the same worker loop the service starts as the signed-in person (the test user is the current user).
import { runFileWorker } from "../../src/service/fileworker.js";

await runFileWorker(process.stdin, process.stdout);
process.exit(0);
