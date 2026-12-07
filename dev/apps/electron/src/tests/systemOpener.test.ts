import { describe, expect, it, vi } from "vitest";
import {
  appImageOpener,
  gvariantStrings,
  runsFromAppImage,
  systemOpener,
  type OpenerChild,
  type OpenerHost,
  type SystemOpener,
} from "../systemOpener";

/** A child that starts and, unless `code` is undefined, exits with `code`. */
function child(code?: number | null): OpenerChild {
  return {
    unref: vi.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "spawn") listener();
      if (event === "exit" && code !== undefined) listener(code);
      return undefined;
    },
  };
}

function failingChild(): OpenerChild {
  return {
    unref: vi.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "error") listener(new Error("spawn EACCES"));
      return undefined;
    },
  };
}

const CLEAN_ENV = { HOME: "/home/me", TMPDIR: "/tmp" };

function host(
  spawn: OpenerHost["spawn"],
  binaries: readonly string[] = ["/usr/bin/xdg-open", "/usr/bin/gdbus"],
): OpenerHost {
  return { env: CLEAN_ENV, canExecute: (file) => binaries.includes(file), spawn };
}

function fallbackShell(): SystemOpener {
  return {
    openPath: vi.fn(async () => ""),
    showItemInFolder: vi.fn(),
    openExternal: vi.fn(async () => undefined),
  };
}

const DETACHED = { env: CLEAN_ENV, detached: true, stdio: "ignore" };

describe("runsFromAppImage", () => {
  it("is a Linux run whose AppRun named its folder", () => {
    expect(runsFromAppImage({ APPDIR: "/tmp/.mount_Upriv" }, "linux")).toBe(true);
    expect(runsFromAppImage({}, "linux")).toBe(false);
    expect(runsFromAppImage({ APPDIR: "C:\\Upriv" }, "win32")).toBe(false);
    expect(runsFromAppImage({ APPDIR: "/Applications/Upriv" }, "darwin")).toBe(false);
  });
});

describe("systemOpener", () => {
  it("keeps Electron's shell outside the AppImage", () => {
    const shell = fallbackShell();
    const spawn = vi.fn();
    expect(systemOpener(shell, host(spawn), {}, "linux")).toBe(shell);
    expect(systemOpener(shell, host(spawn), { APPDIR: "/x" }, "win32")).toBe(shell);
  });

  it("opens with the system's tools from the AppImage", async () => {
    const shell = fallbackShell();
    const spawn = vi.fn(() => child(0));
    const opener = systemOpener(shell, host(spawn), { APPDIR: "/tmp/.mount_Upriv" }, "linux");
    expect(opener).not.toBe(shell);
    await expect(opener.openPath("/home/me/Vaults")).resolves.toBe("");
    expect(spawn).toHaveBeenCalledWith("/usr/bin/xdg-open", ["/home/me/Vaults"], DETACHED);
    expect(shell.openPath).not.toHaveBeenCalled();
  });
});

describe("appImageOpener / openPath", () => {
  it("answers why xdg-open could not open the folder", async () => {
    const opener = appImageOpener(host(vi.fn(() => child(4))), fallbackShell());
    await expect(opener.openPath("/home/me/Vaults")).resolves.toBe("xdg-open exited with 4");
    const failed = appImageOpener(host(vi.fn(() => failingChild())), fallbackShell());
    await expect(failed.openPath("/home/me/Vaults")).resolves.toBe("spawn EACCES");
  });

  it("hands the folder to the fallback when the system has no xdg-open", async () => {
    const spawn = vi.fn();
    const shell = fallbackShell();
    await appImageOpener(host(spawn, []), shell).openPath("/home/me/Vaults");
    expect(shell.openPath).toHaveBeenCalledWith("/home/me/Vaults");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("never runs an xdg-open outside the system's bin folders", async () => {
    const spawn = vi.fn(() => child(0));
    const shell = fallbackShell();
    await appImageOpener(host(spawn, ["/tmp/.mount_Upriv/usr/bin/xdg-open"]), shell).openPath(
      "/home/me/Vaults",
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(shell.openPath).toHaveBeenCalled();
  });
});

describe("appImageOpener / showItemInFolder", () => {
  it("asks the file manager on the session bus to show the file", async () => {
    const spawn = vi.fn(() => child(0));
    await appImageOpener(host(spawn), fallbackShell()).showItemInFolder(
      "/home/me/it's here/a b.txt",
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      "/usr/bin/gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.FileManager1",
        "--object-path",
        "/org/freedesktop/FileManager1",
        "--method",
        "org.freedesktop.FileManager1.ShowItems",
        "['file:///home/me/it\\'s%20here/a%20b.txt']",
        '""',
      ],
      DETACHED,
    );
  });

  it("opens the file's folder when no file manager answers on the bus", async () => {
    const spawn = vi.fn((command: string) => child(command.endsWith("gdbus") ? 1 : 0));
    await appImageOpener(host(spawn), fallbackShell()).showItemInFolder("/home/me/Notes/a.txt");
    expect(spawn).toHaveBeenLastCalledWith("/usr/bin/xdg-open", ["/home/me/Notes"], DETACHED);
  });

  it("opens the file's folder when the system has no gdbus", async () => {
    const spawn = vi.fn(() => child(0));
    await appImageOpener(host(spawn, ["/usr/bin/xdg-open"]), fallbackShell()).showItemInFolder(
      "/home/me/Notes/a.txt",
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith("/usr/bin/xdg-open", ["/home/me/Notes"], DETACHED);
  });

  it("fails when the folder does not open either", async () => {
    const spawn = vi.fn(() => child(2));
    await expect(
      appImageOpener(host(spawn), fallbackShell()).showItemInFolder("/home/me/Notes/a.txt"),
    ).rejects.toThrow("open_path_failed: xdg-open exited with 2");
  });

  it("hands the file to the fallback when the system has neither tool", async () => {
    const shell = fallbackShell();
    await appImageOpener(host(vi.fn(), []), shell).showItemInFolder("/home/me/Notes/a.txt");
    expect(shell.showItemInFolder).toHaveBeenCalledWith("/home/me/Notes/a.txt");
  });
});

describe("appImageOpener / openExternal", () => {
  it("starts xdg-open on the link and lets it run on alone", async () => {
    const started = child();
    const spawn = vi.fn(() => started);
    await appImageOpener(host(spawn), fallbackShell()).openExternal("https://example.org/");
    expect(spawn).toHaveBeenCalledWith("/usr/bin/xdg-open", ["https://example.org/"], DETACHED);
    expect(started.unref).toHaveBeenCalled();
  });

  it("hands the link to the fallback when the system has no xdg-open", async () => {
    const shell = fallbackShell();
    await appImageOpener(host(vi.fn(), []), shell).openExternal("https://example.org/");
    expect(shell.openExternal).toHaveBeenCalledWith("https://example.org/");
  });
});

describe("gvariantStrings", () => {
  it("quotes each string and escapes quotes and backslashes", () => {
    expect(gvariantStrings(["a", "it's", "back\\slash"])).toBe("['a', 'it\\'s', 'back\\\\slash']");
  });
});
