import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor } from "electron";
import { nativeImage, powerSaveBlocker, protocol, session, shell } from "electron";
import {
  connectDaemonEvents,
  daemonRpc,
  hurryDaemonShutdown,
  killDaemon,
  setDaemonExitHandler,
  startDaemon,
  stopDaemon,
  type DaemonConnection,
} from "./daemon";
import { QUIT_PROBE_TIMEOUT_MS, SHUTDOWN_NOW_TIMEOUT_MS, settleInvoke } from "./daemonProtocol";
import { IDLE_WORK, parseWorkReport, workKeepsAwake, type WorkReport } from "./workReport";
import { classifyDroppedPath, statDroppedImportPaths } from "./droppedImport";
import { ELECTRON_IPC_METHODS } from "./ipcMethods";
import { quitCopyForLocale } from "./quitCopy";
import { QuitNowRequests, type VaultsOpen } from "./quitNowRequest";
import { shouldReloadRenderer } from "./rendererReload";
import { retrievePortalTransferPaths } from "./portalFileTransfer";
import { isAbsoluteOsPath, revealOsPathInFileManager } from "./revealInFileManager";
import { appPageKey, externalNavigationUrl, isSameAppPage } from "./externalNavigation";
import {
  runBundledWinFspInstaller,
  winfspInstallSucceeded,
  winfspRuntimeInstalled,
  winfspScriptCandidates,
} from "./ensureWinFsp";
import {
  fuseInstallPlan,
  fuseRuntimeReady,
  resolveSystemBinary,
  runFuseInstall,
} from "./ensureFuse";
import { createDefaultTerminalHost, openOsPathInTerminal } from "./openInTerminal";
import { cleanSearchLists, terminalEnv } from "./childEnv";
import { keepMemoryOutOfCrashDumps } from "./coreDumps";
import { withSocketTmpdir } from "./instanceLock";
import { fontFolders, holdsFont, ownFontConfig } from "./systemFonts";
import { systemOpener } from "./systemOpener";
import { thirdPartyNoticesPath } from "./thirdPartyNotices";
import {
  isMediaStreamUrl,
  MEDIA_FEATURES_OFF,
  MEDIA_SCHEME,
  MEDIA_SCHEME_PRIVILEGES,
  MediaStreamRegistry,
  mediaFileSize,
  mediaMimeFromPath,
  mediaResponse,
  rangeBytes,
  streamsEndedBy,
  type MediaStreamTarget,
} from "./mediaStream";

if (process.platform === "linux") cleanSearchLists(process.env);
// Before the app is ready, when Chromium reads the system's fonts.
if (process.platform === "linux" && app.isPackaged && !holdsFont(fontFolders(os.homedir()))) {
  process.env.FONTCONFIG_FILE ??= ownFontConfig(process.resourcesPath);
}

// Both before the app is ready: the scheme audio and video play from, and no
// media keys or system media surface (MPRIS, the Windows media overlay).
protocol.registerSchemesAsPrivileged([MEDIA_SCHEME_PRIVILEGES]);
app.commandLine.appendSwitch("disable-features", MEDIA_FEATURES_OFF.join(","));

/** Opens folders, a file's folder, and links, without the AppImage's environment. */
const opener = systemOpener(shell, {
  env: terminalEnv(process.env),
  canExecute: canExecuteFile,
  spawn: (command, args, options) => spawn(command, [...args], options),
});

/** Dev mode is for an unpackaged run: a packaged build ignores `--dev` and `UPRIV_DEV`. */
const isDev = !app.isPackaged && (process.argv.includes("--dev") || process.env.UPRIV_DEV === "1");
/** Open detached DevTools in dev; pass `--no-devtools` to skip. */
const openDevTools = isDev && !process.argv.includes("--no-devtools");

let mainWindow: BrowserWindow | null = null;
let daemon: DaemonConnection | null = null;
let daemonStarting: Promise<DaemonConnection> | null = null;
let stopEvents: (() => void) | null = null;
let quitting = false;
let quitPrompting = false;
/** The quit became Close now (dialog, overlay, or the OS ending the session). */
let quitNow = false;
/** The renderer's running work, as it last reported it. */
let work: WorkReport = IDLE_WORK;
/** Resolves the wait of a normal quit once the jobs end, or Close now is asked. */
let jobsSettled: (() => void) | null = null;
let keepAwakeId: number | null = null;
/** The audio and video files the window may play now, each by its token. */
const mediaStreams = new MediaStreamRegistry();

type QuitChoice = "flush" | "cancel" | { vaultsOpen: VaultsOpen };
let unresponsive = false;

function focusWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * Quit now asked in a native window, with Cancel, when the window cannot
 * answer: a renderer that hangs or a page that never took the request.
 */
async function nativeQuitConfirmation(): Promise<void> {
  if (quitPrompting || quitting) return;
  quitPrompting = true;
  try {
    const copy = quitCopyForLocale(lastKnownLocale);
    const result = await dialog.showMessageBox({
      type: "warning",
      message: copy.message,
      detail: copy.detail,
      buttons: [copy.cancel, copy.now],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (result.response === 1 && !quitting) await gracefulShutdown(0, true);
  } finally {
    quitPrompting = false;
  }
}

/** The quit dialog's Quit now, while the window decides whether to ask first. */
const quitNowRequests = new QuitNowRequests({
  send: (request) => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || win.webContents.isCrashed()) return false;
    win.webContents.send("upriv-event", "quit_now_requested", request);
    return true;
  },
  withdraw: () => {
    const win = mainWindow;
    if (win && !win.isDestroyed()) win.webContents.send("upriv-event", "quit_now_cancelled", null);
  },
  confirmNatively: () => void nativeQuitConfirmation(),
  quitNow: () => void gracefulShutdown(0, true),
  focus: focusWindow,
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
});

function parseOpenDialogFilters(raw: unknown): Electron.FileFilter[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const filters: Electron.FileFilter[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { name?: unknown; extensions?: unknown };
    if (typeof record.name !== "string" || !Array.isArray(record.extensions)) continue;
    const extensions = record.extensions.filter((ext): ext is string => typeof ext === "string");
    if (extensions.length === 0) continue;
    filters.push({ name: record.name, extensions });
  }
  return filters.length > 0 ? filters : undefined;
}

function finiteTimeoutMs(timeoutMs: unknown): number | undefined {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : undefined;
}

const ALLOWED_IPC_METHODS = new Set<string>(ELECTRON_IPC_METHODS);

/** Window / taskbar icon while running (Explorer/Start still need .exe resources). */
function resolveWindowIcon(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, "icons/icon.ico"),
    path.join(process.resourcesPath, "icons/icon.png"),
    path.join(__dirname, "../build/icons/icon.ico"),
    path.join(__dirname, "../build/icons/icon.png"),
    path.join(__dirname, "../renderer/Upriv-icon.png"),
    path.join(__dirname, "../../desktop/public/Upriv-icon.png"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/** Fullscreen: an image or a video asks for it (`requestFullscreen`), as does the video's own control. */
const ALLOWED_PERMISSIONS = new Set<string>(["clipboard-sanitized-write", "fullscreen"]);

function restrictPermissions(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  ses.setPermissionCheckHandler((_webContents, permission) => {
    return ALLOWED_PERMISSIONS.has(permission);
  });
  ses.setDevicePermissionHandler(() => false);
}

function buildApplicationMenu(): Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [{ role: "quit" }],
    },
  ];
  return Menu.buildFromTemplate(template);
}

function hardenProductionWindow(window: BrowserWindow): void {
  if (isDev) return;

  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    const reload = key === "f5" || ((input.control || input.meta) && key === "r");
    if (reload) event.preventDefault();
  });
}

async function ensureDaemon(): Promise<DaemonConnection> {
  if (daemon?.alive) return daemon;
  if (quitting) throw new Error("Upriv is shutting down");
  // Serialize concurrent callers so only one daemon is ever spawned.
  if (daemonStarting) return daemonStarting;

  daemonStarting = (async () => {
    const connection = await startDaemon();
    daemon = connection;
    setDaemonExitHandler(() => {
      daemon = null;
      mediaStreams.clear();
      // Notify renderer so version cache can clear before we force-quit (B9).
      mainWindow?.webContents.send("upriv-event", "daemon_exited", null);
      dialog.showErrorBox("Upriv", "The vault backend stopped unexpectedly. The app will close.");
      void gracefulShutdown(1);
    });
    stopEvents?.();
    stopEvents = connectDaemonEvents(connection, (name, payload) => {
      mainWindow?.webContents.send("upriv-event", name, payload);
    });
    return connection;
  })();

  try {
    return await daemonStarting;
  } finally {
    daemonStarting = null;
  }
}

async function resolveVaultMountOsPath(
  params: Record<string, unknown>,
  timeoutMs: number | undefined,
): Promise<string> {
  const vaultId = typeof params?.vaultId === "string" ? params.vaultId.trim() : "";
  const logicalPath = typeof params?.path === "string" ? params.path : "/";
  if (!vaultId) {
    throw new Error("invalid_request: vaultId is required");
  }
  const activeDaemon = await ensureDaemon();
  const resolved = await daemonRpc(
    activeDaemon,
    "vault_fs_os_path",
    { id: vaultId, path: logicalPath },
    timeoutMs,
  );
  const record =
    typeof resolved === "object" && resolved !== null
      ? (resolved as { osPath?: unknown; state?: unknown })
      : {};
  const osPath = typeof record.osPath === "string" ? record.osPath : "";
  if (record.state !== "ready" || !osPath) {
    throw new Error("vault_mount_failed: the vault has no unlocked folder now");
  }
  return osPath;
}

async function teardownDaemon(now: boolean): Promise<void> {
  stopEvents?.();
  stopEvents = null;
  // A daemon stopped for running out of time is not an unexpected exit.
  setDaemonExitHandler(null);
  await stopDaemon(daemon, { now });
  daemon = null;
}

/**
 * The system shuts down, restarts, or logs off: Close now. `preventDefault`
 * asks it to wait for the vaults to close, and this app to leave, for as long
 * as it allows.
 */
function quitForSystemShutdown(event: Electron.Event): void {
  event.preventDefault();
  void gracefulShutdown(0, true);
}

/**
 * Quit. A normal quit first waits for the renderer's jobs (the overlay lists
 * them, each with Stop), then closes every vault with its backup, with no
 * deadline. Close now stops everything and quits within
 * `SHUTDOWN_NOW_TIMEOUT_MS`.
 */
async function gracefulShutdown(exitCode = 0, now = false): Promise<void> {
  if (quitting) {
    if (now) await requestQuitNow();
    return;
  }
  quitting = true;
  quitNow = now;
  mediaStreams.clear();
  await showQuitClosing(now);
  if (!now) await jobsToSettle();
  await teardownDaemon(quitNow);
  app.exit(exitCode);
}

function jobsToSettle(): Promise<void> {
  if (work.jobs === 0 || quitNow) return Promise.resolve();
  return new Promise((resolve) => {
    jobsSettled = () => {
      jobsSettled = null;
      resolve();
    };
  });
}

/** Close now during a normal quit: stop the jobs and hurry the closes. */
async function requestQuitNow(): Promise<void> {
  if (!quitting || quitNow) return;
  quitNow = true;
  const win = mainWindow;
  if (win && !win.isDestroyed()) win.webContents.send("upriv-event", "quit_closing", { now: true });
  if (jobsSettled) {
    // Still waiting for jobs: the shutdown that follows runs the Close now way.
    jobsSettled();
    return;
  }
  const connection = daemon;
  await hurryDaemonShutdown(connection);
  setTimeout(() => void killDaemon(connection), SHUTDOWN_NOW_TIMEOUT_MS);
}

function applyWorkReport(next: WorkReport): void {
  work = next;
  const awake = workKeepsAwake(next);
  if (awake && keepAwakeId === null) {
    keepAwakeId = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!awake && keepAwakeId !== null) {
    powerSaveBlocker.stop(keepAwakeId);
    keepAwakeId = null;
  }
  if (next.jobs === 0) jobsSettled?.();
}

/** Let the renderer paint a closing overlay before the shutdown RPC blocks this quit. */
async function showQuitClosing(now: boolean): Promise<void> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send("upriv-event", "quit_closing", { now });
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 200);
  });
}

/** Last UI locale observed from settings so quit dialogs keep the language during in-use delete or Gate. */
let lastKnownLocale = "en";

async function readUiLocale(): Promise<string> {
  if (!daemon?.alive) return lastKnownLocale;
  try {
    const raw = await daemonRpc(daemon, "app_settings_get", {}, QUIT_PROBE_TIMEOUT_MS);
    rememberSettingsLocale(raw);
  } catch {
    // A delete can remove the settings while the quit dialog is opening.
  }
  return lastKnownLocale;
}

/**
 * Whether a vault is open or closing. A daemon that does not answer in time,
 * or answers something else, may still hold one: `null`, so the quit asks
 * rather than closing without a word, and speaks of vaults that may be open.
 * When the data folder is gone or mid-delete (`data_folder_not_found` /
 * `data_folder_deleting`), no vault session is open.
 */
async function probeVaultsOpen(): Promise<VaultsOpen> {
  if (!daemon?.alive) return false;
  try {
    const raw = await daemonRpc(daemon, "vault_list", {}, QUIT_PROBE_TIMEOUT_MS);
    if (typeof raw !== "object" || raw === null) return null;
    const vaults = (raw as { vaults?: unknown }).vaults;
    if (!Array.isArray(vaults)) return null;
    return vaults.some((item) => {
      if (typeof item !== "object" || item === null) return false;
      const session = (item as { session?: unknown }).session;
      return session === "open" || session === "closing";
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "data_folder_not_found" || code === "data_folder_deleting") {
      return false;
    }
    return null;
  }
}

/** Ask before quitting while a vault is open or the renderer reports work running. */
async function confirmQuitIfBusy(): Promise<QuitChoice> {
  // Both asks at once, each within `QUIT_PROBE_TIMEOUT_MS`, so a busy daemon
  // cannot keep the dialog from showing.
  const [vaultsOpen, locale] = await Promise.all([probeVaultsOpen(), readUiLocale()]);
  if (vaultsOpen === false && work.jobs === 0) return "flush";
  const copy = quitCopyForLocale(locale);
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    buttons: [copy.wait, copy.now, copy.cancel],
    detail: copy.detail,
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    message: copy.message,
  };
  const result = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (result.response === 0) return "flush";
  if (result.response === 1) return { vaultsOpen };
  return "cancel";
}

/**
 * Act on the quit dialog's answer. Quit now goes to the window, which asks
 * first while its setting is on; a window that hangs is asked natively.
 */
async function quitFromChoice(choice: QuitChoice): Promise<void> {
  if (choice === "cancel") return;
  if (choice === "flush") return gracefulShutdown(0, false);
  if (unresponsive && mainWindow && !mainWindow.isDestroyed()) return nativeQuitConfirmation();
  quitNowRequests.start(choice.vaultsOpen);
}

/**
 * A close of the window or of the app. While the window's Quit now window
 * waits, it only brings the window up; while a dialog is up, nothing.
 */
function askToQuit(onCancel?: () => Promise<void>): void {
  if (quitNowRequests.waiting) {
    focusWindow();
    return;
  }
  if (quitPrompting) return;
  quitPrompting = true;
  void (async () => {
    let choice: QuitChoice = "cancel";
    try {
      choice = await confirmQuitIfBusy();
    } finally {
      quitPrompting = false;
    }
    if (choice === "cancel") await onCancel?.();
    else await quitFromChoice(choice);
  })();
}

async function createWindow(): Promise<void> {
  await ensureDaemon();

  const iconPath = resolveWindowIcon();
  const iconImage = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
  const icon = iconImage && !iconImage.isEmpty() ? iconImage : iconPath;

  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 640,
    minHeight: 480,
    title: "Upriv",
    // Default-theme `background` in `@upriv/shared` palettes, as the `index.html` splash; the
    // page's theme takes its place below.
    backgroundColor: "#081425",
    show: false,
    ...(icon ? { icon } : {}),
    autoHideMenuBar: !isDev,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev,
      // No text of the window goes to a spellchecker, Chromium's or the system's.
      spellcheck: false,
    },
  });

  // Windows taskbar / jump-list: pin relaunch to our icon, not Electron defaults.
  if (process.platform === "win32" && iconPath) {
    mainWindow.setAppDetails({
      appId: "com.upriv.desktop",
      appIconPath: iconPath,
      appIconIndex: 0,
      relaunchDisplayName: "Upriv",
    });
    if (iconImage && !iconImage.isEmpty()) {
      mainWindow.setIcon(iconImage);
    }
  }

  const win = mainWindow;
  win.once("ready-to-show", () => win.show());
  // The strip a resize shows before the page paints it has the theme's color.
  win.webContents.on("did-change-theme-color", (_event, color) => {
    if (color) win.setBackgroundColor(color);
  });

  hardenProductionWindow(mainWindow);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const rendererEntryPath = path.join(__dirname, "../renderer/index.html");
  let appPage = appPageKey(isDev ? "http://localhost:1420" : pathToFileURL(rendererEntryPath).href);
  const blockUnexpectedNavigation = (event: Electron.Event, url: string): void => {
    if (!isSameAppPage(url, appPage)) event.preventDefault();
  };
  mainWindow.webContents.on("will-navigate", blockUnexpectedNavigation);
  mainWindow.webContents.on("will-redirect", blockUnexpectedNavigation);
  mainWindow.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  // A page that loaded again has no player left: its streams go. Only a navigation that took
  // place counts: one blocked above (a file dropped on the window) leaves every player as it is.
  mainWindow.webContents.on("did-navigate", () => {
    mediaStreams.clear();
    // The page that took a Quit now request is gone with its window: ask natively.
    quitNowRequests.lost();
  });

  try {
    if (isDev) {
      await mainWindow.loadURL("http://localhost:1420");
      if (openDevTools) {
        mainWindow.webContents.openDevTools({ mode: "detach" });
      }
    } else {
      await mainWindow.loadFile(rendererEntryPath);
    }
    const loadedPage = appPageKey(mainWindow.webContents.getURL());
    if (loadedPage) appPage = loadedPage;
  } finally {
    // `ready-to-show` never fires when the load fails; never leave the window hidden.
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }

  unresponsive = false;
  mainWindow.on("responsive", () => {
    unresponsive = false;
  });
  mainWindow.on("unresponsive", () => {
    unresponsive = true;
    if (!quitting) quitNowRequests.lost();
  });
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    askToQuit();
  });

  // Windows asks first, and waits while the answer is no; a shutdown that
  // someone forces only says it ends.
  mainWindow.on("query-session-end", quitForSystemShutdown);
  mainWindow.on("session-end", quitForSystemShutdown);

  // A renderer that is gone reports nothing more: its work would hold a quit
  // and keep the computer awake for good. `app_shutdown` stops what core still runs.
  // The page then loads again, unless it already did so within the guard.
  let lastRendererReloadAt: number | null = null;
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    applyWorkReport(IDLE_WORK);
    mediaStreams.clear();
    if (quitNowRequests.waiting) {
      quitNowRequests.gone();
      return;
    }
    const now = Date.now();
    const reload = shouldReloadRenderer({
      reason: details.reason,
      quitting,
      now,
      lastReloadAt: lastRendererReloadAt,
    });
    if (!reload || win.isDestroyed()) return;
    lastRendererReloadAt = now;
    win.webContents.reload();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    applyWorkReport(IDLE_WORK);
    mediaStreams.clear();
    quitNowRequests.gone();
  });
}

ipcMain.on("upriv-work", (_event, report: unknown) => {
  applyWorkReport(parseWorkReport(report));
});

ipcMain.on("upriv-quit-now-taken", (event, id: unknown) => {
  if (event.sender !== mainWindow?.webContents) return;
  quitNowRequests.took(id);
});

ipcMain.on("upriv-open-link", (event, url: unknown) => {
  if (
    quitting ||
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== mainWindow.webContents.mainFrame ||
    typeof url !== "string"
  )
    return;
  const allowed = externalNavigationUrl(url);
  if (allowed) void opener.openExternal(allowed).catch(() => undefined);
});

ipcMain.on("upriv-quit-now", (event, id: unknown, confirmed: unknown) => {
  if (event.sender !== mainWindow?.webContents) return;
  if (quitting) {
    if (id === undefined && confirmed === true) void requestQuitNow();
    return;
  }
  quitNowRequests.answer(id, confirmed === true);
});

ipcMain.handle("upriv-stat-dropped", async (_event, paths: unknown) => {
  return statDroppedImportPaths(paths);
});

ipcMain.handle("upriv-classify-dropped", async (_event, osPath: unknown) => {
  return classifyDroppedPath(osPath);
});

ipcMain.handle("upriv-retrieve-portal-drop", async (_event, key: unknown) => {
  return retrievePortalTransferPaths(key);
});

// A failed call is an answer, not a crash of this handler: a refused password
// or a stopped job must not print as "Error occurred in handler". The preload
// turns `{ ok: false }` back into the `code: message` error the renderer reads.
ipcMain.handle(
  "upriv-invoke",
  (_event, method: string, params: Record<string, unknown>, timeoutMs?: number) =>
    settleInvoke(() => handleInvoke(method, params, timeoutMs)),
);

async function handleInvoke(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number | undefined,
): Promise<unknown> {
  if (typeof method !== "string" || !ALLOWED_IPC_METHODS.has(method)) {
    throw new Error(`unknown_method: unknown IPC method: ${String(method)}`);
  }

  if (method === "app_exit") {
    await gracefulShutdown(0);
    return null;
  }

  if (method === "pick_directory") {
    const defaultPath =
      typeof params?.defaultPath === "string" && params.defaultPath.trim()
        ? params.defaultPath.trim()
        : undefined;
    const title =
      typeof params?.title === "string" && params.title.trim() ? params.title.trim() : undefined;
    const options: Electron.OpenDialogOptions = {
      properties:
        params?.originals === true
          ? ["openDirectory", "showHiddenFiles", "noResolveAliases", "dontAddToRecent"]
          : ["openDirectory", "createDirectory", "dontAddToRecent"],
      ...(title ? { title } : {}),
      ...(defaultPath ? { defaultPath } : {}),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  }

  if (method === "pick_file") {
    const title =
      typeof params?.title === "string" && params.title.trim() ? params.title.trim() : undefined;
    const filters = parseOpenDialogFilters(params?.filters);
    const options: Electron.OpenDialogOptions = {
      properties: [
        "openFile",
        "dontAddToRecent",
        ...(params?.multiple === true ? (["multiSelections"] as const) : []),
        ...(params?.originals === true ? (["showHiddenFiles", "noResolveAliases"] as const) : []),
      ],
      ...(title ? { title } : {}),
      ...(filters ? { filters } : {}),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return params?.multiple === true ? result.filePaths : result.filePaths[0];
  }

  if (method === "reveal_in_file_manager") {
    const osPath = await resolveVaultMountOsPath(params, finiteTimeoutMs(timeoutMs));
    await revealOsPathInFileManager(osPath, fs, opener);
    return null;
  }

  if (method === "reveal_os_path") {
    const target = typeof params?.path === "string" ? params.path : "";
    if (!isAbsoluteOsPath(target)) {
      throw new Error("open_path_failed: path must be absolute");
    }
    await revealOsPathInFileManager(target, fs, opener);
    return null;
  }

  if (method === "open_in_terminal") {
    const osPath = await resolveVaultMountOsPath(params, finiteTimeoutMs(timeoutMs));
    await openOsPathInTerminal(osPath, fs, createDefaultTerminalHost());
    return null;
  }

  if (method === "open_third_party_notices") {
    const notices = thirdPartyNoticesPath(app.isPackaged, process.resourcesPath, app.getAppPath());
    if (!fs.existsSync(notices)) {
      throw new Error("open_path_failed: the third-party notices are missing");
    }
    const error = await opener.openPath(notices);
    if (error) throw new Error(`open_path_failed: ${error}`);
    return null;
  }

  if (method === "winfsp_status") {
    return {
      applicable: process.platform === "win32",
      installed: await winFspRuntimePresent(),
    };
  }

  if (method === "winfsp_install") {
    if (process.platform !== "win32" || (await winFspRuntimePresent())) {
      return { ok: true };
    }
    const script = winfspScriptCandidates(process.resourcesPath, app.getAppPath()).find((file) =>
      fs.existsSync(file),
    );
    if (!script) return { ok: false };
    const code = await runBundledWinFspInstaller(script);
    return { ok: winfspInstallSucceeded(code) && (await winFspRuntimePresent()) };
  }

  if (method === "fuse_status") {
    return {
      applicable: process.platform === "linux",
      installed: fuseRuntimePresent(),
    };
  }

  if (method === "fuse_install") {
    if (process.platform !== "linux" || fuseRuntimePresent()) {
      return { ok: true };
    }
    let osRelease = "";
    try {
      osRelease = fs.readFileSync("/etc/os-release", "utf8");
    } catch {
      return { ok: false };
    }
    const plan = fuseInstallPlan({ osRelease, canExecute: canExecuteFile });
    if (!plan) return { ok: false };
    const code = await runFuseInstall(plan);
    return { ok: code === 0 && fuseRuntimePresent() };
  }

  if (method === "media_stream_open") {
    return openMediaStream(params, finiteTimeoutMs(timeoutMs));
  }

  if (method === "media_stream_close") {
    if (typeof params?.token === "string") mediaStreams.close(params.token);
    return null;
  }

  const ended = streamsEndedBy(method, params);
  if (ended === "all") mediaStreams.clear();
  else if (ended) mediaStreams.closeVault(ended.vaultId);

  const activeDaemon = await ensureDaemon();
  const result = await daemonRpc(activeDaemon, method, params, finiteTimeoutMs(timeoutMs));
  if (method === "app_settings_get") rememberSettingsLocale(result);
  if (method === "app_settings_save") rememberSettingsLocale(params);
  return result;
}

function rememberSettingsLocale(result: unknown): void {
  if (typeof result !== "object" || result === null) return;
  const envelope = result as { onDisk?: unknown; settings?: { ui?: { locale?: unknown } } };
  const locale = envelope.settings?.ui?.locale;
  if (typeof locale === "string" && locale.trim() && envelope.onDisk !== false) {
    lastKnownLocale = locale.trim();
  }
}

/**
 * A token for one audio or video file of an open vault. Its size comes from
 * core, so a stream never reads past the file the vault holds.
 */
async function openMediaStream(
  params: Record<string, unknown>,
  timeoutMs: number | undefined,
): Promise<{ token: string; url: string }> {
  const vaultId = typeof params?.id === "string" ? params.id.trim() : "";
  const filePath = typeof params?.path === "string" ? params.path : "";
  const mime = mediaMimeFromPath(filePath);
  if (!vaultId || !mime) {
    throw new Error("invalid_request: a stream plays one audio or video file of a vault");
  }
  const activeDaemon = await ensureDaemon();
  const fit = await daemonRpc(
    activeDaemon,
    "vault_fs_preview_fits",
    { id: vaultId, path: filePath, kind: "media" },
    timeoutMs,
  );
  const size = mediaFileSize(fit);
  if (size === null) throw new Error("vault_path_not_found: the vault holds no such file");
  return mediaStreams.open({ vaultId, path: filePath, size, mime });
}

/** One part of a stream's file, read into RAM by the daemon running now. */
async function readMediaRange(
  stream: MediaStreamTarget,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const connection = daemon;
  if (!connection?.alive) throw new Error("media read failed");
  const reply = await daemonRpc(connection, "vault_fs_read_range", {
    id: stream.vaultId,
    path: stream.path,
    offset,
    len: length,
  });
  return rangeBytes(reply);
}

function winFspRuntimePresent(): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(true);
  return winfspRuntimeInstalled(process.env, process.arch);
}

function fuseRuntimePresent(): boolean {
  if (process.platform !== "linux") return true;
  return fuseRuntimeReady({
    fusermount3: resolveSystemBinary("fusermount3", canExecuteFile) !== null,
    fuseDeviceWritable: canAccessFile("/dev/fuse", fs.constants.R_OK | fs.constants.W_OK),
  });
}

function canExecuteFile(file: string): boolean {
  return canAccessFile(file, fs.constants.X_OK);
}

function canAccessFile(file: string, mode: number): boolean {
  try {
    fs.accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
}

const gotSingleInstanceLock = withSocketTmpdir(process.env, () => app.requestSingleInstanceLock());
// Single-instance is the concurrency guard for data folder mutations (setup / alias write).
// A second process only focuses the existing window — it does not run another daemon setup.
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      void createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

function sendPower(payload: "suspend" | "resume"): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("upriv-event", "power", payload);
  }
}

/**
 * The signals that end the process. Called once the app is ready: Electron
 * puts its own handlers in after this file has run, theirs take the place of
 * any set before, and they quit the normal way, which asks first.
 */
function handleSignals(): void {
  // The system or a service manager ends the process: Close now. A Linux
  // log-off sends both, one right after the other.
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => void gracefulShutdown(0, true));
  }
  if (isDev) {
    // Ctrl+C in the dev terminal quits the normal way.
    process.on("SIGINT", () => {
      if (!quitting) void gracefulShutdown(0);
    });
  }
}

app.whenReady().then(() => {
  handleSignals();
  // Before the session's own startup task: with no language, Chromium
  // downloads no Hunspell dictionary from its servers (Linux and Windows).
  // `spellcheck: false` on the window does not stop that download.
  session.defaultSession.setSpellCheckerLanguages([]);
  if (!gotSingleInstanceLock) return;
  // Before any vault opens: the window's processes, and those they start, keep
  // their memory out of a crash dump.
  if (process.platform === "linux") keepMemoryOutOfCrashDumps(process.pid);
  powerMonitor.on("suspend", () => sendPower("suspend"));
  powerMonitor.on("resume", () => {
    sendPower("resume");
    if (daemon?.alive && !quitting) {
      void daemonRpc(daemon, "clipboard_check_expired", {}, QUIT_PROBE_TIMEOUT_MS).catch(
        () => undefined,
      );
    }
  });
  // Linux and macOS. Electron's types leave out the event it passes.
  powerMonitor.on("shutdown", quitForSystemShutdown as () => void);
  if (process.platform === "win32") {
    app.setAppUserModelId("com.upriv.desktop");
  }
  restrictPermissions();
  protocol.handle(MEDIA_SCHEME, (request) => mediaResponse(request, mediaStreams, readMediaRange));
  // A file the window plays is never saved: no download of its stream starts.
  session.defaultSession.on("will-download", (event, item) => {
    if (item.getURLChain().some(isMediaStreamUrl)) event.preventDefault();
  });
  Menu.setApplicationMenu(isDev ? null : buildApplicationMenu());
  void createWindow().catch((error) => {
    console.error("failed to start Upriv", error);
    void gracefulShutdown(1);
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  askToQuit(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) await createWindow();
  });
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow();
  }
});
