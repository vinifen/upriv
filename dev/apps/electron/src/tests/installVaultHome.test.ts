import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linuxUserDataHome, packagedVaultHome, windowsInstalledAppHome } from "../installVaultHome";

describe("packagedVaultHome", () => {
  it("keeps a portable exe and an AppImage beside the program", () => {
    expect(
      packagedVaultHome({
        platform: "win32",
        portableExecutableDir: "D:\\Upriv",
      }),
    ).toBe("portable");
    expect(packagedVaultHome({ platform: "linux", appImageFile: true })).toBe("portable");
    expect(packagedVaultHome({ platform: "linux", portableFile: true })).toBe("portable");
  });

  it("uses user data for an installer, including a writable install folder", () => {
    expect(packagedVaultHome({ platform: "win32" })).toBe("installed");
    expect(packagedVaultHome({ platform: "linux", appImageFile: false })).toBe("installed");
    expect(packagedVaultHome({ platform: "darwin" })).toBe("installed");
  });
});

describe("linuxUserDataHome", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-linux-home-"));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("makes the folder it sits in for an account that has none yet", () => {
    const share = path.join(home, ".local", "share");
    expect(linuxUserDataHome({ HOME: home })).toBe(path.join(share, "upriv"));
    expect(fs.readdirSync(share)).toEqual([]);
    expect(fs.statSync(share).mode & 0o777).toBe(0o700);
  });

  it("follows XDG_DATA_HOME, and only an absolute one", () => {
    const data = path.join(home, "data");
    expect(linuxUserDataHome({ HOME: home, XDG_DATA_HOME: data })).toBe(path.join(data, "upriv"));
    expect(fs.existsSync(data)).toBe(true);
    expect(linuxUserDataHome({ HOME: home, XDG_DATA_HOME: "data" })).toBe(
      path.join(home, ".local", "share", "upriv"),
    );
  });

  it("still answers when the folder cannot be made", () => {
    fs.writeFileSync(path.join(home, ".local"), "");
    expect(linuxUserDataHome({ HOME: home })).toBe(path.join(home, ".local", "share", "upriv"));
    expect(linuxUserDataHome({})).toBeNull();
  });
});

describe("windowsInstalledAppHome", () => {
  let root: string;
  let install: string;
  let userData: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-app-home-"));
    install = path.join(root, "Programs", "Upriv");
    userData = path.join(root, "Local", "Upriv");
    fs.mkdirSync(install, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function dataFolder(folder: string): void {
    fs.mkdirSync(path.join(folder, ".upriv", "vaults"), { recursive: true });
    fs.writeFileSync(path.join(folder, ".upriv", "app_settings.toml"), folder);
  }

  function list(folder: string): void {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, ".upriv-data-folders.toml"), "");
  }

  /** Every file and folder under the test's root. */
  function everything(): string[] {
    return fs.readdirSync(root, { recursive: true }).map(String).sort();
  }

  it("is the user-data folder when no folder holds anything", () => {
    fs.writeFileSync(path.join(install, "Upriv.exe"), "");
    expect(windowsInstalledAppHome(install, userData)).toBe(userData);
  });

  it.each([
    ["a data folder beside the program", () => dataFolder(install)],
    ["a data folder in its Upriv folder", () => dataFolder(path.join(install, "Upriv"))],
    ["the data folder list", () => list(install)],
  ])("is the install folder when only that one holds %s, left as it is", (_name, make) => {
    make();
    const before = everything();
    expect(windowsInstalledAppHome(install, userData)).toBe(install);
    expect(everything()).toEqual(before);
  });

  it.each([
    ["a data folder", () => dataFolder(userData)],
    ["a data folder in its Upriv folder", () => dataFolder(path.join(userData, "Upriv"))],
    ["the data folder list", () => list(userData)],
  ])("is the user-data folder when it holds %s, with both left as they are", (_name, make) => {
    dataFolder(install);
    make();
    const before = everything();
    expect(windowsInstalledAppHome(install, userData)).toBe(userData);
    expect(everything()).toEqual(before);
  });

  it("does not take a file named .upriv for a data folder", () => {
    fs.writeFileSync(path.join(install, ".upriv"), "");
    expect(windowsInstalledAppHome(install, userData)).toBe(userData);
  });
});
