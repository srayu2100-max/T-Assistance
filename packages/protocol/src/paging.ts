import { LIMITS } from "./limits.js";
import type { FsEntry, RegHive, RegValue, SysinfoRow } from "./index.js";

/**
 * Byte-size paging for ctl events (design 3.2 and review M1). The receivers refuse a ctl message above
 * `LIMITS.ctlMessageBytes`, and a count limit alone does not keep a page under it (2 000 ordinary registry key names
 * are about 74 KB). EVERY sender of `reg.list`, `reg.search`, `fs.list` and `sysinfo.part` MUST build its pages with
 * `packJsonParts` (or one of the wrappers below), never by cutting the list at a fixed count. The count limits in
 * `limits.ts` bound the whole listing, not one message.
 */

/** Room left for the envelope's own fields and for multi-byte characters that JSON escapes. */
export const PAGE_ENVELOPE_SLACK = 4096;
export const DEFAULT_PAGE_BYTES = LIMITS.ctlMessageBytes - PAGE_ENVELOPE_SLACK;

const encoder = new TextEncoder();
const size = (v: unknown): number => encoder.encode(JSON.stringify(v)).length;

export interface PackOptions<T> {
  /** Largest serialised message, in UTF-8 bytes. Default: `ctlMessageBytes` minus 4 KiB. */
  maxBytes?: number;
  /** Replaces an item that cannot fit in a message alone. The marker itself must fit. */
  marker: (item: T) => T;
  /** Upper bound on items per message, on top of the byte limit (the schema's own count limit). */
  maxItems?: number;
}

/**
 * Splits `items` into messages built by `envelope(items, seq, last)`, each at most `maxBytes` when serialised.
 * Order is kept. An empty list gives one empty message (`seq` 0, `last` true), so the receiver always sees a `last`.
 * An item that cannot fit alone is replaced by `marker(item)`; if even that cannot fit this throws.
 */
export function packJsonParts<T, M extends object>(
  items: readonly T[],
  envelope: (items: T[], seq: number, last: boolean) => M,
  opts: PackOptions<T>,
): M[] {
  const maxBytes = opts.maxBytes ?? DEFAULT_PAGE_BYTES;
  const maxItems = opts.maxItems ?? Number.POSITIVE_INFINITY;
  const out: T[][] = [];
  let cur: T[] = [];
  const fits = (list: T[]): boolean => size(envelope(list, 999_999, true)) <= maxBytes;
  if (!fits([])) throw new RangeError("page envelope alone exceeds the limit");
  for (const original of items) {
    let item = original;
    if (!fits([item])) {
      item = opts.marker(original);
      if (!fits([item])) throw new RangeError("truncation marker does not fit");
    }
    if (cur.length > 0 && (cur.length >= maxItems || !fits([...cur, item]))) {
      out.push(cur);
      cur = [];
    }
    cur.push(item);
  }
  out.push(cur);
  return out.map((list, i) => envelope(list, i, i === out.length - 1));
}

// ---- wrappers for the four paged events ----

export const sysinfoRowMarker = (): SysinfoRow => ({ truncated: true });
export const fsEntryMarker = (e: FsEntry): FsEntry => ({
  name: e.name.slice(0, 64),
  path: "",
  kind: e.kind,
  size: null,
  mtime: null,
  hidden: e.hidden,
  readOnly: e.readOnly,
});
export const regValueMarker = (v: RegValue): RegValue => ({ name: v.name.slice(0, 64), type: v.type, data: "", truncated: true });

export function packSysinfoParts(id: string, section: string, rows: readonly SysinfoRow[], warnings?: string[], maxBytes?: number) {
  return packJsonParts(
    rows,
    (r, seq, last) => ({ t: "sysinfo.part" as const, id, section, seq, last, rows: r, ...(warnings && seq === 0 ? { warnings } : {}) }),
    { marker: sysinfoRowMarker, maxItems: LIMITS.sysinfoPartRows, ...(maxBytes ? { maxBytes } : {}) },
  );
}

export function packFsListParts(id: string, path: string, entries: readonly FsEntry[], truncated: boolean, maxBytes?: number) {
  return packJsonParts(
    entries,
    (e, seq, last) => ({ t: "fs.list" as const, id, path, seq, last, entries: e, truncated: last ? truncated : false }),
    { marker: fsEntryMarker, maxItems: LIMITS.fsListPartEntries, ...(maxBytes ? { maxBytes } : {}) },
  );
}

type RegItem = { key: string } | { value: RegValue };

export function packRegListParts(
  id: string,
  hive: RegHive,
  path: string,
  keys: readonly string[],
  values: readonly RegValue[],
  truncated: boolean,
  maxBytes?: number,
) {
  const items: RegItem[] = [...keys.map((key) => ({ key })), ...values.map((value) => ({ value }))];
  return packJsonParts(
    items,
    (list, seq, last) => ({
      t: "reg.list" as const,
      id,
      hive,
      path,
      seq,
      last,
      keys: list.flatMap((i) => ("key" in i ? [i.key] : [])),
      values: list.flatMap((i) => ("value" in i ? [i.value] : [])),
      truncated: last ? truncated : false,
    }),
    {
      marker: (i) => ("key" in i ? { key: i.key.slice(0, 64) + "…" } : { value: regValueMarker(i.value) }),
      maxItems: LIMITS.regListMaxKeys,
      ...(maxBytes ? { maxBytes } : {}),
    },
  );
}

export function packRegSearchParts(
  id: string,
  hits: ReadonlyArray<{ path: string; name: string | null }>,
  truncated: boolean,
  maxBytes?: number,
) {
  return packJsonParts(
    hits,
    (h, seq, last) => ({ t: "reg.search" as const, id, seq, last, hits: h, truncated: last ? truncated : false }),
    {
      marker: (h) => ({ path: h.path.slice(0, 200), name: null }),
      maxItems: 500,
      ...(maxBytes ? { maxBytes } : {}),
    },
  );
}
