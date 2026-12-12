#!/bin/sh
# Fails when a Windows exe imports Media Foundation at load time (review H1).
#
# ta-helper.exe must start on Windows N / KN editions without the Media Feature Pack and on Windows Server without Media
# Foundation, where mfplat.dll does not exist: the loader refuses an exe whose import table names a missing DLL, and then
# not even the JPEG stream works. Media Foundation is therefore resolved at run time (src/win/mf.rs, `mfapi`).
#
# usage: scripts/check-win-imports.sh path/to/ta-helper.exe
# needs llvm-readobj (or objdump) on PATH; CI installs them with the mingw toolchain.
set -eu

exe="${1:?usage: check-win-imports.sh path/to/ta-helper.exe}"
[ -f "$exe" ] || { echo "check-win-imports: $exe not found" >&2; exit 2; }

if command -v llvm-readobj >/dev/null 2>&1; then
  # Both the normal and the delay-load tables count: a delay-load import of a missing DLL is fine, but it is not what this
  # build does, so a new one should be a conscious change. Only the normal table is checked here.
  dlls=$(llvm-readobj --coff-imports "$exe" | sed -n 's/^ *Name: //p')
elif command -v objdump >/dev/null 2>&1; then
  dlls=$(objdump -p "$exe" | sed -n 's/^.*DLL Name: //p')
else
  echo "check-win-imports: neither llvm-readobj nor objdump is installed" >&2
  exit 2
fi

if [ -z "$dlls" ]; then
  echo "check-win-imports: no imports found in $exe (is it a Windows exe?)" >&2
  exit 2
fi

echo "imports of $exe:"
echo "$dlls" | sort -fu | sed 's/^/  /'

# mfplat, mfreadwrite, mf, mfcore, mfsrcsnk, evr, wmcodecdspuuid and the like: everything Media Foundation.
bad=$(echo "$dlls" | grep -iE '^(mf[a-z0-9_]*|evr|wmvcore|msmpeg2[a-z]*)\.dll$' || true)
if [ -n "$bad" ]; then
  echo "check-win-imports: FAIL, load-time import of Media Foundation:" >&2
  echo "$bad" | sed 's/^/  /' >&2
  exit 1
fi
echo "check-win-imports: ok, no Media Foundation import"
