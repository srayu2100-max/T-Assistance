const BAD_PUNCT = new Set(["/", "\\", ":", "*", "?", '"', "<", ">", "|"]);

function isInvisible(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0xfeff;
}

/** A file name for a browser download: no path parts, no control or direction characters, bounded. */
export function safeDownloadName(name: string): string {
  let out = "";
  for (const ch of name) out += BAD_PUNCT.has(ch) || isInvisible(ch.codePointAt(0) ?? 0) ? "_" : ch;
  const cleaned = out.replace(/^\.+/, "_").trim();
  const base = cleaned.length > 0 ? cleaned : "download";
  return base.length > 150 ? base.slice(0, 150) : base;
}

export function progressPercent(done: number, total: number): number {
  if (total <= 0) return done > 0 ? 100 : 0;
  return Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
}

export type TransferRow = {
  key: string;
  direction: "send" | "receive";
  name: string;
  size: number;
  done: number;
  state: "running" | "done" | "failed";
  note?: string;
  sha256?: string;
};
