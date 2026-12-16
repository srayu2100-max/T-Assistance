// macOS: "Get help" text written by the per-user tray (`ta-helper tray`) into a spool folder (mode 1733). Only a regular file of the signed-in console
// user, small, with a problem text, is filed; everything else is deleted unread. At most a few per round, so a local user cannot flood the queue.
import { closeSync, constants as FS, fstatSync, openSync, readdirSync, readSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { LIMITS } from "@t-assistance/protocol";

export interface SpoolRequest {
  problem: string;
  uid: number;
}

const NAME = /^help-(\d{1,10})-\d{1,25}\.json$/;

/** Reads and removes up to `max` requests. `consoleUid` undefined = nobody signed in: nothing is accepted (files are removed). */
export function drainHelpSpool(dir: string, consoleUid: number | undefined, max = 3): SpoolRequest[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => NAME.test(n)).sort();
  } catch {
    return [];
  }
  const out: SpoolRequest[] = [];
  for (const n of names) {
    const f = join(dir, n);
    try {
      // Open first, then judge the descriptor: a name the person swaps for a FIFO or a link after we looked would otherwise block this root service's event loop
      // (a FIFO read) or leak another file (a link). O_NOFOLLOW refuses links, O_NONBLOCK makes opening a FIFO return at once, and everything after is on the descriptor.
      const fd = openSync(f, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        const ok = st.isFile() && st.size <= 4096 && consoleUid !== undefined && st.uid === consoleUid && Number(NAME.exec(n)![1]) === st.uid;
        if (ok && out.length >= max) continue; // over the limit for this round: keep for the next
        if (ok) {
          const buf = Buffer.alloc(4097);
          const got = readSync(fd, buf, 0, buf.length, 0);
          if (got <= 4096) {
            const v = JSON.parse(buf.subarray(0, got).toString("utf8")) as { problem?: unknown };
            if (typeof v.problem === "string" && v.problem.trim()) out.push({ problem: v.problem.trim().slice(0, LIMITS.helpRequestChars), uid: st.uid });
          }
        }
      } finally {
        closeSync(fd);
      }
      unlinkSync(f);
    } catch {
      try {
        unlinkSync(f);
      } catch {
        /* gone */
      }
    }
  }
  return out;
}
