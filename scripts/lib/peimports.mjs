// The static imports of a Windows exe, read from its PE import table (review M1). A DLL that an exe imports statically is loaded BEFORE main, from the
// folder of the exe first, so a downloaded launcher must import only DLLs that Windows maps from System32 on its own (KnownDLLs) or that are API sets.
// Delay-loaded imports live in another table and are not listed here (they are loaded after SetDefaultDllDirectories ran).

/** The default KnownDLLs of Windows 10 and 11 (lower case, no extension), plus ntdll and kernelbase, which the loader maps first. */
export const KNOWN_DLLS = new Set(["advapi32", "clbcatq", "combase", "comdlg32", "coml2", "gdi32", "gdiplus", "imagehlp", "imm32", "kernel32", "kernelbase", "msctf", "msvcrt",
  "normaliz", "nsi", "ntdll", "ole32", "oleaut32", "psapi", "rpcrt4", "sechost", "setupapi", "shcore", "shell32", "shlwapi", "user32", "wldap32", "ws2_32"]);

/** Names of the DLLs in the import table of a PE file (a Buffer). Throws on anything that is not a well-formed PE32 or PE32+. */
export function importedDlls(buf) {
  const u16 = (o) => { if (o + 2 > buf.length) throw new Error("truncated PE"); return buf.readUInt16LE(o); };
  const u32 = (o) => { if (o + 4 > buf.length) throw new Error("truncated PE"); return buf.readUInt32LE(o); };
  if (buf.length < 0x40 || buf.toString("latin1", 0, 2) !== "MZ") throw new Error("not a PE file (no MZ)");
  const pe = u32(0x3c);
  if (buf.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("not a PE file (no PE signature)");
  const nSections = u16(pe + 6), optSize = u16(pe + 20), opt = pe + 24, magic = u16(opt);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error("not a PE32 or PE32+ image");
  const dirs = opt + (magic === 0x20b ? 112 : 96), nDirs = u32(dirs - 4);
  if (nDirs < 2) return [];
  const importRva = u32(dirs + 8);
  if (importRva === 0) return [];
  const sec = opt + optSize, sections = [];
  for (let i = 0; i < nSections; i++) { const s = sec + i * 40; sections.push({ va: u32(s + 12), vsize: u32(s + 8), raw: u32(s + 20), rsize: u32(s + 16) }); }
  const rva = (r) => { const s = sections.find((x) => r >= x.va && r < x.va + Math.max(x.vsize, x.rsize)); if (!s) throw new Error("bad RVA in the import table"); const o = s.raw + (r - s.va); if (o >= buf.length) throw new Error("truncated PE"); return o; };
  const out = [];
  for (let d = rva(importRva); ; d += 20) {
    if (out.length > 512) throw new Error("import table too long");
    const nameRva = u32(d + 12);
    if (nameRva === 0) break;
    const at = rva(nameRva); let end = at; while (end < buf.length && buf[end] !== 0) end++;
    out.push(buf.toString("latin1", at, end));
  }
  return out;
}
/** The imports that are neither a KnownDLL nor an API set (api-ms-win-*, ext-ms-win-*). An empty list means the exe is fine. */
export function unsafeImports(names) {
  return names.filter((n) => { const b = n.toLowerCase().replace(/\.dll$/, ""); return !(KNOWN_DLLS.has(b) || /^(api|ext)-ms-win-[a-z0-9-]+$/.test(b)); });
}
