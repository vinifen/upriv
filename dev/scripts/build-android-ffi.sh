#!/usr/bin/env bash
# Build libupriv_ffi.so for Android and copy into the Expo module jniLibs.
# Requires: Android NDK, rustup android targets, cargo-ndk.
# Ends by writing the stamp the module's Gradle build checks (android-ffi-stamp.mjs).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# ROOT = dev/
FFI_OUT="$ROOT/apps/mobile/modules/upriv-core/android/src/main/jniLibs"
DEV="$ROOT"

cd "$DEV"

if ! command -v cargo-ndk >/dev/null 2>&1; then
  echo "cargo-ndk not found. Install: cargo install --locked cargo-ndk@4.1.2"
  exit 1
fi

TARGETS=(
  aarch64-linux-android
  armv7-linux-androideabi
  x86_64-linux-android
)

for t in "${TARGETS[@]}"; do
  rustup target add "$t" >/dev/null
done

echo "Building upriv-ffi for Android (NDK)…"
cargo ndk \
  -t arm64-v8a \
  -t armeabi-v7a \
  -t x86_64 \
  -o "$FFI_OUT" \
  build -p upriv-ffi --release --locked

# Mobile loads only UniFFI `libupriv_ffi.so`; every crate it uses is linked into it.
# cargo-ndk also copies the other cdylibs the build makes (sevenz-rust2 declares
# one), and the APK would carry them, so every other `.so` goes.
find "$FFI_OUT" -name '*.so' ! -name 'libupriv_ffi.so' -delete

echo "Regenerating Kotlin UniFFI bindings…"
cargo build -p upriv-ffi --release --locked
cargo run -p upriv-ffi --features=cli --bin uniffi-bindgen --locked -- generate \
  --library target/release/libupriv_ffi.so \
  --language kotlin \
  --out-dir apps/mobile/modules/upriv-core/android/src/main/java
node scripts/normalize-uniffi-kotlin.mjs apps/mobile/modules/upriv-core/android/src/main/java/uniffi/upriv_ffi/upriv_ffi.kt

node scripts/android-ffi-stamp.mjs

echo "Done. jniLibs → $FFI_OUT"
find "$FFI_OUT" -name 'libupriv_ffi.so' -print
