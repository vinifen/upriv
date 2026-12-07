import { describe, expect, it } from "vitest";
import { isFullWindowsPath, windowsEnvPath, windowsSystem32Path } from "../windowsPaths";

describe("isFullWindowsPath", () => {
  it("accepts drive and UNC paths and nothing a current folder or drive resolves", () => {
    expect(isFullWindowsPath("C:\\Windows")).toBe(true);
    expect(isFullWindowsPath("c:/Windows")).toBe(true);
    expect(isFullWindowsPath("\\\\server\\share\\tools")).toBe(true);
    expect(isFullWindowsPath("\\Windows")).toBe(false);
    expect(isFullWindowsPath("C:Windows")).toBe(false);
    expect(isFullWindowsPath("Windows")).toBe(false);
    expect(isFullWindowsPath("")).toBe(false);
  });
});

describe("windowsEnvPath", () => {
  it("reads the variable in any case and keeps only a full path", () => {
    expect(windowsEnvPath({ SYSTEMROOT: " C:\\Windows " }, "SystemRoot")).toBe("C:\\Windows");
    expect(windowsEnvPath({ ComSpec: "cmd.exe" }, "ComSpec")).toBeNull();
    expect(windowsEnvPath({}, "LOCALAPPDATA")).toBeNull();
  });
});

describe("windowsSystem32Path", () => {
  it("builds the path from SystemRoot, then windir", () => {
    expect(windowsSystem32Path({ SystemRoot: "C:\\Windows" }, "cmd.exe")).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(windowsSystem32Path({ SystemRoot: "Windows", windir: "D:\\Win" }, "where.exe")).toBe(
      "D:\\Win\\System32\\where.exe",
    );
    expect(windowsSystem32Path({ SystemRoot: "\\Windows" }, "cmd.exe")).toBeNull();
  });
});
