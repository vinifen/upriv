import { contextBridge, ipcRenderer, webUtils } from "electron";
// Type only: a sandboxed preload cannot load local modules at runtime.
import type { InvokeReply } from "./daemonProtocol";

export interface UprivDesktopApi {
  /**
   * @param timeoutMs Daemon RPC timeout in main. `undefined` → `DEFAULT_RPC_TIMEOUT_MS`.
   * `0` → no timeout (a job, a close, or a dialog). Renderer should pass `METHOD_TIMEOUT_MS[method]`.
   * A failed call answers `{ ok: false }` with the wire `code: message` text and
   * the details core sent; the renderer turns it into its error.
   */
  invoke(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<InvokeReply>;
  onEvent(callback: (name: string, payload: unknown) => void): () => void;
  retainOriginals(paths: string[]): void;
  /**
   * Absolute path of an OS-dropped `File`.
   * Renderer passes a DOM `File`; typed as `object` because Electron main `tsconfig` has no DOM lib.
   * Backed by `webUtils.getPathForFile`.
   */
  getPathForFile(file: object): string | undefined;
  /** `lstat` of one dropped path: file, directory, or anything else (including missing). */
  classifyDroppedPath(osPath: string): Promise<"file" | "directory" | "other">;
  /** `droppedImport.ts` `DroppedImportStatResult`. */
  statDroppedPaths(paths: string[]): Promise<{
    files: { relativePath: string; osPath: string; size: number }[];
    folders: string[];
    unreadable: { osPath: string; reason: string }[];
    blocked: { path: string; reason: string }[];
    blockedCount: number;
    truncated: boolean;
  }>;
  /** Resolve an XDG FileTransfer portal key from a GTK4/Nautilus drop. */
  retrievePortalDrop(key: string): Promise<string[]>;
  /**
   * The running jobs and closing vaults, sent whenever they change. Main asks
   * before quitting, waits for the jobs, and keeps the computer awake.
   */
  reportWork(report: { jobs: number; closing: number }): void;
  /**
   * The answer to the quit dialog's Quit now request `id`: `confirmed` quits
   * now, `false` cancels it. With no id, the quit window's Quit now during a
   * normal quit.
   */
  quitNow(id?: number, confirmed?: boolean): void;
  /** The window took Quit now request `id` and waits for the person. */
  quitNowTaken(id: number): void;
  onVaultLink(
    callback: (id: string, url: string, label: string, open: () => void) => void,
  ): () => void;
}

// Only the isolated preload can mint an opener. Its URL is fixed at the
// trusted activation and cannot be changed by the renderer during a prompt.
const listeners = new Set<Parameters<UprivDesktopApi["onVaultLink"]>[0]>();
function activateLink(event: MouseEvent) {
  if (!event.isTrusted || event.button !== (event.type === "auxclick" ? 1 : 0)) return;
  const link = event
    .composedPath()
    .find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  if (!link || link.target !== "_blank") return;
  event.preventDefault();
  const url = link.href;
  const vault = link.closest<HTMLElement>("[data-vault-links]")?.dataset.vaultLinks;
  let used = false;
  const open = () => {
    if (used) return;
    used = true;
    ipcRenderer.send("upriv-open-link", url);
  };
  if (vault) {
    for (const listener of listeners) listener(vault, url, link.textContent ?? "", open);
  } else open();
}
window.addEventListener("click", activateLink, true);
window.addEventListener("auxclick", activateLink, true);

// Only the native picker and a trusted OS drop in the overwrite window
// can authorize an original. Text and URI lists alone cannot grant access.
const originals = new Set<string>();
let portal = "";
let selection = 0;
function approve(path: string) {
  if (path) originals.add(/^(?:[A-Za-z]:|\\\\)/.test(path) ? path.replaceAll("\\", "/") : path);
}
window.addEventListener(
  "drop",
  (event) => {
    if (
      !event.isTrusted ||
      !event.dataTransfer ||
      !event
        .composedPath()
        .some((node) => node instanceof HTMLElement && node.hasAttribute("data-overwrite-drop"))
    )
      return;
    const transfer = event.dataTransfer;
    for (const file of Array.from(transfer.files)) approve(webUtils.getPathForFile(file));
    portal = (
      transfer.getData("application/vnd.portal.filetransfer") ||
      transfer.getData("application/vnd.portal.files")
    ).trim();
  },
  true,
);

const api: UprivDesktopApi = {
  retainOriginals(paths: string[]) {
    const keep = new Set(paths);
    for (const path of originals) if (!keep.has(path)) originals.delete(path);
    selection++;
    portal = "";
  },
  onVaultLink(callback) {
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
    };
  },
  async invoke(method, params, timeoutMs) {
    if (method === "external_overwrite") {
      const paths = params?.paths;
      if (
        !Array.isArray(paths) ||
        !paths.every((path) => typeof path === "string" && originals.has(path))
      ) {
        return { ok: false, error: "overwrite_unselected: not a chosen original" };
      }
    }
    const current = selection;
    const result = (await ipcRenderer.invoke(
      "upriv-invoke",
      method,
      params ?? {},
      timeoutMs,
    )) as InvokeReply;
    if (
      current === selection &&
      (method === "pick_file" || method === "pick_directory") &&
      params?.originals === true &&
      result.ok
    ) {
      for (const path of Array.isArray(result.value) ? result.value : [result.value]) {
        if (typeof path === "string") approve(path);
      }
    }
    return result;
  },
  onEvent(callback) {
    const listener = (_event: Electron.IpcRendererEvent, name: string, payload: unknown) => {
      callback(name, payload);
    };
    ipcRenderer.on("upriv-event", listener);
    return () => ipcRenderer.removeListener("upriv-event", listener);
  },
  getPathForFile(file) {
    try {
      return (
        webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]) || undefined
      );
    } catch {
      return undefined;
    }
  },
  classifyDroppedPath(osPath) {
    return ipcRenderer.invoke("upriv-classify-dropped", osPath);
  },
  statDroppedPaths(paths) {
    return ipcRenderer.invoke("upriv-stat-dropped", paths);
  },
  async retrievePortalDrop(key) {
    const current = selection;
    const paths: string[] = await ipcRenderer.invoke("upriv-retrieve-portal-drop", key);
    if (current === selection && key && portal === key) {
      paths.forEach(approve);
      portal = "";
    }
    return paths;
  },
  reportWork(report) {
    ipcRenderer.send("upriv-work", report);
  },
  quitNow(id?: number, confirmed = true) {
    ipcRenderer.send("upriv-quit-now", id, confirmed);
  },
  quitNowTaken(id) {
    ipcRenderer.send("upriv-quit-now-taken", id);
  },
};

contextBridge.exposeInMainWorld("upriv", api);
