import { choiceFolder } from "./fixed";
import { choiceLabel, type ListTranslate } from "./labels";
import { firstHere, usedChoice, type UsedChoice } from "./order";
import type { FolderStatus } from "./status";
import type { Choice, DeviceGroups, DeviceId, FolderListPolicy, FolderRow } from "./types";

/**
 * What a list leads to right now, worked out on screen from its folders'
 * statuses. Core decides again, with its own checks, each time it needs a
 * folder.
 */

/**
 * Who uses the folder: exFAT and FAT hold a plain-text vault's files, never
 * an encrypted vault's folder. `any` is the app's list while both use it.
 */
export type FolderUser = "plain" | "encrypted" | "any";

/**
 * Whether Upriv would use a folder that answered `status`. `null` while
 * nothing says: its check runs, could not run, or the answer depends on the
 * vault.
 */
export function folderWorks(
  status: FolderStatus | null | undefined,
  user: FolderUser = "plain",
): boolean | null {
  if (!status) return null;
  if (status.state !== "ok") return false;
  const { details } = status;
  if (!details) return true;
  if (details.noEncryptedFolder && user !== "plain") return user === "any" ? null : false;
  if (details.nextZipBytes === null || details.freeBytes === null) return true;
  return details.freeBytes >= details.nextZipBytes;
}

/**
 * The choice an unlocked folder or backup list leads to. `works` answers for
 * a row's path, and `app` is what the app's list leads to, behind As System
 * settings. The folders of the other fixed choices sit with the data folder
 * in use, so they answer.
 */
export function listUse<F extends string>(
  order: readonly Choice<F>[],
  rows: readonly FolderRow[],
  works: (path: string) => boolean | null,
  app: UsedChoice<string> = { state: "none" },
): UsedChoice<F> {
  return usedChoice(order, (choice) => {
    if (choice === "inherit") return app.state === "checking" ? null : app.state === "found";
    if (typeof choice !== "number") return true;
    const path = rows.find((row) => row.number === choice)?.path.trim();
    return path ? works(path) : false;
  });
}

/** What As System settings stands for on this device, as its card says it. */
export interface InheritedUse {
  description: string;
  /** The app's folder in use, when it is not the first of that list. */
  now: string | null;
  /** That folder, or the first one's while none is known to work. */
  folder: string | null;
}

export function inheritedUse<A extends string>(
  app: { groups: DeviceGroups<A>; policy: FolderListPolicy<A>; used: Choice<A> | null },
  hereId: DeviceId | null,
  fixedFolder: (choice: A) => string | null,
  t: ListTranslate,
): InheritedUse {
  const group = hereId ? app.groups[hereId] : undefined;
  const first = firstHere(app.groups, hereId, app.policy);
  if (first === null) {
    return { description: t("folder_list.choice.inherit_empty"), now: null, folder: null };
  }
  const used = app.used ?? first;
  return {
    description: t("folder_list.choice.inherit_now", { choice: choiceLabel(first, group, t) }),
    now:
      used === first
        ? null
        : t("folder_list.choice.inherit_used", { choice: choiceLabel(used, group, t) }),
    folder: choiceFolder(used, group, fixedFolder),
  };
}
