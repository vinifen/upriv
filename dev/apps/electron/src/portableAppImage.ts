import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** First line of the portable file. A second wrap leaves the file alone. */
export const PORTABLE_LAUNCHER_MARK = Buffer.from("#!/bin/sh\n# Upriv portable launcher\n");

const OFFSET_WIDTH = 10;

/**
 * Shell prefix plus the original AppImage bytes.
 * Running the result sets `APPIMAGE_EXTRACT_AND_RUN` so startup does not need
 * system `libfuse2`, and `UPRIV_PORTABLE_FILE` so the data folder stays beside
 * this download rather than the extracted cache copy. The payload extracts and
 * runs in a private folder of this run, removed when the app exits.
 */
export function wrapPortableAppImage(payload: Buffer): Buffer {
  const draft = launcherScript(0);
  const offset = Buffer.byteLength(draft);
  const script = launcherScript(offset);
  if (Buffer.byteLength(script) !== offset) {
    throw new Error("portable launcher length changed while writing the payload offset");
  }
  return Buffer.concat([Buffer.from(script, "utf8"), payload]);
}

/** Check the finished payload even when --prepackaged skips afterPack. */
function checkLinuxBinaries(file: string, releaseDir: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-appimage-check-"));
  try {
    execFileSync(path.resolve(file), ["--appimage-extract", "resources/bin/*"], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
    });
    for (const name of ["upriv-daemon", "libupriv_fuse.so"]) {
      const packed = path.join(dir, "squashfs-root", "resources", "bin", name);
      const stat = fs.lstatSync(packed, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size || (name === "upriv-daemon" && !(stat.mode & 0o100))) {
        throw new Error(`AppImage missing or invalid resources/bin/${name}`);
      }
      if (!fs.readFileSync(packed).equals(fs.readFileSync(path.join(releaseDir, name)))) {
        throw new Error(`AppImage resources/bin/${name} differs from the release build`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function wrapAppImageFile(file: string, releaseDir: string): void {
  const current = fs.readFileSync(file);
  if (current.subarray(0, PORTABLE_LAUNCHER_MARK.length).equals(PORTABLE_LAUNCHER_MARK)) return;
  try {
    checkLinuxBinaries(file, releaseDir);
  } catch (error) {
    // Keep a failed build out of the installer's *.AppImage selection.
    fs.renameSync(file, `${file}.invalid`);
    throw error;
  }
  const wrapped = wrapPortableAppImage(current);
  const tmp = `${file}.wrapping`;
  fs.writeFileSync(tmp, wrapped, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, file);
}

export function wrapAppImageArtifacts(artifactPaths: readonly string[]): void {
  for (const artifact of artifactPaths) {
    if (path.extname(artifact) !== ".AppImage") continue;
    wrapAppImageFile(artifact, path.resolve(__dirname, "../../../target/release"));
  }
}

function launcherScript(payloadOffset: number): string {
  const digits = String(payloadOffset);
  if (digits.length > OFFSET_WIDTH) {
    throw new Error("portable payload offset does not fit");
  }
  const offset = digits.padStart(OFFSET_WIDTH, "0");
  return `#!/bin/sh
# Upriv portable launcher
# The AppImage payload begins at PAYLOAD_OFFSET. Extracting it avoids a system libfuse2.
set -eu
SOURCE=$0
while [ -L "$SOURCE" ]; do
  DIR=$(CDPATH= cd "$(dirname "$SOURCE")" && pwd)
  SOURCE=$(readlink "$SOURCE")
  case $SOURCE in
    /*) ;;
    *) SOURCE=$DIR/$SOURCE ;;
  esac
done
DIR=$(CDPATH= cd "$(dirname "$SOURCE")" && pwd)
FILE=$DIR/$(basename "$SOURCE")
OFFSET_TEXT=${offset}
# Decimal. $((0000000008)) is an octal error in /bin/sh.
PAYLOAD_OFFSET=$(expr "$OFFSET_TEXT" + 0)
SIZE=$(stat -c %s "$FILE")
MTIME=$(stat -c %Y "$FILE")
PAYLOAD_SIZE=$((SIZE - PAYLOAD_OFFSET))
# The runtime extracts the payload into $TMPDIR/appimage_extracted_<MD5 of the
# payload>, a name anyone can work out, and keeps any file already there whose
# size matches. This run's own folder, which only this user can enter, holds
# that extract, and the app starts there, so an empty or relative entry in the
# search lists it inherits (PATH, LD_LIBRARY_PATH, XDG_DATA_DIRS) names nothing
# else. The app gives its children the host's TMPDIR back (UPRIV_HOST_TMPDIR).
case \${TMPDIR:-} in
  /*) TMP_BASE=$TMPDIR ;;
  *) TMP_BASE=/tmp ;;
esac
RUN_DIR=$(mktemp -d "$TMP_BASE/upriv-run.XXXXXX")
cleanup() {
  cd /
  rm -rf "$RUN_DIR" || :
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# Only absolute folders count: the XDG Base Directory spec ignores a relative
# XDG_CACHE_HOME, and a relative HOME would name another folder once the
# launcher is in RUN_DIR.
USE_TEMP=0
case \${XDG_CACHE_HOME:-} in
  /*) DEST_DIR=$XDG_CACHE_HOME/upriv/appimage ;;
  *)
    case \${HOME:-} in
      /*) DEST_DIR=$HOME/.cache/upriv/appimage ;;
      *)
        USE_TEMP=1
        DEST_DIR=$RUN_DIR/payload
        ;;
    esac
    ;;
esac
mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR"
DEST=$DEST_DIR/\${SIZE}-\${MTIME}.AppImage
NEED=0
if [ "$USE_TEMP" = 1 ] || [ ! -f "$DEST" ] || [ -L "$DEST" ]; then
  NEED=1
else
  DEST_SIZE=$(stat -c %s "$DEST")
  if [ "$DEST_SIZE" != "$PAYLOAD_SIZE" ]; then
    NEED=1
  fi
fi
if [ "$NEED" = 1 ]; then
  TMP=$(mktemp "$DEST_DIR/.payload.XXXXXX")
  tail -c +$((PAYLOAD_OFFSET + 1)) "$FILE" > "$TMP"
  chmod 700 "$TMP"
  mv -f "$TMP" "$DEST"
  if [ "$USE_TEMP" = 0 ]; then
    for OLD in "$DEST_DIR"/*.AppImage; do
      if [ -e "$OLD" ] && [ "$OLD" != "$DEST" ]; then
        rm -f "$OLD"
      fi
    done
  fi
fi
chmod 700 "$DEST"
if [ -n "\${UPRIV_PORTABLE_TEST_ECHO:-}" ]; then
  printf '%s\\n' "$FILE"
  printf '%s\\n' "$DEST"
  exit 0
fi
export UPRIV_PORTABLE_FILE=$FILE
export APPIMAGE_EXTRACT_AND_RUN=1
if [ -n "\${TMPDIR+x}" ]; then
  export UPRIV_HOST_TMPDIR="$TMPDIR"
fi
cd "$RUN_DIR"
STATUS=0
TMPDIR=$RUN_DIR "$DEST" "$@" || STATUS=$?
exit "$STATUS"
`;
}
