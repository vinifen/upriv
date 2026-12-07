#!/usr/bin/env bash
# Release build of upriv-daemon and libupriv_fuse.so for the Linux packages.
# zig, through cargo-zigbuild, links them against glibc 2.28, so they run on
# Debian 10, Ubuntu 20.04, RHEL 8, and anything newer: a plain cargo build
# needs the glibc of the machine that built it. The build stops when either
# file names a glibc version above that floor. The packages read both files
# from target/release/.
# Requires: zig and cargo-zigbuild at the versions below (docs/VERSIONS.md),
# and readelf and objdump (binutils).
set -euo pipefail

GLIBC_FLOOR="2.28"
ZIG_VERSION="0.17.1"
ZIGBUILD_VERSION="0.24.1"
BINARIES=(upriv-daemon libupriv_fuse.so)

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# ROOT = dev/
cd "$ROOT"

if [ "$(zig version 2>/dev/null || true)" != "$ZIG_VERSION" ]; then
  echo "zig $ZIG_VERSION not found on PATH. Download it from https://ziglang.org/download/," >&2
  echo "check its minisign signature, and put the zig binary on PATH." >&2
  exit 1
fi
if [ "$(cargo-zigbuild --version 2>/dev/null || true)" != "cargo-zigbuild $ZIGBUILD_VERSION" ]; then
  echo "cargo-zigbuild $ZIGBUILD_VERSION not found. Install: cargo install --locked cargo-zigbuild@$ZIGBUILD_VERSION" >&2
  exit 1
fi
for tool in readelf objdump; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "$tool not found. Install binutils." >&2
    exit 1
  fi
done

HOST="$(rustc -vV | sed -n 's/^host: //p')"
case "$HOST" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu) ;;
  *)
    echo "The Linux release binaries build on x86_64 or aarch64 Linux with glibc, not on $HOST." >&2
    exit 1
    ;;
esac

echo "Building upriv-daemon and upriv-fuse for $HOST against glibc $GLIBC_FLOOR…"
cargo zigbuild --release --locked --target "$HOST.$GLIBC_FLOOR" -p upriv-daemon -p upriv-fuse

# True when $1 (2.17, 2.2.5, …) is not above the floor.
within_floor() {
  [ "$(printf '%s\n%s\n' "$1" "$GLIBC_FLOOR" | sort -V | tail -n 1)" = "$GLIBC_FLOOR" ]
}

# Every glibc version a file names, in its dynamic symbols and in its version
# needs. A version need without a weak flag stops an older loader even when
# every symbol of it is weak, so both lists count. A name that is no plain
# version (GLIBC_PRIVATE, GLIBC_ABI_DT_RELR) fails as well.
failed=0
for name in "${BINARIES[@]}"; do
  file="target/$HOST/release/$name"
  versions="$({ objdump -T "$file"; readelf -V --wide "$file"; } | grep -oE 'GLIBC_[A-Za-z0-9_.]+' | sort -u)"
  for tag in $versions; do
    version="${tag#GLIBC_}"
    if ! [[ "$version" =~ ^[0-9]+(\.[0-9]+)*$ ]] || ! within_floor "$version"; then
      echo "$name needs $tag, above glibc $GLIBC_FLOOR." >&2
      failed=1
    fi
  done
done
if [ "$failed" -ne 0 ]; then
  exit 1
fi

mkdir -p target/release
for name in "${BINARIES[@]}"; do
  install -m 0755 "target/$HOST/release/$name" "target/release/$name"
done
echo "upriv-daemon and libupriv_fuse.so need glibc $GLIBC_FLOOR at most; copied to target/release/."
