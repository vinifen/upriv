import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  installDirFromRegExport,
  readWinFspInstallDir,
  windowsPowerShellPath,
  winfspDllName,
  winfspDllPath,
  winfspInstallSucceeded,
  winfspScriptCandidates,
} from "../ensureWinFsp";

/** A file as `reg export` writes it: UTF-16 with a byte order mark, CRLF lines. */
function regExport(...lines: string[]): Buffer {
  const text = ["Windows Registry Editor Version 5.00", "", ...lines, ""].join("\r\n");
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

describe("winfspDllName", () => {
  it("follows the process architecture", () => {
    expect(winfspDllName("x64")).toBe("winfsp-x64.dll");
    expect(winfspDllName("arm64")).toBe("winfsp-a64.dll");
    expect(winfspDllName("ia32")).toBe("winfsp-x86.dll");
    expect(winfspDllName("linux")).toBeNull();
  });
});

describe("winfspDllPath", () => {
  it("names the DLL for this architecture in bin of the install folder", () => {
    expect(winfspDllPath("C:\\Program Files (x86)\\WinFsp\\", "x64")).toBe(
      "C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll",
    );
    expect(winfspDllPath("D:\\Tools\\WinFsp", "arm64")).toBe(
      "D:\\Tools\\WinFsp\\bin\\winfsp-a64.dll",
    );
    expect(winfspDllPath("\\\\server\\share\\WinFsp", "x64")).toBe(
      "\\\\server\\share\\WinFsp\\bin\\winfsp-x64.dll",
    );
  });

  it("gives none for a folder that is not a full path, or an architecture WinFsp has no DLL for", () => {
    expect(winfspDllPath("WinFsp", "x64")).toBeNull();
    expect(winfspDllPath("\\WinFsp", "x64")).toBeNull();
    expect(winfspDllPath("C:WinFsp", "x64")).toBeNull();
    expect(winfspDllPath("C:\\WinFsp", "ppc64")).toBeNull();
  });
});

describe("installDirFromRegExport", () => {
  it("reads the install folder of the exported key, in any language", () => {
    const file = regExport(
      "[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\WinFsp]",
      '"InstallDir"="D:\\\\Programas\\\\Café 日本\\\\WinFsp\\\\"',
      '"MountUseMountmgrFromFSD"=dword:00000001',
    );
    expect(installDirFromRegExport(file)).toBe("D:\\Programas\\Café 日本\\WinFsp\\");
  });

  it("undoes the file's escapes", () => {
    const file = regExport(
      "[HKEY_LOCAL_MACHINE\\SOFTWARE\\WinFsp]",
      '"installdir"="C:\\\\Tools\\\\\\"Win\\"Fsp\\\\"',
    );
    expect(installDirFromRegExport(file)).toBe('C:\\Tools\\"Win"Fsp\\');
  });

  it("never takes a value of a subkey", () => {
    const file = regExport(
      "[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\WinFsp]",
      "",
      "[HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\WinFsp\\Services\\memfs64]",
      '"InstallDir"="C:\\\\Elsewhere\\\\"',
    );
    expect(installDirFromRegExport(file)).toBeNull();
  });

  it("reads nothing from a value that is not a string, or from no key", () => {
    expect(
      installDirFromRegExport(
        regExport(
          "[HKEY_LOCAL_MACHINE\\SOFTWARE\\WinFsp]",
          '"InstallDir"=hex(2):43,00,3a,00,5c,00,00,00',
        ),
      ),
    ).toBeNull();
    expect(installDirFromRegExport(regExport())).toBeNull();
    expect(installDirFromRegExport(new Uint8Array())).toBeNull();
  });
});

describe("readWinFspInstallDir", () => {
  it("runs nothing and reads none when the system folder is unknown", async () => {
    await expect(readWinFspInstallDir({})).resolves.toBeNull();
    await expect(readWinFspInstallDir({ SystemRoot: "Windows" })).resolves.toBeNull();
  });
});

describe("windowsPowerShellPath", () => {
  it("names PowerShell by its full path under System32, never by name", () => {
    expect(windowsPowerShellPath({ SystemRoot: "C:\\Windows" })).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({ SystemRoot: "Windows" })).toBeNull();
  });
});

describe("winfspScriptCandidates", () => {
  it("looks in the packaged resources and then the dev tree", () => {
    expect(winfspScriptCandidates("C:\\Upriv\\resources", "C:\\src\\electron")).toEqual([
      path.join("C:\\Upriv\\resources", "winfsp", "install-winfsp.ps1"),
      path.join("C:\\src\\electron", "build", "winfsp", "install-winfsp.ps1"),
    ]);
  });
});

describe("winfspInstallSucceeded", () => {
  it("accepts msiexec success and reboot-required, and rejects a declined prompt", () => {
    expect(winfspInstallSucceeded(0)).toBe(true);
    expect(winfspInstallSucceeded(3010)).toBe(true);
    expect(winfspInstallSucceeded(1602)).toBe(false);
  });
});
