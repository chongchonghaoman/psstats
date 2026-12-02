#!/usr/bin/env bash
# ps5stats: rootless toolchain setup for WSL2 Ubuntu (no sudo, no apt).
# Installs: LLVM 18.1.8 (official prebuilt) -> ~/llvm18, libtinfo5 shim -> ~/llvm18/compat,
#           ps5-payload-sdk v0.50 -> ~/ps5-payload-sdk, and writes ~/ps5stats-env.sh.
# Verified on the designer's box: clang 18.1.8 + LLD 18.1.8 build SDK samples hello_world/notify_debug.
set -euo pipefail
DL="$HOME/.cache-ps5stats-dl"; mkdir -p "$DL"
LLVM_URL=https://github.com/llvm/llvm-project/releases/download/llvmorg-18.1.8/clang+llvm-18.1.8-x86_64-linux-gnu-ubuntu-18.04.tar.xz
LLVM_SHA=54ec30358afcc9fb8aa74307db3046f5187f9fb89fb37064cdde906e062ebf36
TINFO_URL=https://deb.debian.org/debian/pool/main/n/ncurses/libtinfo5_6.4-4_amd64.deb
TINFO_SHA=dd347f794e651039e7b4c391f86c674fed7f415b3dca6b0937beb0d470f09c1a
SDK_URL=https://github.com/ps5-payload-dev/sdk/releases/download/v0.50/ps5-payload-sdk.zip

fetch() { [ -s "$2" ] || wget -q -O "$2.part" "$1" && { [ -s "$2" ] || mv "$2.part" "$2"; }; }
fetch "$LLVM_URL"  "$DL/llvm18.tar.xz"
fetch "$TINFO_URL" "$DL/libtinfo5.deb"
fetch "$SDK_URL"   "$DL/ps5-payload-sdk.zip"
echo "$LLVM_SHA  $DL/llvm18.tar.xz"  | sha256sum -c -
echo "$TINFO_SHA  $DL/libtinfo5.deb" | sha256sum -c -
SDK_SHA=2993a69e52fea04a32bf1753318fc60b3f918ab635bdf946870e7d1849557bb2
echo "$SDK_SHA  $DL/ps5-payload-sdk.zip" | sha256sum -c -

python3 - "$DL" "$HOME" <<'PY'
import sys, os, tarfile, zipfile, io, lzma, shutil, stat
dl, home = sys.argv[1], sys.argv[2]
llvm = os.path.join(home, "llvm18")
if not os.path.exists(os.path.join(llvm, "bin", "clang-18")):
    want = ("bin/clang", "bin/clang-18", "bin/clang++", "bin/lld", "bin/ld.lld", "bin/llvm-config",
            "bin/llvm-ar", "bin/llvm-nm", "bin/llvm-objcopy", "bin/llvm-ranlib", "bin/llvm-strip",
            "bin/llvm-readelf", "bin/llvm-readobj", "lib/clang/")
    with tarfile.open(os.path.join(dl, "llvm18.tar.xz")) as t:
        for m in t:
            rel = m.name.split("/", 1)[1] if "/" in m.name else ""
            if rel.startswith(want):
                m.name = rel
                t.extract(m, llvm)
# libtinfo.so.5 from the Debian .deb (ar archive -> data.tar.xz), no dpkg/ar needed
compat = os.path.join(llvm, "compat"); os.makedirs(compat, exist_ok=True)
data = open(os.path.join(dl, "libtinfo5.deb"), "rb").read()
assert data[:8] == b"!<arch>\n"
off = 8
while off < len(data):
    name = data[off:off+16].decode().strip().rstrip("/"); size = int(data[off+48:off+58])
    body = data[off+60:off+60+size]; off += 60 + size + (size & 1)
    if name.startswith("data.tar"):
        with tarfile.open(fileobj=io.BytesIO(body)) as t:
            for m in t:
                if m.name.endswith("libtinfo.so.5.9"):
                    f = t.extractfile(m)
                    open(os.path.join(compat, "libtinfo.so.5"), "wb").write(f.read())
sdk = os.path.join(home, "ps5-payload-sdk")
if not os.path.exists(os.path.join(sdk, "bin", "prospero-clang")):
    with zipfile.ZipFile(os.path.join(dl, "ps5-payload-sdk.zip")) as z:
        for info in z.infolist():
            out = z.extract(info, home)
            mode = (info.external_attr >> 16) & 0o777
            if mode: os.chmod(out, mode)
    # zip may not keep symlinks/exec bits: make every bin/* executable
    for f in os.listdir(os.path.join(sdk, "bin")):
        p = os.path.join(sdk, "bin", f); os.chmod(p, os.stat(p).st_mode | 0o755)
print("extract ok")
PY

cat > "$HOME/ps5stats-env.sh" <<ENV
export PS5_PAYLOAD_SDK="\$HOME/ps5-payload-sdk"
export LLVM_CONFIG="\$HOME/llvm18/bin/llvm-config"
export LD_LIBRARY_PATH="\$HOME/llvm18/compat\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
export PATH="\$HOME/llvm18/bin:\$PATH"
ENV
. "$HOME/ps5stats-env.sh"
clang --version | head -1
ld.lld --version
rm -rf /tmp/ps5stats-hw && cp -r "$PS5_PAYLOAD_SDK/samples/hello_world" /tmp/ps5stats-hw && make -C /tmp/ps5stats-hw >/dev/null && ls -la /tmp/ps5stats-hw/hello_world.elf
echo "TOOLCHAIN OK"
