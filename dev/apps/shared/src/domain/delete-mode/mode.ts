import type { I18nKey } from "../../i18n/catalog";
import type { PolicyRadioBadge } from "../vault-settings/policyRadioBadge";

/**
 * How a delete removes its files (core `DeleteMode`), for a vault and for
 * backups alike: `keys` overwrites what lets a password open them (the
 * header, index, positions, and `persistence.json` files, every key copy,
 * every piece's nonce block, every record, the `config.toml` a vault's
 * delete replaced when it began, and the same pieces inside a backup zip),
 * `all` overwrites every byte, and `none` removes them as they are.
 */
export type DeleteMode = "none" | "keys" | "all";

/** In the order the delete windows show them: the recommended mode first. */
export const DELETE_MODES = ["keys", "none", "all"] as const satisfies readonly DeleteMode[];

/** The mode chosen each time a delete window opens. */
export const DEFAULT_DELETE_MODE: DeleteMode = "keys";

/** The mode overwrites before it removes, so Delete now can end it early. */
export function deleteModeOverwrites(mode: DeleteMode): boolean {
  return mode !== "none";
}

/** A mode from the wire. One Upriv does not know reads as `keys`, as core reads a stored one. */
export function parseDeleteMode(raw: unknown): DeleteMode {
  return raw === "none" || raw === "keys" || raw === "all" ? raw : DEFAULT_DELETE_MODE;
}

/**
 * Each mode's title, what it does to a vault that is deleted (`description`,
 * Delete vault's window), what it does to what a vault lets go of (`setting`,
 * the Overwriting section of vault settings), and the step a delete in that
 * mode shows before core names one (`job_status` `step`).
 */
export const DELETE_MODE_I18N = {
  keys: {
    title: "modal.delete_mode.keys.title",
    description: "modal.delete_mode.keys.description",
    dataFolder: "modal.delete_mode.keys.data_folder",
    setting: "modal.settings.field.overwrite.keys.description",
    step: "job.step.overwriting_keys",
  },
  none: {
    title: "modal.delete_mode.none.title",
    description: "modal.delete_mode.none.description",
    dataFolder: "modal.delete_mode.none.data_folder",
    setting: "modal.settings.field.overwrite.none.description",
    step: "job.step.removing",
  },
  all: {
    title: "modal.delete_mode.all.title",
    description: "modal.delete_mode.all.description",
    dataFolder: "modal.delete_mode.all.data_folder",
    setting: "modal.settings.field.overwrite.all.description",
    step: "job.step.overwriting_all",
  },
} as const satisfies Record<
  DeleteMode,
  { title: I18nKey; description: I18nKey; dataFolder: I18nKey; setting: I18nKey; step: I18nKey }
>;

/**
 * The badges a mode wears wherever the three show (vault settings, Delete
 * vault): Recommended on `keys`, Not recommended on `all`, which wears SSDs
 * and flash drives without reaching every copy, and In use on `inUse`, the
 * vault's Overwriting setting, where the window names it.
 */
export function deleteModeBadges(mode: DeleteMode, inUse?: DeleteMode): PolicyRadioBadge[] {
  const badges: PolicyRadioBadge[] = [];
  if (mode === "keys") badges.push("recommended");
  if (mode === "all") badges.push("not-recommended");
  if (mode === inUse) badges.push("in-use");
  return badges;
}
