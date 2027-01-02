import type { ComponentType, Ref } from "react";
import type { ViewProps } from "react-native";
import {
  requireNativeModule,
  requireNativeViewManager,
  type EventSubscription,
} from "expo-modules-core";

/** One document of a picked folder, as its provider lists it. */
export interface SafDocument {
  name: string;
  /** Its `content://` address, through the picked tree. */
  uri: string;
  dir: boolean;
  /** Bytes; `-1` when the provider does not tell. */
  size: number;
}

/** One document picked on the system's file screen. */
export interface PickedFile {
  /** Its `content://` address, or the `file://` address of its copy in the app's cache. */
  uri: string;
  name: string;
  /** Bytes; `-1` when the provider does not tell. */
  size: number;
}

/**
 * Native surface exposed by the Android Expo module (Kotlin).
 *
 * `appVersion` / `invoke` are the UniFFI-backed Rust bridge (same envelope as
 * the desktop daemon). The `saf*` methods are Kotlin-side helpers for the
 * Android Storage Access Framework. The data folder in use goes through
 * `mountSafRoot` (`SafFs.kt`): Rust sees `/upriv-saf-root` and the grant
 * holds the files. Every other picked folder is a tree (`mountTree`).
 */
export type UprivCoreNativeModule = {
  appVersion(): string;
  /** What decides the room a text takes on this phone now, as one string to compare. */
  textMetrics(): string;
  /** Tells each change of `textMetrics`. */
  addListener(
    event: "onTextMetricsChange",
    listener: (change: { metrics: string }) => void,
  ): EventSubscription;
  /**
   * Logical processors on this phone.
   * Hermes does not expose `navigator.hardwareConcurrency`.
   */
  processorCount(): number;
  /** UniFFI CORE RPC — runs off the JS thread (Expo `AsyncFunction`). */
  invoke(method: string, paramsJson: string): Promise<string>;
  /**
   * Same envelope as `invoke`, for read-only probes (`vault_close_phase`) that
   * must not queue behind a long `invoke`.
   */
  invokeProbe(method: string, paramsJson: string): Promise<string>;

  /** Whether this phone holds a read/write grant on the tree of a `content://` address. */
  safHasGrant(treeUri: string): Promise<boolean>;
  /** `takePersistableUriPermission(READ|WRITE)`. Idempotent — safe to call after picker. */
  safPersistPermission(treeUri: string): void;
  /**
   * Best-effort `releasePersistableUriPermission`. Missing perm is not an error.
   * The data folder in use, Default's Documents grant, and a mounted tree keep theirs.
   */
  safReleasePermission(treeUri: string): void;
  /**
   * The held grant Default's data folder lives in: Documents, or
   * Documents/Upriv. Empty until the person confirms Documents once.
   */
  safDocumentsGrant(): string;
  /**
   * Document URI for the shared Documents directory, used as the folder screen's
   * start: the top of the phone's storage while it has no Documents.
   */
  safDocumentsInitialUri(): string;
  /** Whether the phone has the shared Documents directory. */
  safHasDocuments(): boolean;
  /**
   * Mount Rust `/upriv-saf-root` on this persisted tree: the data folder the
   * list selects (a row, or Default's Documents grant). Binds only: no I/O.
   */
  mountSafRoot(treeUri: string): void;
  /**
   * Whether the tree mounted there answers and can hold vaults. Rejects with
   * `saf_unauthorized`, `saf_unreachable` (its volume is gone while the grant
   * is held), or `saf_not_ready`. A drive that hangs leaves it pending.
   */
  checkSafRoot(treeUri: string): Promise<void>;
  /** Drop that mount. */
  unmountSafRoot(): void;
  /**
   * Let Rust reach a tree the person picked (a row of a folder list, an
   * export's folder) at its own root, and return that root. Binds only: no
   * I/O, so a drive that is away fails on its first use.
   */
  mountTree(treeUri: string): string;
  /**
   * Let Rust read one file the person picked, and return its root, which is
   * the file itself. Binds only.
   */
  mountDocument(uri: string): string;
  /**
   * Drop a tree's or a file's mount. A tree's grant stays until it is
   * released. `false` while a removal of a stopped export's file still writes
   * there: the mount stays.
   */
  unmountTree(treeUri: string): boolean;
  /** The trees Rust reaches now. */
  mountedTrees(): string[];
  /**
   * Before writing into a picked folder: throws `saf_unauthorized` when its
   * grant is gone, `saf_unreachable` when its volume does not answer.
   */
  checkTree(treeUri: string): void;
  /**
   * The documents in the folder `folderUri` of a picked tree (empty: its top
   * folder), one question for the whole folder. Rejects when it cannot be
   * listed.
   */
  safListFolder(treeUri: string, folderUri: string): Promise<SafDocument[]>;
  /**
   * Open an existing OS path in the system Files app (Android).
   * Encrypted vaults have no OS folder — only a live mount / `plain_text` path.
   */
  revealInFileManager(osPath: string): void;
  /**
   * Original local documents held through the overwrite job. One Upriv cannot
   * reach has no `path`, only its name in `label`.
   */
  pickOriginals(folder: boolean): Promise<{ key: string; path: string; label: string }[]>;
  releaseOriginal(key: string): void;
  /**
   * Asks for a file, or for several, on the system's file screen, which opens
   * on the `content://` folder `openingAt` (empty: where the system chooses).
   * With `copy` each answer is a copy in the app's cache. Empty when the
   * person goes back.
   */
  pickFiles(openingAt: string, multiple: boolean, copy: boolean): Promise<PickedFile[]>;
  /**
   * Saves `base64` where the person says, on the system's save screen, which
   * offers `name` in the `content://` folder `openingAt`. False when the
   * person goes back.
   */
  saveFile(openingAt: string, name: string, mimeType: string, base64: string): Promise<boolean>;
  /** The third-party notices the APK carries, from its assets. */
  thirdPartyNotices(): Promise<string>;
  /** Hides or shows the status and navigation bars, while an image fills the screen. */
  setSystemBarsHidden(hidden: boolean): Promise<void>;
  /** Keeps the focus of a keyboard out of all that the view with this tag holds, or lets it in. */
  setFocusBlocked(tag: number, blocked: boolean): Promise<void>;
  /** Asks the keyboard to learn nothing from the text field with this view tag. */
  keepOutOfKeyboardLearning(tag: number): Promise<void>;
  /** Shows or hides what the password field with this view tag holds; it stays a password field. */
  setPasswordShown(tag: number, shown: boolean): Promise<void>;
  /** Gives the empty text field with this view tag its line height, in dp, for what is typed into it. */
  setEmptyFieldLineHeight(tag: number, height: number): Promise<void>;
  /**
   * Stream one `content://` file into an open vault as `name` in the folder
   * `parentPath`, as the job `job` (`job_stop` stops it).
   * Returns the UniFFI JSON envelope (`{ ok, result | error }`), whose
   * result names the path the file took (`{ path }`).
   */
  importContentUri(
    vaultId: string,
    parentPath: string,
    name: string,
    contentUri: string,
    job: string,
  ): Promise<string>;
};

let cached: UprivCoreNativeModule | null | undefined;

/** Returns the native module when running in a dev-client / release build with `libupriv_ffi.so`. */
export function getUprivCoreNative(): UprivCoreNativeModule | null {
  if (cached !== undefined) return cached;
  try {
    cached = requireNativeModule<UprivCoreNativeModule>("UprivCore");
  } catch {
    cached = null;
  }
  return cached;
}

export function isNativeBridgeAvailable(): boolean {
  return getUprivCoreNative() !== null;
}

/** Logical processors, or 1 without the native module (Expo Go). */
export function nativeProcessorCount(): number {
  const count = getUprivCoreNative()?.processorCount();
  if (typeof count === "number" && Number.isFinite(count) && count >= 1) {
    return Math.floor(count);
  }
  return 1;
}

/** What `UprivPdfView` reports, each as `nativeEvent`. */
export interface UprivPdfViewEvents {
  onLink: { url: string };
  onDocument: { pages: number };
  onPage: { page: number };
  /** `zoom` is `fit` or a scale as text; `scale` is what it shows (1 is 100%). */
  onZoom: { zoom: string; scale: number };
  onPassword: { wrong: boolean };
  /**
   * `read` (with core's `code`), `invalid`, `unsupported` (a WebView too old for
   * the page), `missing` (the phone's WebView is off or not there), or `crashed`.
   */
  onFailed: { kind: string; code: string };
}

/** Commands of a mounted `UprivPdfView`. */
export interface UprivPdfViewHandle {
  goToPage(page: number): Promise<void>;
  /** `fit`, or a scale as text. */
  setZoom(zoom: string): Promise<void>;
  /** The PDF's own password, for pdf.js only. */
  submitPassword(password: string): Promise<void>;
}

export type UprivPdfViewProps = ViewProps & {
  ref?: Ref<UprivPdfViewHandle>;
  vaultId: string;
  /** The vault file the page reads, by range, through Kotlin. */
  path: string;
  /** JSON the page opens with: `size`, `page`, `zoom`, `pageLabel` (with `{page}`). */
  options: string;
} & {
  [Name in keyof UprivPdfViewEvents]: (event: { nativeEvent: UprivPdfViewEvents[Name] }) => void;
};

let pdfView: ComponentType<UprivPdfViewProps> | null | undefined;

/**
 * The native PDF view (`UprivPdfView.kt`): an Android WebView running the
 * shared pdf.js viewer. `null` without the native module (Expo Go).
 */
export function getUprivPdfView(): ComponentType<UprivPdfViewProps> | null {
  if (pdfView !== undefined) return pdfView;
  pdfView = isNativeBridgeAvailable()
    ? requireNativeViewManager<UprivPdfViewProps>("UprivCore")
    : null;
  return pdfView;
}

/** What `UprivMediaView` reports, each as `nativeEvent`. */
export interface UprivMediaViewEvents {
  /** The file opened, and plays when asked. */
  onReady: Record<string, never>;
  onPlayingChange: { playing: boolean };
  /** Where it is, in seconds: each second while it plays, and on a pause, a seek, and the end (0). */
  onPosition: { seconds: number };
  /** A video whose picture this phone cannot show: its sound plays. */
  onNoPicture: Record<string, never>;
  /** `unsupported`: a format the player cannot take. `read_failed`: core could not read it. */
  onFailed: { kind: "unsupported" | "read_failed" };
}

/** Commands of a mounted `UprivMediaView`. */
export interface UprivMediaViewHandle {
  enterFullscreen(): Promise<void>;
  exitFullscreen(): Promise<void>;
}

export type UprivMediaViewProps = ViewProps & {
  ref?: Ref<UprivMediaViewHandle>;
  vaultId: string;
  /** The vault file the player reads, by range, through Kotlin. */
  path: string;
  size: number;
  kind: "video" | "audio";
  /** The second it starts at. */
  start: number;
  /** False while its file manager is hidden: it pauses. */
  active: boolean;
} & {
  [Name in keyof UprivMediaViewEvents]: (event: {
    nativeEvent: UprivMediaViewEvents[Name];
  }) => void;
};

let mediaView: ComponentType<UprivMediaViewProps> | null | undefined;

/**
 * The native audio and video player (`UprivMediaView.kt`, Media3). `null`
 * without the native module (Expo Go).
 */
export function getUprivMediaView(): ComponentType<UprivMediaViewProps> | null {
  if (mediaView !== undefined) return mediaView;
  mediaView = isNativeBridgeAvailable()
    ? requireNativeViewManager<UprivMediaViewProps>("UprivMedia")
    : null;
  return mediaView;
}
