import {
  DATA_FOLDER_ERROR_CODES,
  DATA_FOLDER_LIST,
  JOB_ERROR_CODES,
  RpcError,
  isSafContentUri,
  orderHere,
  type Choice,
  type DataFolderApplyRequest,
  type DataFolderChoice,
  type DataFolderGivenUp,
  type DataFolderListView,
  type FolderRow,
} from "@upriv/shared";
import { rpcDataFolderGiveUp, rpcDataFolderList, rpcDeviceInfo } from "@/lib/rpc";
import { isAndroidDocumentsDefaultGrant } from "./documentsGrant";
import { pickPhoneFolder } from "./pickPhoneFolder";
import {
  checkSafRoot,
  mountSafRoot,
  mountTree,
  safDocumentsGrant,
  safDocumentsInitialUri,
  safPersist,
  unmountSafRoot,
} from "./safDataFolder";

/**
 * The phone's data folder is the one Rust reaches at `/upriv-saf-root`: the
 * choice of this phone's list that Upriv opened, or the first one until then.
 * A row's picked tree is mounted there, and Default is Documents/Upriv in the
 * held Documents grant.
 */

/** What `/upriv-saf-root` serves now: a row's tree, Default's grant, or nothing. */
export type DataFolderMount = { kind: "row"; tree: string } | { kind: "default"; tree: string };

let mounted: DataFolderMount | null = null;
let hereId: Promise<string | null> | null = null;

/** This phone's device ID; `null` while it has none (its list cannot change). */
export function phoneDeviceId(): Promise<string | null> {
  if (!hereId) {
    hereId = rpcDeviceInfo().then(
      (device) => device.id,
      (error: unknown) => {
        hereId = null;
        throw error;
      },
    );
  }
  return hereId;
}

/** The tree the data folder root serves now. */
export function mountedDataFolder(): DataFolderMount | null {
  return mounted;
}

/** A choice of this phone's list, by what the root serves for it. */
type DataFolderTarget = { kind: "row"; tree: string } | { kind: "default" };

/** This phone's rows and order. */
interface PhoneList {
  rows: readonly FolderRow[];
  order: readonly Choice<DataFolderChoice>[];
}

function phoneList(view: DataFolderListView, deviceId: string | null): PhoneList {
  return {
    rows: (deviceId ? view.groups[deviceId]?.rows : undefined) ?? [],
    order: orderHere(view.groups, deviceId, DATA_FOLDER_LIST),
  };
}

function rowPath(
  { rows }: PhoneList,
  choice: Choice<DataFolderChoice> | undefined,
): string | undefined {
  return rows.find((row) => row.number === choice)?.path.trim();
}

/** What `choice` names; `null` when it is a row that names no picked tree. */
function targetOf(
  list: PhoneList,
  choice: Choice<DataFolderChoice> | undefined,
): DataFolderTarget | null {
  if (choice === "default") return { kind: "default" };
  const tree = rowPath(list, choice);
  return tree !== undefined && isSafContentUri(tree) ? { kind: "row", tree } : null;
}

/** The data folder this run is on: the one it opened, or the first of the list. */
function dataFolderNow(view: DataFolderListView, deviceId: string | null) {
  const list = phoneList(view, deviceId);
  return targetOf(list, view.inUse ?? list.order[0]);
}

/**
 * The data folder an apply opens, as core picks it (`data_folder_apply`): the
 * one asked for, else the one in use while it stays in the list and the first
 * place does not change, else the first.
 */
export function dataFolderAfter(
  view: DataFolderListView,
  deviceId: string | null,
  { changes, open }: Pick<DataFolderApplyRequest, "changes" | "open">,
): DataFolderTarget | null {
  const change = deviceId ? changes.groups[deviceId] : undefined;
  const before = phoneList(view, deviceId);
  const after = { rows: change?.rows ?? before.rows, order: change?.order ?? before.order };
  if (open !== undefined) return targetOf(after, open);
  const kept = (choice: Choice<DataFolderChoice>) =>
    choice === "default" ||
    (rowPath(after, choice) !== undefined && rowPath(after, choice) === rowPath(before, choice));
  const [first] = after.order;
  const { inUse } = view;
  const stays = inUse !== null && kept(inUse) && first === before.order[0] && kept(first);
  return targetOf(after, stays ? inUse : first);
}

/** Serve `next` at the root, with no look at its drive. */
function bindAt(next: DataFolderMount): void {
  mountSafRoot(next.tree);
  mounted = next;
}

/**
 * Serve `next` at the root once its drive answers and can hold vaults. One
 * that cannot leaves the root empty. When the person gave the data folder up
 * meanwhile, or the root serves another by then, it stays as it is, and the
 * caller must not go on: `isOvertaken`.
 */
async function mountAt(next: DataFolderMount): Promise<void> {
  bindAt(next);
  let failure: unknown = null;
  try {
    await checkSafRoot(next.tree);
  } catch (error) {
    failure = error;
  }
  if (mounted !== next) {
    throw new RpcError(DATA_FOLDER_ERROR_CODES.UNAVAILABLE, "the data folder was given up", {
      reason: "not_responding",
    });
  }
  if (failure === null) return;
  emptyRoot();
  throw failure;
}

/** A mount ended by {@link giveUpDataFolder}, or by another mount: as core answers a call given up. */
export function isOvertaken(error: unknown): boolean {
  return error instanceof RpcError && error.code === DATA_FOLDER_ERROR_CODES.UNAVAILABLE;
}

export function unmountDataFolder(): void {
  unmountSafRoot();
  mounted = null;
}

/** {@link unmountDataFolder}, unless a removal still writes there: the root keeps what it served. */
function emptyRoot(): void {
  try {
    unmountDataFolder();
  } catch {
    // The next resolve mounts the one in use.
  }
}

/**
 * The person gave up the opening under way. Core first, so nothing waits for
 * the drive; then the root lets go of it, and a mount still checking that
 * drive changes nothing.
 */
export async function giveUpDataFolder(): Promise<DataFolderGivenUp> {
  const given = await rpcDataFolderGiveUp();
  emptyRoot();
  return given;
}

/**
 * Mount the data folder this run is on, as the next resolve or settings read
 * needs it. It asks nothing of the drive: core does, which knows the choice
 * to name when the drive is away or the person gives it up. Default with no
 * Documents grant leaves the root empty, which core reads as the first run.
 */
export async function mountDataFolder(): Promise<void> {
  let list: DataFolderListView;
  try {
    list = await rpcDataFolderList();
  } catch {
    // A list file the disk cannot read: resolve reports it.
    unmountDataFolder();
    return;
  }
  const now = dataFolderNow(list, await phoneDeviceId());
  const tree = now?.kind === "row" ? now.tree : now ? safDocumentsGrant() : null;
  if (!now || !tree) {
    unmountDataFolder();
    return;
  }
  if (mounted?.tree === tree) return;
  try {
    bindAt({ kind: now.kind, tree });
  } catch {
    // A removal still writes there: the root keeps what it serves.
  }
}

/**
 * Mount Default's Documents grant. With none held yet, the system screen
 * opens on Documents, and the person confirms it once: `Upriv` is made
 * inside. A cancel stops the apply (`job_stopped`); another folder is
 * refused, since Default is Documents/Upriv.
 */
export async function mountDefaultDataFolder(): Promise<void> {
  let grant = safDocumentsGrant();
  if (!grant) {
    const picked = await pickPhoneFolder(safDocumentsInitialUri());
    if (!picked) throw new RpcError(JOB_ERROR_CODES.STOPPED, "Documents was not confirmed");
    if (!isAndroidDocumentsDefaultGrant(picked)) {
      throw new RpcError("documents_grant_rejected", "Default is Documents/Upriv", {
        path: picked,
      });
    }
    safPersist(picked);
    grant = picked;
  }
  await mountAt({ kind: "default", tree: grant });
}

/**
 * Serve Default's Documents grant at the data folder root, where a search
 * checks Default; with no grant held the root stays empty and core reports
 * Default as not answering. The next resolve mounts the one the search found.
 */
export function mountDefaultForSearch(): void {
  const grant = safDocumentsGrant();
  if (!grant) {
    unmountDataFolder();
    return;
  }
  try {
    bindAt({ kind: "default", tree: grant });
  } catch {
    // A removal still writes there: the root keeps what it serves.
  }
}

/** Mount a row's picked tree at the data folder root. */
export async function mountRowDataFolder(tree: string): Promise<void> {
  safPersist(tree);
  await mountAt({ kind: "row", tree });
}

/**
 * Record what the root serves once an apply succeeded, with no bridge call:
 * core bound it to the folder of the choice in use, which for a row may be
 * the Upriv folder it landed on in the picked tree. A list that does not read
 * leaves the record as it was, and the next resolve mounts the one in use.
 */
export async function noteMountedDataFolder(): Promise<void> {
  try {
    const now = dataFolderNow(await rpcDataFolderList(), await phoneDeviceId());
    if (now?.kind === "row") mounted = { kind: "row", tree: now.tree };
  } catch {
    // The next resolve mounts the one in use.
  }
}

/**
 * Bind a picked tree at its own root, with no I/O: core reports one that
 * does not answer as the folder that failed.
 */
export function mountReachable(uri: string): void {
  try {
    mountTree(uri);
  } catch {
    // Core reports an unreachable folder.
  }
}

/** The tree a row of this phone names: `rowPath` when given, else the saved list's. */
async function rowTree(row: number, rowPath: string | null | undefined): Promise<string | null> {
  const trimmed = rowPath?.trim() ?? "";
  if (isSafContentUri(trimmed)) return trimmed;
  const view = await rpcDataFolderList();
  const deviceId = await phoneDeviceId();
  const path = deviceId
    ? (view.groups[deviceId]?.rows.find((candidate) => candidate.number === row)?.path.trim() ?? "")
    : "";
  return isSafContentUri(path) ? path : null;
}

/**
 * Run `run` with the data folder of a choice of this phone's list reachable:
 * a row's tree at its own root, or Default's Documents grant at the data
 * folder root, which Default takes only while it is free or already serves
 * Documents, and gives back after. A delete and an export of a data folder
 * reach it this way.
 */
export async function withDataFolderChoice<T>(
  row: number | null,
  rowPath: string | null | undefined,
  run: (uri: string | null) => Promise<T>,
): Promise<T> {
  if (row !== null) {
    const uri = await rowTree(row, rowPath);
    if (uri) mountReachable(uri);
    return run(uri);
  }
  const previous = mountedDataFolder();
  if (previous?.kind === "row") {
    throw new RpcError(DATA_FOLDER_ERROR_CODES.UNAVAILABLE, "A row uses the data folder root");
  }
  const grant = safDocumentsGrant();
  if (!grant) {
    throw new RpcError(DATA_FOLDER_ERROR_CODES.NOT_FOUND, "Default data folder grant is missing");
  }
  if (previous?.tree === grant) return run(null);
  mountSafRoot(grant);
  try {
    return await run(null);
  } finally {
    restoreDataFolder(previous);
  }
}

/** Put the root back on what it served before a failed apply. */
export function restoreDataFolder(previous: DataFolderMount | null): void {
  if (!previous) {
    unmountDataFolder();
    return;
  }
  try {
    bindAt(previous);
  } catch {
    // A removal still writes there: the next resolve mounts the one in use.
  }
}
