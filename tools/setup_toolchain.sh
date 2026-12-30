#!/usr/bin/env bash
# ps5stats: rootless toolchain setup for WSL2 Ubuntu (no sudo, no apt).
# Installs: LLVM 18.1.8 (official prebuilt) -> ~/llvm18, libtinfo5 shim -> ~/llvm18/compat,
#           a project-local, versioned SDK and ~/.local/share/psstats/env.sh.
# Needs git and make. Leave any existing ~/ps5-payload-sdk and ~/ps5stats-env.sh intact.
set -euo pipefail
DL="$HOME/.cache-ps5stats-dl"; mkdir -p "$DL"
LLVM_URL=https://github.com/llvm/llvm-project/releases/download/llvmorg-18.1.8/clang+llvm-18.1.8-x86_64-linux-gnu-ubuntu-18.04.tar.xz
LLVM_SHA=54ec30358afcc9fb8aa74307db3046f5187f9fb89fb37064cdde906e062ebf36
TINFO_URL=https://deb.debian.org/debian/pool/main/n/ncurses/libtinfo5_6.4-4_amd64.deb
TINFO_SHA=dd347f794e651039e7b4c391f86c674fed7f415b3dca6b0937beb0d470f09c1a
# The released package supplies the base tools. Pin the SDK build for reproducibility.
SDK_GIT=https://github.com/ps5-payload-dev/sdk.git
SDK_COMMIT=dfcd88c5b30c6afd60a8ee771e46fef23e6a6aa0
SDK_URL=https://github.com/ps5-payload-dev/sdk/releases/download/v0.50/ps5-payload-sdk.zip
ROOT="$HOME/.local/share/psstats"
SDK_DIR="$ROOT/sdk/$SDK_COMMIT"
mkdir -p "$ROOT/sdk"
work="$(mktemp -d "$ROOT/sdk/.build.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT

fetch() { [ -s "$2" ] || wget -q -O "$2.part" "$1" && { [ -s "$2" ] || mv "$2.part" "$2"; }; }
fetch "$LLVM_URL"  "$DL/llvm18.tar.xz"
fetch "$TINFO_URL" "$DL/libtinfo5.deb"
fetch "$SDK_URL"   "$DL/ps5-payload-sdk.zip"
echo "$LLVM_SHA  $DL/llvm18.tar.xz"  | sha256sum -c -
echo "$TINFO_SHA  $DL/libtinfo5.deb" | sha256sum -c -
SDK_SHA=2993a69e52fea04a32bf1753318fc60b3f918ab635bdf946870e7d1849557bb2
echo "$SDK_SHA  $DL/ps5-payload-sdk.zip" | sha256sum -c -

python3 - "$DL" "$HOME" "$work" "$SDK_DIR" <<'PY'
import sys, os, tarfile, zipfile, io
dl, home, work, installed = sys.argv[1:]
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
                    target = os.path.join(compat, "libtinfo.so.5")
                    if not os.path.exists(target):
                        with open(target, "wb") as out:
                            out.write(f.read())
sdk = os.path.join(work, "ps5-payload-sdk")
if not os.path.exists(installed):
    with zipfile.ZipFile(os.path.join(dl, "ps5-payload-sdk.zip")) as z:
        for info in z.infolist():
            out = z.extract(info, work)
            mode = (info.external_attr >> 16) & 0o777
            if mode: os.chmod(out, mode)
    # zip may not keep symlinks/exec bits: make every bin/* executable
    for f in os.listdir(os.path.join(sdk, "bin")):
        p = os.path.join(sdk, "bin", f); os.chmod(p, os.stat(p).st_mode | 0o755)
print("extract ok")
PY

cat > "$work/env.sh" <<ENV
export PS5_PAYLOAD_SDK="\$HOME/.local/share/psstats/sdk/$SDK_COMMIT"
export LLVM_CONFIG="\$HOME/llvm18/bin/llvm-config"
export LD_LIBRARY_PATH="\$HOME/llvm18/compat\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
export PATH="\$HOME/llvm18/bin:\$PATH"
ENV
. "$work/env.sh"
clang --version | head -1
ld.lld --version

if [ ! -e "$SDK_DIR" ]; then
    SDK_SRC="$work/src"
    git init -q "$SDK_SRC"
    git -C "$SDK_SRC" fetch -q --depth 1 "$SDK_GIT" "$SDK_COMMIT"
    git -C "$SDK_SRC" checkout -q --detach "$SDK_COMMIT"
    [ "$(git -C "$SDK_SRC" rev-parse HEAD)" = "$SDK_COMMIT" ]
    staged="$work/ps5-payload-sdk"
    PS5_PAYLOAD_SDK="$staged" make -C "$SDK_SRC" DESTDIR="$staged" install >"$DL/sdk-build.log" 2>&1 \
        || { tail -40 "$DL/sdk-build.log"; exit 1; }
    printf '%s\n' "$SDK_COMMIT" >"$staged/.psstats-sdk-commit"
    mv -T "$staged" "$SDK_DIR"
fi
[ "$(cat "$SDK_DIR/.psstats-sdk-commit")" = "$SDK_COMMIT" ]
echo "SDK commit: $SDK_COMMIT"
cp -r "$SDK_DIR/samples/hello_world" "$work/hello_world"
make -C "$work/hello_world" >/dev/null
test -s "$work/hello_world/hello_world.elf"
mv -f "$work/env.sh" "$ROOT/env.sh"
echo "Environment: $ROOT/env.sh"
echo "TOOLCHAIN OK"
