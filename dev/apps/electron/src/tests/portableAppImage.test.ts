import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  PORTABLE_LAUNCHER_MARK,
  wrapAppImageFile,
  wrapPortableAppImage,
} from "../portableAppImage";

describe("wrapPortableAppImage", () => {
  it.runIf(process.platform === "linux")("only wraps a payload with both release binaries", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-image-build-"));
    try {
      const file = path.join(root, "Upriv.AppImage");
      const helper = path.join(root, "libupriv_fuse.so");
      fs.writeFileSync(path.join(root, "upriv-daemon"), "daemon", { mode: 0o755 });
      fs.writeFileSync(helper, "helper");
      const payload = `#!/bin/sh
set -eu
[ "$1" = --appimage-extract ] && [ "$2" = 'resources/bin/*' ] || exit 1
bin=squashfs-root/resources/bin
mkdir -p "$bin"
cp "$(dirname "$0")/upriv-daemon" "$bin/"
`;
      fs.writeFileSync(file, payload, { mode: 0o755 });
      expect(() => wrapAppImageFile(file, root)).toThrow("resources/bin/libupriv_fuse.so");
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.readFileSync(`${file}.invalid`, "utf8")).toBe(payload);
      fs.renameSync(`${file}.invalid`, file);

      fs.appendFileSync(file, 'printf stale > "$bin/libupriv_fuse.so"\n');
      expect(() => wrapAppImageFile(file, root)).toThrow("differs from the release build");

      fs.renameSync(`${file}.invalid`, file);
      fs.appendFileSync(file, 'cp "$(dirname "$0")/libupriv_fuse.so" "$bin/"\n');
      wrapAppImageFile(file, root);
      expect(fs.readFileSync(file).subarray(0, PORTABLE_LAUNCHER_MARK.length)).toEqual(
        PORTABLE_LAUNCHER_MARK,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the payload after the launcher and does not wrap twice", () => {
    const payload = Buffer.from("not-an-elf-but-the-bytes-we-keep\n$(echo HACKED)\n");
    const wrapped = wrapPortableAppImage(payload);
    expect(wrapped.subarray(0, PORTABLE_LAUNCHER_MARK.length)).toEqual(PORTABLE_LAUNCHER_MARK);
    expect(wrapped.subarray(wrapped.length - payload.length)).toEqual(payload);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-"));
    const file = path.join(root, "Upriv.AppImage");
    const cache = path.join(root, "cache");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });
    const ran = spawnSync(file, [], {
      env: { ...process.env, UPRIV_PORTABLE_TEST_ECHO: "1", XDG_CACHE_HOME: cache },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    expect(ran.stdout).not.toContain("HACKED");
    const [portableFile, extracted] = ran.stdout.trim().split("\n");
    expect(portableFile).toBe(file);
    expect(fs.readFileSync(extracted)).toEqual(payload);

    wrapAppImageFile(file, root);
    expect(fs.readFileSync(file)).toEqual(wrapped);
  });

  it("restricts cache directory permissions and removes stale extracted versions", () => {
    const payload = Buffer.from("#!/bin/sh\necho ok\n");
    const wrapped = wrapPortableAppImage(payload);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-prune-"));
    const file = path.join(root, "Upriv.AppImage");
    const cache = path.join(root, "cache");
    const destDir = path.join(cache, "upriv", "appimage");
    fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
    const stale = path.join(destDir, "1-1.AppImage");
    fs.writeFileSync(stale, "old-binary");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });

    const ran = spawnSync(file, [], {
      env: { ...process.env, UPRIV_PORTABLE_TEST_ECHO: "1", XDG_CACHE_HOME: cache },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    const [, extracted] = ran.stdout.trim().split("\n");
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(extracted)).toBe(true);
    expect(fs.statSync(destDir).mode & 0o777).toBe(0o700);
  });

  it("keeps the payload in the run folder and removes it when HOME and XDG_CACHE_HOME are unset", () => {
    const payload = Buffer.from("#!/bin/sh\nprintf '%s\\n' \"$0\"\nexit 7\n");
    const wrapped = wrapPortableAppImage(payload);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-tmp-"));
    const tmpBase = path.join(root, "tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const file = path.join(root, "Upriv.AppImage");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });

    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpBase };
    const ran = spawnSync(file, [], { env, encoding: "utf8" });
    expect(ran.status).toBe(7);
    const extractedDir = path.dirname(ran.stdout.trim());
    expect(path.basename(extractedDir)).toBe("payload");
    expect(path.dirname(extractedDir).startsWith(path.join(tmpBase, "upriv-run."))).toBe(true);
    expect(fs.existsSync(path.dirname(extractedDir))).toBe(false);
    expect(fs.readdirSync(tmpBase)).toEqual([]);
  });

  it("ignores a relative XDG_CACHE_HOME", () => {
    const wrapped = wrapPortableAppImage(Buffer.from("#!/bin/sh\nexit 0\n"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-xdg-"));
    const file = path.join(root, "Upriv.AppImage");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });

    const ran = spawnSync(file, [], {
      cwd: root,
      env: {
        ...process.env,
        UPRIV_PORTABLE_TEST_ECHO: "1",
        HOME: root,
        XDG_CACHE_HOME: "relative-cache",
      },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    const [, extracted] = ran.stdout.trim().split("\n");
    expect(path.dirname(extracted)).toBe(path.join(root, ".cache", "upriv", "appimage"));
    expect(fs.existsSync(path.join(root, "relative-cache"))).toBe(false);
  });

  // The payload stands in for the AppImage runtime: it reports the folder it
  // runs in, its TMPDIR, the host's TMPDIR, and the run folder's mode.
  const reportPayload = Buffer.from(
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$TMPDIR" "$(pwd)" "${UPRIV_HOST_TMPDIR-unset}" "$(stat -c %a "$TMPDIR")"',
      "exit 3",
      "",
    ].join("\n"),
  );

  function runReporting(tmpdir: string | undefined): { status: number | null; lines: string[] } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-run-"));
    const file = path.join(root, "Upriv.AppImage");
    fs.writeFileSync(file, wrapPortableAppImage(reportPayload), { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: path.join(root, "cache") };
    delete env.TMPDIR;
    if (tmpdir !== undefined) env.TMPDIR = tmpdir;
    const ran = spawnSync(file, [], { cwd: root, env, encoding: "utf8" });
    return { status: ran.status, lines: ran.stdout.trim().split("\n") };
  }

  it("runs the payload in a private run folder under TMPDIR and removes it", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-host-tmp-"));
    const { status, lines } = runReporting(tmpBase);
    expect(status).toBe(3);
    const [runDir, cwd, hostTmpdir, mode] = lines;
    expect(path.dirname(runDir)).toBe(tmpBase);
    expect(path.basename(runDir).startsWith("upriv-run.")).toBe(true);
    expect(cwd).toBe(runDir);
    expect(hostTmpdir).toBe(tmpBase);
    expect(mode).toBe("700");
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it.each([
    ["unset", undefined, "unset"],
    ["relative", "relative-tmp", "relative-tmp"],
  ])("makes the run folder in /tmp when TMPDIR is %s", (_case, tmpdir, hostTmpdir) => {
    const { status, lines } = runReporting(tmpdir);
    expect(status).toBe(3);
    const [runDir, cwd, reported] = lines;
    expect(path.dirname(runDir)).toBe("/tmp");
    expect(path.basename(runDir).startsWith("upriv-run.")).toBe(true);
    expect(cwd).toBe(runDir);
    expect(reported).toBe(hostTmpdir);
    expect(fs.existsSync(runDir)).toBe(false);
  });
});
