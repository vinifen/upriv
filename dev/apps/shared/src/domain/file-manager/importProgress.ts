import {
  IMPORT_EXPLORER_SKELETON_FILES,
  dropActiveImportWritePath,
  upsertActiveImportWrite,
  type ActiveImportWrite,
  type LandedImport,
} from "../file-tree/pendingImport";
import { yieldToPaint } from "./yieldToPaint";

type ProgressView = {
  updateWrites: (update: (prev: ActiveImportWrite[]) => ActiveImportWrite[]) => void;
  resolve: (planned: string, stored?: string) => void;
  publish: (created: string[], landed: LandedImport[], dropped: string[]) => void;
};

/** Keep row identity by input index, including repeated relative paths and retries. */
export function createImportProgress(
  filePaths: readonly (string | null)[],
  sessionId: number,
  view: ProgressView,
) {
  const slots = [...filePaths];
  const owners = new Map<string, number>();
  slots.forEach((path, index) => {
    if (path) owners.set(path, index);
  });
  const large = slots.length > IMPORT_EXPLORER_SKELETON_FILES;
  let created: string[] = [];
  let landed: LandedImport[] = [];
  let dropped: string[] = [];
  let scheduled = false;

  function flush() {
    scheduled = false;
    if (!created.length && !dropped.length) return;
    view.publish(created, landed, dropped);
    created = [];
    landed = [];
    dropped = [];
  }

  function scheduleFlush() {
    if (!large) flush();
    else if (!scheduled) {
      scheduled = true;
      void yieldToPaint().then(flush);
    }
  }

  const callbacks = {
    onImportStart(path: string, _relative: string, index: number) {
      const write = { sessionId, path: slots[index] ?? path, startedAt: Date.now() };
      view.updateWrites((prev) => upsertActiveImportWrite(prev, write));
    },
    onImportDropped(path: string, _relative: string, index: number) {
      const planned = slots[index] ?? null;
      view.updateWrites((prev) => dropActiveImportWritePath(prev, planned ?? path, sessionId));
      if (!planned) return;
      owners.delete(planned);
      slots[index] = null;
      if (large) {
        dropped.push(planned);
        scheduleFlush();
      } else {
        view.resolve(planned);
      }
    },
    onImported(path: string, _relative: string, index: number) {
      const planned = slots[index] ?? null;
      const owner = owners.get(path);
      // A faster sibling can take this name first. Hand its free row to
      // the displaced file, including the start time of an active write.
      const swap = owner !== undefined && owner !== index && !!planned;
      if (planned) owners.delete(planned);
      if (owner !== undefined && owner !== index) {
        slots[owner] = planned;
        if (planned) owners.set(planned, owner);
      }
      owners.delete(path);
      slots[index] = null;
      view.updateWrites((prev) => {
        const rest = dropActiveImportWritePath(prev, planned ?? path, sessionId);
        if (!swap) return rest;
        return rest.map((write) =>
          write.sessionId === sessionId && write.path === path
            ? { ...write, path: planned }
            : write,
        );
      });
      created.push(path);
      if (large) {
        landed.push({ path, planned: owner !== undefined ? path : planned });
      } else {
        view.resolve(swap ? path : (planned ?? path), path);
      }
      scheduleFlush();
    },
  };
  return { callbacks, flush };
}
