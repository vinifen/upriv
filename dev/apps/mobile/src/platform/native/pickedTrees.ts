import {
  OPERATION_LIMIT_MS,
  isSafContentUri,
  type JobProgress,
  type PickedFolderGrants,
} from "@upriv/shared";
import { rpcJobStatus } from "@/lib/rpc";
import { isDeviceTree } from "./deviceTrees";
import { checkTree, mountTree, safReleaseImportTree, unmountTree } from "./safDataFolder";

/** How often an ended call asks whether core still runs its job. */
const SETTLE_POLL_MS = 1_000;

/** Bridge calls the picked folders use. Injected so tests run without Android. */
export interface PickedTreeIo {
  /** `job_status`: `null` once core no longer runs that job. */
  jobStatus(job: string): Promise<JobProgress | null>;
  /** Throws when the tree's grant is gone or its drive is away. */
  checkTree(treeUri: string): void;
  /** Mount the tree and return the root Rust reaches it at. */
  mountTree(treeUri: string): string;
  /** False while core holds the tree for queued or running cleanup. */
  unmountTree(treeUri: string): boolean;
  /** Drop the access the folder picker took. */
  releaseTree(treeUri: string): void;
  /** A row of this phone names the tree: its mount and grant stay. */
  isListed(treeUri: string): boolean;
  /** Defaults to a timer. */
  wait?(ms: number): Promise<void>;
}

/**
 * The folders picked on a phone, each reached at its own tree root: the vault
 * export, the backup export, and Export data folder write straight there,
 * every import reads from one, and nothing is staged in app storage. Nothing
 * else drops a picked folder's grant.
 */
export interface PickedTrees extends PickedFolderGrants {
  /**
   * Run `reach` with the folder core reaches: a filesystem path as it is, or
   * the root of the picked `content://` tree. The tree goes once `job_status`
   * says `job` ended (waiting at most `OPERATION_LIMIT_MS` after the call
   * returned) and nothing holds it: a call that failed in the bridge may
   * leave core still at work there, such as removing an export's partial file.
   */
  withPickedFolder<T>(folder: string, job: string, reach: (dir: string) => Promise<T>): Promise<T>;
  /**
   * Unmount and release `folder`'s SAF grant when no hold, active job, or
   * listed device row references it (called after a row data folder is deleted).
   */
  forget(folder: string): void;
}

function timer(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A picked folder's mount and access go once nothing holds it and no job
 * reaches it, so two owners may keep the same folder. A folder a row of this
 * phone names keeps both.
 */
export function createPickedTrees(io: PickedTreeIo): PickedTrees {
  const wait = io.wait ?? timer;
  const holds = new Map<string, number>();
  const retries = new Set<string>();
  const using = new Map<string, number>();

  const count = (map: Map<string, number>, uri: string, delta: number) => {
    const left = (map.get(uri) ?? 0) + delta;
    if (left > 0) map.set(uri, left);
    else map.delete(uri);
  };

  const letGoIfUnused = (uri: string) => {
    if (holds.has(uri) || using.has(uri) || io.isListed(uri)) return;
    if (retries.has(uri)) return;
    if (!io.unmountTree(uri)) {
      // The job already answered. Do not hold its caller behind storage I/O.
      retries.add(uri);
      void wait(SETTLE_POLL_MS).then(() => {
        retries.delete(uri);
        letGoIfUnused(uri);
      });
      return;
    }
    io.releaseTree(uri);
  };

  const untilJobEnds = async (job: string): Promise<void> => {
    const deadline = Date.now() + OPERATION_LIMIT_MS;
    while (Date.now() < deadline) {
      let running: JobProgress | null;
      try {
        running = await io.jobStatus(job);
      } catch {
        return;
      }
      if (!running) return;
      await wait(SETTLE_POLL_MS);
    }
  };

  return {
    hold(folder) {
      const uri = folder.trim();
      if (!isSafContentUri(uri)) return;
      count(holds, uri, 1);
    },
    release(folder) {
      const uri = folder.trim();
      if (!isSafContentUri(uri)) return;
      count(holds, uri, -1);
      letGoIfUnused(uri);
    },
    forget(folder) {
      const uri = folder.trim();
      if (!isSafContentUri(uri)) return;
      letGoIfUnused(uri);
    },
    async withPickedFolder(folder, job, reach) {
      const target = folder.trim();
      if (!isSafContentUri(target)) return reach(target);
      io.checkTree(target);
      const root = io.mountTree(target);
      count(using, target, 1);
      try {
        return await reach(root);
      } finally {
        await untilJobEnds(job);
        count(using, target, -1);
        letGoIfUnused(target);
      }
    },
  };
}

/** The phone's picked folders over the native bridge. */
export const nativePickedTrees = createPickedTrees({
  jobStatus: (job) => rpcJobStatus(job),
  checkTree,
  mountTree,
  unmountTree,
  releaseTree: (treeUri) => safReleaseImportTree(treeUri),
  isListed: isDeviceTree,
});
