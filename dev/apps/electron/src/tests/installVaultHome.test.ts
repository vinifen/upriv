import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packagedVaultHome, relocateInstallDirVault } from "../installVaultHome";

/** Windows refuses symlink creation without Developer Mode. The check still runs on Linux. */
function symlinkOrSkip(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "EPERM") return false;
    throw error;
  }
}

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

describe("relocateInstallDirVault", () => {
  function tree(): { root: string; install: string; userData: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-relocate-"));
    return {
      root,
      install: path.join(root, "Programs", "Upriv"),
      userData: path.join(root, "Local", "Upriv"),
    };
  }

  function dataFolder(folder: string, settings: string): void {
    fs.mkdirSync(path.join(folder, ".upriv", "vaults"), { recursive: true });
    fs.writeFileSync(path.join(folder, ".upriv", "settings.toml"), settings);
  }

  it.each(["file", "directory"])("leaves a personal README.md %s in place", (kind) => {
    const { root, install, userData } = tree();
    try {
      dataFolder(install, "ok");
      const readme = path.join(install, "README.md");
      if (kind === "directory") fs.mkdirSync(readme);
      else fs.writeFileSync(readme, "mine");
      expect(relocateInstallDirVault(install, userData).notice).toBeNull();
      expect(fs.existsSync(readme)).toBe(true);
      expect(fs.existsSync(path.join(userData, "README.md"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["LF", "CRLF"])(
    "moves the data folder, backups, alias and %s README into user data",
    (ending) => {
      const { root, install, userData } = tree();
      try {
        dataFolder(install, "ok\n");
        fs.mkdirSync(path.join(install, "upriv-backups", "notes"), { recursive: true });
        fs.writeFileSync(path.join(install, "upriv-backups", "notes", "a.zip"), "zip");
        const readme = fs
          .readFileSync(
            path.resolve(
              __dirname,
              "../../../../crates/upriv-core/src/paths/UPRIV-FOLDER-README.md",
            ),
            "utf8",
          )
          .replace(/\r?\n/g, ending === "CRLF" ? "\r\n" : "\n");
        fs.writeFileSync(path.join(install, "README.md"), readme);
        fs.writeFileSync(path.join(install, ".upriv-data-folders.toml"), "status=active\n");

        const result = relocateInstallDirVault(install, userData);

        expect(result).toEqual({ anchor: path.resolve(userData), notice: null, noticePath: null });
        // User data is named Upriv: the data folder lands in it, never in Upriv/Upriv.
        const moved = userData;
        expect(fs.existsSync(path.join(userData, "Upriv"))).toBe(false);
        expect(fs.readFileSync(path.join(moved, ".upriv", "settings.toml"), "utf8")).toBe("ok\n");
        expect(fs.readFileSync(path.join(moved, "upriv-backups", "notes", "a.zip"), "utf8")).toBe(
          "zip",
        );
        expect(fs.readFileSync(path.join(moved, "README.md"), "utf8")).toBe(readme);
        expect(fs.existsSync(path.join(install, ".upriv"))).toBe(false);
        expect(fs.existsSync(path.join(install, "upriv-backups"))).toBe(false);
        expect(fs.readFileSync(path.join(userData, ".upriv-data-folders.toml"), "utf8")).toBe(
          "status=active\n",
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("moves the data folder of the program's Upriv folder and removes that folder once empty", () => {
    const { root, install, userData } = tree();
    try {
      dataFolder(path.join(install, "Upriv"), "portable\n");
      fs.mkdirSync(path.join(install, "Upriv", "upriv-backups"), { recursive: true });

      const result = relocateInstallDirVault(install, userData);

      expect(result.notice).toBeNull();
      expect(result.anchor).toBe(path.resolve(userData));
      expect(fs.readFileSync(path.join(userData, ".upriv", "settings.toml"), "utf8")).toBe(
        "portable\n",
      );
      expect(fs.existsSync(path.join(userData, "upriv-backups"))).toBe(true);
      expect(fs.existsSync(path.join(install, "Upriv"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("moves the data folder into the Upriv folder of a user-data folder named otherwise", () => {
    const { root, install } = tree();
    const userData = path.join(root, "Local", "AppHome");
    try {
      dataFolder(install, "ok\n");

      const result = relocateInstallDirVault(install, userData);

      expect(result.notice).toBeNull();
      expect(fs.readFileSync(path.join(userData, "Upriv", ".upriv", "settings.toml"), "utf8")).toBe(
        "ok\n",
      );
      expect(fs.existsSync(path.join(userData, ".upriv"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps both data folders when user data already holds one in its Upriv folder", () => {
    const { root, install, userData } = tree();
    try {
      dataFolder(install, "install\n");
      dataFolder(path.join(userData, "Upriv"), "user\n");

      const result = relocateInstallDirVault(install, userData);

      expect(result).toEqual({
        anchor: path.resolve(userData),
        notice: "left_behind",
        noticePath: path.resolve(install),
      });
      expect(fs.readFileSync(path.join(install, ".upriv", "settings.toml"), "utf8")).toBe(
        "install\n",
      );
      expect(fs.readFileSync(path.join(userData, "Upriv", ".upriv", "settings.toml"), "utf8")).toBe(
        "user\n",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps both data folders when user data already holds .upriv", () => {
    const { root, install, userData } = tree();
    try {
      dataFolder(path.join(install, "Upriv"), "install\n");
      dataFolder(userData, "user\n");

      const result = relocateInstallDirVault(install, userData);

      expect(result.notice).toBe("left_behind");
      expect(result.noticePath).toBe(path.join(path.resolve(install), "Upriv"));
      expect(fs.existsSync(path.join(install, "Upriv", ".upriv", "settings.toml"))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("moves nothing when a name it would move is taken where the data folder goes", () => {
    const { root, install, userData } = tree();
    try {
      dataFolder(install, "ok\n");
      fs.mkdirSync(path.join(install, "upriv-backups"), { recursive: true });
      fs.mkdirSync(path.join(userData, "upriv-backups"), { recursive: true });

      const result = relocateInstallDirVault(install, userData);

      expect(result).toEqual({
        anchor: path.resolve(install),
        notice: "move_failed",
        noticePath: path.resolve(install),
      });
      expect(fs.existsSync(path.join(install, ".upriv", "settings.toml"))).toBe(true);
      expect(fs.existsSync(path.join(install, "upriv-backups"))).toBe(true);
      expect(fs.existsSync(path.join(userData, ".upriv"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does nothing when the install directory has no data folder", () => {
    const { root, install, userData } = tree();
    try {
      fs.mkdirSync(path.join(install, "Upriv"), { recursive: true });
      const result = relocateInstallDirVault(install, userData);
      expect(result).toEqual({
        anchor: path.resolve(userData),
        notice: null,
        noticePath: null,
      });
      expect(fs.existsSync(path.join(userData, "Upriv"))).toBe(false);
      expect(fs.existsSync(path.join(install, "Upriv"))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the data folder and its backups where they are when it contains a symlink", () => {
    const { root, install, userData } = tree();
    try {
      dataFolder(install, "ok\n");
      fs.mkdirSync(path.join(install, "upriv-backups"), { recursive: true });
      if (!symlinkOrSkip("settings.toml", path.join(install, ".upriv", "link"))) return;

      const result = relocateInstallDirVault(install, userData);

      expect(result.notice).toBe("move_failed");
      expect(result.anchor).toBe(path.resolve(install));
      expect(fs.readFileSync(path.join(install, ".upriv", "settings.toml"), "utf8")).toBe("ok\n");
      expect(fs.existsSync(path.join(install, "upriv-backups"))).toBe(true);
      expect(fs.existsSync(path.join(userData, ".upriv"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
