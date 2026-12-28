import { describe, expect, it } from "vitest";
import { cleanPathList, cleanSearchLists, hostTmpdir, terminalEnv } from "../childEnv";

const APPDIR = "/tmp/upriv-run.Ab12Cd/appimage_extracted_0123";

describe("cleanPathList", () => {
  it("keeps only absolute entries", () => {
    expect(cleanPathList("/usr/bin::./bin:bin:/bin:")).toBe("/usr/bin:/bin");
    expect(cleanPathList("./share/:/usr/share/")).toBe("/usr/share/");
  });

  it("drops entries inside the AppImage's folder", () => {
    expect(cleanPathList(`${APPDIR}:${APPDIR}/usr/sbin:/usr/bin`, APPDIR)).toBe("/usr/bin");
    expect(cleanPathList(`${APPDIR}/usr/lib/:${APPDIR}/../other`, APPDIR)).toBe(
      `${APPDIR}/../other`,
    );
  });

  it("keeps entries that only share a prefix with the AppImage's folder", () => {
    expect(cleanPathList(`${APPDIR}-other/bin`, APPDIR)).toBe(`${APPDIR}-other/bin`);
  });

  it("ignores an AppImage folder that is relative or the root", () => {
    expect(cleanPathList("/usr/bin:/opt/bin", "opt")).toBe("/usr/bin:/opt/bin");
    expect(cleanPathList("/usr/bin:/opt/bin", "/")).toBe("/usr/bin:/opt/bin");
  });

  it("is empty when nothing is left", () => {
    expect(cleanPathList(":", APPDIR)).toBe("");
    expect(cleanPathList(`${APPDIR}/usr/lib:`, APPDIR)).toBe("");
  });
});

describe("cleanSearchLists", () => {
  it("cleans each search list and removes one with nothing left", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: `${APPDIR}:/usr/bin:`,
      LD_LIBRARY_PATH: `${APPDIR}/usr/lib:`,
      XDG_DATA_DIRS: "./share/:/usr/share/",
      GSETTINGS_SCHEMA_DIR: `${APPDIR}/usr/share/glib-2.0/schemas:`,
      HOME: "/home/someone",
    };
    cleanSearchLists(env);
    expect(env).toEqual({
      PATH: `${APPDIR}:/usr/bin`,
      LD_LIBRARY_PATH: `${APPDIR}/usr/lib`,
      XDG_DATA_DIRS: "/usr/share/",
      GSETTINGS_SCHEMA_DIR: `${APPDIR}/usr/share/glib-2.0/schemas`,
      HOME: "/home/someone",
    });

    cleanSearchLists(env, APPDIR);
    expect(env).toEqual({ PATH: "/usr/bin", XDG_DATA_DIRS: "/usr/share/", HOME: "/home/someone" });
  });
});

describe("hostTmpdir", () => {
  it("is TMPDIR outside the portable launcher", () => {
    expect(hostTmpdir({ TMPDIR: "/var/tmp" })).toBe("/var/tmp");
    expect(hostTmpdir({})).toBeUndefined();
  });

  it("is the host's TMPDIR inside the portable launcher's run", () => {
    const run = { UPRIV_PORTABLE_FILE: "/home/someone/Upriv.AppImage", TMPDIR: "/tmp/upriv-run.x" };
    expect(hostTmpdir({ ...run, UPRIV_HOST_TMPDIR: "/var/tmp" })).toBe("/var/tmp");
    expect(hostTmpdir(run)).toBeUndefined();
  });
});

describe("terminalEnv", () => {
  it("leaves out what names the AppImage or Electron in a portable run", () => {
    const env = terminalEnv(
      {
        APPDIR,
        APPIMAGE: "/home/someone/.cache/upriv/appimage/1-2.AppImage",
        ARGV0: "/home/someone/.cache/upriv/appimage/1-2.AppImage",
        OWD: "/tmp/upriv-run.Ab12Cd",
        APPIMAGE_EXTRACT_AND_RUN: "1",
        UPRIV_PORTABLE_FILE: "/home/someone/Upriv.AppImage",
        UPRIV_HOST_TMPDIR: "/var/tmp",
        TMPDIR: "/tmp/upriv-run.Ab12Cd",
        ELECTRON_RUN_AS_NODE: "1",
        ELECTRON_NO_ATTACH_CONSOLE: "1",
        PATH: `${APPDIR}:${APPDIR}/usr/sbin:/usr/local/bin:/usr/bin:`,
        LD_LIBRARY_PATH: `${APPDIR}/usr/lib:`,
        XDG_DATA_DIRS: "./share/:/usr/share/gnome:/usr/local/share/:/usr/share/:",
        GSETTINGS_SCHEMA_DIR: `${APPDIR}/usr/share/glib-2.0/schemas:`,
        HOME: "/home/someone",
        TERMINAL: "kitty",
      },
      "linux",
    );
    expect(env).toEqual({
      TMPDIR: "/var/tmp",
      PATH: "/usr/local/bin:/usr/bin",
      XDG_DATA_DIRS: "/usr/share/gnome:/usr/local/share/:/usr/share/",
      HOME: "/home/someone",
      TERMINAL: "kitty",
    });
  });

  it("removes the run's TMPDIR when the host had none", () => {
    const env = terminalEnv(
      { UPRIV_PORTABLE_FILE: "/home/someone/Upriv.AppImage", TMPDIR: "/tmp/upriv-run.x" },
      "linux",
    );
    expect(env).toEqual({});
  });

  it("keeps the host's environment outside an AppImage", () => {
    const host = { PATH: "/usr/bin:/bin", TMPDIR: "/var/tmp", LANG: "pt_BR.UTF-8" };
    expect(terminalEnv(host, "linux")).toEqual(host);
  });

  it("keeps the person's font list, and leaves out Upriv's own", () => {
    const own = "/opt/Upriv/resources";
    const mine = { FONTCONFIG_FILE: "/home/someone/fonts.conf" };
    expect(terminalEnv(mine, "linux", own)).toEqual(mine);
    expect(terminalEnv({ FONTCONFIG_FILE: `${own}/fonts/fonts.conf` }, "linux", own)).toEqual({});
  });

  it("strips npm dev-launcher variables such as npm_config_prefix while keeping user env", () => {
    const env = terminalEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/someone",
        NPM_TOKEN: "keep-me",
        npm_config_prefix: "/repo/dev/apps/electron",
        npm_lifecycle_event: "dev",
        npm_package_name: "upriv-electron",
        npm_command: "run-script",
        npm_execpath: "/usr/lib/node_modules/npm/bin/npm-cli.js",
        npm_node_execpath: "/usr/bin/node",
        INIT_CWD: "/repo/dev",
      },
      "linux",
    );
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      NPM_TOKEN: "keep-me",
    });
  });

  it("leaves Windows search lists as they are", () => {
    const env = terminalEnv(
      { Path: "C:\\Windows\\system32;C:\\Tools", ELECTRON_RUN_AS_NODE: "1" },
      "win32",
    );
    expect(env).toEqual({ Path: "C:\\Windows\\system32;C:\\Tools" });
  });
});
