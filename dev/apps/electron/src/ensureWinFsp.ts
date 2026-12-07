import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isFullWindowsPath, windowsSystem32Path } from "./windowsPaths";

const execFileAsync = promisify(execFile);

/** msiexec: success, reboot required. */
const WINFSP_SUCCESS_CODES = new Set([0, 3010]);

const DLL_BY_ARCH: Record<string, string> = {
  x64: "winfsp-x64.dll",
  arm64: "winfsp-a64.dll",
  ia32: "winfsp-x86.dll",
};

/** The key WinFsp's installer writes its install folder to, as `reg.exe` names it. */
const WINFSP_KEY = "HKLM\\SOFTWARE\\WinFsp";

const REG_EXPORT_TIMEOUT_MS = 15_000;

export function winfspDllName(arch: string): string | null {
  return DLL_BY_ARCH[arch] ?? null;
}

/**
 * The DLL for this process architecture in `bin\` of WinFsp's install folder,
 * where the daemon loads it from. A folder that is not a full path gives none.
 */
export function winfspDllPath(installDir: string, arch: string): string | null {
  const dll = winfspDllName(arch);
  if (dll === null || !isFullWindowsPath(installDir)) return null;
  return path.win32.join(installDir, "bin", dll);
}

/**
 * The `InstallDir` string of the key a `reg export` file holds: a value of the
 * file's first section, the exported key itself, never one of its subkeys.
 * `reg export` writes UTF-16 with a byte order mark, so a folder name in any
 * language reads back as it is.
 */
export function installDirFromRegExport(bytes: Uint8Array): string | null {
  const utf16 = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  const text = new TextDecoder(utf16 ? "utf-16le" : "utf-8").decode(bytes);
  let inKey = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("[")) {
      if (inKey) return null;
      inKey = true;
      continue;
    }
    const value = inKey ? /^"InstallDir"="((?:[^"\\]|\\.)*)"$/i.exec(line) : null;
    if (value) return value[1].replace(/\\(.)/g, "$1");
  }
  return null;
}

/**
 * WinFsp's install folder: `InstallDir` of `HKLM\SOFTWARE\WinFsp` in the
 * 32-bit view, where the daemon and WinFsp's own loader read it. `reg.exe`
 * prints a value in the console's code page, which cannot hold every folder
 * name, so the key is exported to a file of a folder of its own, removed once
 * read. Null when WinFsp is not installed or the key cannot be read.
 */
export async function readWinFspInstallDir(env: NodeJS.ProcessEnv): Promise<string | null> {
  const reg = windowsSystem32Path(env, "reg.exe");
  if (reg === null) return null;
  let folder: string;
  try {
    folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "upriv-winfsp-"));
  } catch {
    return null;
  }
  try {
    const file = path.join(folder, "winfsp.reg");
    await execFileAsync(reg, ["export", WINFSP_KEY, file, "/reg:32", "/y"], {
      windowsHide: true,
      timeout: REG_EXPORT_TIMEOUT_MS,
    });
    return installDirFromRegExport(await fs.promises.readFile(file));
  } catch {
    return null;
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** True when the DLL the daemon would load for `arch` is in WinFsp's install folder. */
export async function winfspRuntimeInstalled(
  env: NodeJS.ProcessEnv,
  arch: string,
): Promise<boolean> {
  const installDir = await readWinFspInstallDir(env);
  const dll = installDir === null ? null : winfspDllPath(installDir, arch);
  if (dll === null) return false;
  try {
    return (await fs.promises.stat(dll)).isFile();
  } catch {
    return false;
  }
}

/** Windows PowerShell by its full path under System32; null when the system folder is unknown. */
export function windowsPowerShellPath(env: NodeJS.ProcessEnv): string | null {
  return windowsSystem32Path(env, "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function bundledWinFspScript(resourcesPath: string): string {
  return path.join(resourcesPath, "winfsp", "install-winfsp.ps1");
}

/** Packaged `resources/winfsp`, then the dev tree beside the Electron app. */
export function winfspScriptCandidates(resourcesPath: string, appPath: string): string[] {
  return [
    bundledWinFspScript(resourcesPath),
    path.join(appPath, "build", "winfsp", "install-winfsp.ps1"),
  ];
}

export function winfspInstallSucceeded(code: number): boolean {
  return WINFSP_SUCCESS_CODES.has(code);
}

export function runBundledWinFspInstaller(script: string): Promise<number> {
  const powershell = windowsPowerShellPath(process.env);
  if (powershell === null) return Promise.resolve(1);
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
      { windowsHide: true },
      (error) => {
        if (!error) {
          resolve(0);
          return;
        }
        const code = "code" in error && typeof error.code === "number" ? error.code : 1;
        resolve(code);
      },
    );
  });
}
