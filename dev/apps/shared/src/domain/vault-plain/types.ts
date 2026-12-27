import type { DeviceRef } from "../device";

/** Wire shapes for an open `plain_text` folder. Core is the source of these fields. */

/** Where a plain-text folder physically is, as far as the computer can tell. */
export type PlainFolderClass = "local" | "removable" | "network" | "cloud";

/** What this device can tell about a recorded plain-text folder. */
export type PlainRecordState =
  /** The folder is there with this vault's marker: a leftover to remove. */
  | "leftover"
  /** Proven gone: the record goes. */
  | "gone"
  /** Nothing proves where the folder is: its drive is away, or another drive took its place. */
  | "away"
  /** Another device wrote it, and its folder is not reachable from here. */
  | "elsewhere"
  /** Its folder answers with a marker a newer Upriv wrote: nothing is proven. */
  | "too_new";

/** A plain-text folder on record, as the vault row shows it. */
export interface PlainRecord {
  /** The device that wrote it. */
  device: DeviceRef;
  path: string;
  /** Names the record for `plain_record_forget`. */
  token: string;
  state: PlainRecordState;
}

/**
 * What a Forget on the row removes (`plain_record_forget`): one record, by
 * its token, or every record of the vault that does not read.
 */
export type PlainRecordForget = { token: string } | { unreadable: true };

/** A leftover folder recovery can reach on this computer. */
export interface PlainLeftover {
  path: string;
  /** UTC time the folder was made (RFC 3339); empty when its record does not say. */
  createdAt: string;
  found: boolean;
  files: number;
  bytes: number;
}

/** `vault_plain_leftover_remove`. `kept` files could not be wiped: the vault stays in recovery. */
export interface PlainWipe {
  wiped: number;
  kept: number;
}

export interface PlainCloseSummary {
  saved: number;
  conflicts: number;
  /** Files gone, empty, or shorter in the folder with no answer: the vault kept them. */
  held: number;
  removed: number;
  kept: number;
  /** The kept files stay in this vault's folder: the row has a leftover to remove. */
  leftover: boolean;
  /** The folder did not answer, so nothing was wiped there: the row keeps its record. */
  folderMissing: boolean;
  totals: { added: number; changed: number; removed: number };
  backupPinned: boolean;
}

/** Files whose copies in the folder wait for the person; `paths` names the first of them. */
export interface PlainHeldFiles {
  count: number;
  paths: string[];
}

/** `vault_plain_status`: what the folder of an open vault needs from the person. */
export interface PlainFolderStatus {
  /** Copies that are gone from the folder. */
  removed: PlainHeldFiles;
  /** Copies that became empty or shorter. */
  shrunk: PlainHeldFiles;
  /** The folder was away or was replaced: nothing syncs until the next unlock. */
  missing: boolean;
}

export type PlainRecoveryAction = { kind: "resume_store" } | { kind: "remove_folder" };
