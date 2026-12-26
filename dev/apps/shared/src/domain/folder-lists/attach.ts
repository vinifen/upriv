import { parseFolderClass, type PlainFolderClass } from "../vault-plain";
import {
  parseChoiceName,
  parseFolderState,
  parseSwitch,
  type ChoiceName,
  type FolderState,
  type FolderSwitch,
} from "./switches";

/**
 * The person's answer to `needs_confirmation`, for the folder that was shown:
 * core approves no other one.
 */
export interface AttachDecision {
  answer: "approve" | "approve_always" | "reject";
  path: string;
}

/**
 * What `vault_unlocked_folder_attach` did for an encrypted vault right after
 * its open (or after confirming/declining a pending unlocked folder).
 */
export type AttachAnswer =
  /** Mounted in the first folder of its list that works; `switched` when it is not last time's. */
  | { outcome: "mounted"; path: string; switched: FolderSwitch | null }
  /** The vault's switch is off, or this device mounts no folder. */
  | { outcome: "off" }
  /** The folder is not yet approved inside the vault's encrypted index. */
  | { outcome: "needs_confirmation"; path: string; class: PlainFolderClass | null }
  /** FUSE or WinFsp is not installed. */
  | { outcome: "driver_missing" }
  /** This device's lists name no folder. */
  | { outcome: "unset" }
  /** No folder of the list works. `path` and `reason` are the first one's. */
  | { outcome: "unavailable"; path: string; reason: FolderState }
  /** The mount failed for a reason that is not the folder's. */
  | { outcome: "failed" };

export function parseAttachAnswer(raw: unknown): AttachAnswer {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const path = typeof body.path === "string" ? body.path : "";
  switch (body.outcome) {
    case "mounted":
      return { outcome: "mounted", path, switched: parseSwitch(body.switched) };
    case "needs_confirmation":
      return {
        outcome: "needs_confirmation",
        path,
        class: parseFolderClass(body.class),
      };
    case "off":
    case "driver_missing":
    case "unset":
      return { outcome: body.outcome };
    case "unavailable":
      return { outcome: "unavailable", path, reason: parseFolderState(body.reason) };
    default:
      return { outcome: "failed" };
  }
}

/** A vault's unlocked folder on this device, for its Info window. */
export interface UnlockedFolderInfo {
  /** The first choice of the vault's own list: a row, or the app's list. */
  choice: ChoiceName;
  /** Where its files are now; while they are nowhere, its folder in the first choice. */
  path: string | null;
  mounted: boolean;
}

export function parseUnlockedFolderInfo(raw: unknown): UnlockedFolderInfo {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    choice: parseChoiceName(body.choice) ?? { kind: "fixed", choice: "inherit" },
    path: typeof body.path === "string" ? body.path : null,
    mounted: body.mounted === true,
  };
}

/** Where an open vault's item is in the OS (`vault_fs_os_path`). */
export type OsFolderAnswer =
  | { state: "ready"; osPath: string }
  /** The unlocked folder is still being attached: ask again shortly. */
  | { state: "attaching" }
  /** No unlocked folder now (the switch is off, none is chosen, a phone, …): none is offered. */
  | { state: "none" };

export function parseOsFolderAnswer(raw: unknown): OsFolderAnswer {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (body.state === "ready" && typeof body.osPath === "string") {
    return { state: "ready", osPath: body.osPath };
  }
  if (body.state === "attaching") return { state: "attaching" };
  return { state: "none" };
}
