import type { I18nKey } from "../../i18n/catalog";
import {
  isVaultDeleteUnfinished,
  isVaultOpenResumeTarget,
  resolveVaultDisplayStatus,
  resolveVaultListStatus,
  vaultStatusLabelKey,
  vaultStatusTone,
  vaultToneRuns,
  type VaultPipelineListStatus,
  type VaultRowWork,
  type VaultStatusTone,
} from "../vault";
import { vaultRowControls, type VaultRowControls } from "../vault-settings/areas";
import {
  vaultRowButtonRole,
  vaultRowClick,
  type VaultRowButtonRole,
  type VaultRowClick,
} from "./rowArming";
import type { VaultListItem } from "./types";

/** What a vault row or block card shows, the same on desktop and the phone. */
export interface VaultRowPresentation {
  /** The color of its border, its name circle, and its badge. */
  tone: VaultStatusTone;
  /** Work runs: the badge pulses and the row dims slightly. */
  runs: boolean;
  /** The badge's words, which a busy button repeats. */
  labelKey: I18nKey;
  /** The work the row shows, when any: its clock and its Stop. */
  work: VaultRowWork | null;
  controls: VaultRowControls;
  /** What the row's open/close button does. */
  role: VaultRowButtonRole;
  /** What a click on the row itself does. */
  click: VaultRowClick;
  /** Unlock reopens a password window still waiting for the person. */
  resumeUnlock: boolean;
  /**
   * Names what the button acts on now: its action, the work, its phase, and
   * that run. A two-tap button starts over whenever it changes, so a tap
   * meant for one target never confirms another.
   */
  armingKey: string;
}

export function vaultRowPresentation(
  vault: VaultListItem,
  pipeline: VaultPipelineListStatus = {},
): VaultRowPresentation {
  const status = resolveVaultListStatus(vault, pipeline);
  // Backup deletes hold Unlock, but only Backups shows their progress.
  const visible = status === "deleting_backups" ? resolveVaultDisplayStatus(vault) : status;
  const tone = vaultStatusTone(visible, vault.id, pipeline, vault);
  const labelKey = vaultStatusLabelKey(visible, vault.id, pipeline, vault);
  const work = pipeline.rowWork?.get(vault.id) ?? null;
  const controls = vaultRowControls(vault, pipeline);
  const role = vaultRowButtonRole(
    status,
    work,
    isVaultDeleteUnfinished(vault, pipeline),
    controls.tooNew,
  );
  return {
    tone,
    runs: vaultToneRuns(tone),
    labelKey,
    work,
    controls,
    role,
    click: vaultRowClick(status, vault.id, pipeline, controls.tooNew),
    resumeUnlock: isVaultOpenResumeTarget(status, vault.id, pipeline),
    armingKey: `${role}:${status}:${labelKey}:${work?.startedAt ?? ""}`,
  };
}
