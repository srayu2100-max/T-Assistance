// Minimal Mach-O / fat (universal) binary tools. Pure JS so packaging works on any host (Linux CI, no lipo needed).
// Fat layout (big-endian): magic 0xcafebabe, nfat_arch, then per arch: cputype, cpusubtype, offset, size, align(log2).
// Each slice is stored byte-for-byte, so a slice's own code signature stays valid.
export const FAT_MAGIC = 0xcafebabe;
export const MH_MAGIC_64 = 0xfeedfacf; // read little-endian (the on-disk bytes are cf fa ed fe)
export const CPU_TYPE_X86_64 = 0x01000007;
export const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_NAMES = new Map([[CPU_TYPE_X86_64, "x86_64"], [CPU_TYPE_ARM64, "arm64"]]);
// log2 of the slice alignment: lipo uses 2^14 for arm64 (16 KiB pages) and 2^12 for x86_64.
const ALIGN = new Map([[CPU_TYPE_X86_64, 12], [CPU_TYPE_ARM64, 14]]);
export const cpuName = (t) => CPU_NAMES.get(t) ?? `0x${t.toString(16)}`;

/** Read the header of a thin 64-bit little-endian Mach-O. Throws on anything else (including an already fat file). */
export function thinInfo(buf) {
  if (buf.length < 32) throw new Error("not a Mach-O file (too short)");
  if (buf.readUInt32LE(0) !== MH_MAGIC_64) throw new Error("not a thin 64-bit little-endian Mach-O file");
  return { cputype: buf.readUInt32LE(4) >>> 0, cpusubtype: buf.readUInt32LE(8) >>> 0 };
}

/** Merge thin Mach-O buffers (one per CPU type) into one fat file, ordered by cputype like lipo does. */
export function buildFat(thins) {
  const slices = thins.map((buf) => ({ buf, ...thinInfo(buf) })).sort((a, b) => a.cputype - b.cputype);
  if (slices.length < 2) throw new Error("need at least two slices");
  if (new Set(slices.map((s) => s.cputype)).size !== slices.length) throw new Error("duplicate architecture");
  for (const s of slices) if (!ALIGN.has(s.cputype)) throw new Error(`unsupported cputype 0x${s.cputype.toString(16)}`);
  const headerSize = 8 + 20 * slices.length;
  let pos = headerSize;
  for (const s of slices) {
    const align = 2 ** ALIGN.get(s.cputype);
    pos = Math.ceil(pos / align) * align;
    s.offset = pos;
    pos += s.buf.length;
  }
  if (pos > 0xffffffff) throw new Error("fat file would exceed 4 GiB");
  const out = Buffer.alloc(pos); // zero-filled padding
  out.writeUInt32BE(FAT_MAGIC, 0);
  out.writeUInt32BE(slices.length, 4);
  slices.forEach((s, i) => {
    const h = 8 + 20 * i;
    out.writeUInt32BE(s.cputype, h);
    out.writeUInt32BE(s.cpusubtype, h + 4);
    out.writeUInt32BE(s.offset, h + 8);
    out.writeUInt32BE(s.buf.length, h + 12);
    out.writeUInt32BE(ALIGN.get(s.cputype), h + 16);
    s.buf.copy(out, s.offset);
  });
  return out;
}

/** Read a fat file: returns [{ cputype, name, cpusubtype, offset, size, align, data }] (data is a view, not a copy). */
export function readFat(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== FAT_MAGIC) throw new Error("not a fat Mach-O file");
  const n = buf.readUInt32BE(4);
  if (n < 1 || n > 20 || buf.length < 8 + 20 * n) throw new Error("bad fat header");
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = 8 + 20 * i;
    const e = { cputype: buf.readUInt32BE(h), cpusubtype: buf.readUInt32BE(h + 4), offset: buf.readUInt32BE(h + 8), size: buf.readUInt32BE(h + 12), align: buf.readUInt32BE(h + 16) };
    if (e.offset + e.size > buf.length) throw new Error("fat slice runs past end of file");
    if (e.offset % 2 ** e.align !== 0) throw new Error("fat slice is not aligned");
    e.name = cpuName(e.cputype);
    e.data = buf.subarray(e.offset, e.offset + e.size);
    thinInfo(e.data); // each slice must itself be a Mach-O
    out.push(e);
  }
  return out;
}

/** True when `fat` holds exactly the given thin buffers, byte for byte, one per architecture. */
export function verifyFat(fat, thins) {
  const slices = readFat(fat);
  if (slices.length !== thins.length) return false;
  return thins.every((t) => {
    const { cputype } = thinInfo(t);
    const s = slices.find((x) => x.cputype === cputype);
    return !!s && Buffer.compare(s.data, t) === 0;
  });
}
