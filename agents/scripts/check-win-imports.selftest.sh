#!/bin/sh
# Proves that check-win-imports.sh sees an mfplat import and passes one without. Builds two tiny PE files with clang and
# lld-link (no Windows SDK or mingw needed). Skips (exit 0, says so) when a tool is missing, unless CI is set: then a missing tool fails, so CI cannot go green without the proof.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
for t in clang lld-link llvm-dlltool llvm-readobj; do
  command -v "$t" >/dev/null 2>&1 || {
    if [ -n "${CI:-}" ]; then echo "selftest FAILED: $t not installed (CI is set)" >&2; exit 1; fi
    echo "selftest skipped: $t not installed"; exit 0
  }
done
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
printf 'LIBRARY mfplat.dll\nEXPORTS\nMFStartup\n' >"$d/mfplat.def"
printf 'LIBRARY kernel32.dll\nEXPORTS\nExitProcess\n' >"$d/kernel32.def"
llvm-dlltool -m i386:x86-64 -d "$d/mfplat.def" -l "$d/mfplat.lib"
llvm-dlltool -m i386:x86-64 -d "$d/kernel32.def" -l "$d/kernel32.lib"
printf 'int MFStartup(unsigned, unsigned);\nvoid ExitProcess(unsigned);\nvoid start(void){ MFStartup(1,0); ExitProcess(0); }\n' >"$d/with.c"
printf 'void ExitProcess(unsigned);\nvoid start(void){ ExitProcess(0); }\n' >"$d/without.c"
for n in with without; do
  clang --target=x86_64-pc-windows-msvc -c -O0 -o "$d/$n.obj" "$d/$n.c"
done
lld-link /nodefaultlib /entry:start /subsystem:console /out:"$d/with.exe" "$d/with.obj" "$d/mfplat.lib" "$d/kernel32.lib" >/dev/null
lld-link /nodefaultlib /entry:start /subsystem:console /out:"$d/without.exe" "$d/without.obj" "$d/kernel32.lib" >/dev/null
if "$here/check-win-imports.sh" "$d/with.exe" >/dev/null 2>&1; then echo "selftest FAILED: an mfplat import was not caught" >&2; exit 1; fi
"$here/check-win-imports.sh" "$d/without.exe" >/dev/null || { echo "selftest FAILED: a clean exe was rejected" >&2; exit 1; }
echo "selftest ok: mfplat import caught, clean exe accepted"
