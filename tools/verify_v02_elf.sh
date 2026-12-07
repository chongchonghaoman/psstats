#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$REPO_ROOT/out"
ELF="$OUT_DIR/ps5stats-survey.elf"

test -f "$ELF"

echo "=== ELF SIZE ==="
stat -c '%s' "$ELF"

echo "=== SHA256 ==="
(cd "$OUT_DIR" && sha256sum ps5stats-survey.elf > ps5stats-survey.elf.sha256)
cat "$OUT_DIR/ps5stats-survey.elf.sha256"

echo "=== NEEDED ==="
readelf -d "$ELF" | grep NEEDED | tee "$OUT_DIR/needed.txt"

echo "=== ELF URL / HOST STRINGS ==="
strings "$ELF" | grep -E 'https?://|metrolabs|upload\.json|ps5stats-survey' || true

echo "=== ELF HOSTNAME / TOKEN CHECK ==="
python3 - "$ELF" <<'PY'
import re, subprocess, sys

elf_path = sys.argv[1]
out = subprocess.check_output(["strings", elf_path], text=True, errors="replace")
lines = out.splitlines()

url_lines = [l for l in lines if "http://" in l.lower() or "https://" in l.lower() or "metrolabs" in l.lower()]
print("URL/host-like strings:")
for l in url_lines:
    print(" ", repr(l))

# Ensure no hostname other than ps.metrolabs.mobi appears in URLs or host strings
allowed = {"ps.metrolabs.mobi"}
for l in lines:
    for m in re.finditer(r'https?://([A-Za-z0-9._-]+)', l, re.I):
        host = m.group(1).lower()
        assert host in allowed, f"unexpected host in ELF strings: {host!r} in {l!r}"

# Ensure no 64-hex token literal is compiled in
hex64 = [l for l in lines if re.fullmatch(r'[0-9a-fA-F]{64}', l.strip())]
assert not hex64, f"found 64-hex token-like literal in ELF: {hex64}"
print("ELF strings check passed: only ps.metrolabs.mobi allowed, zero token literals.")
PY
