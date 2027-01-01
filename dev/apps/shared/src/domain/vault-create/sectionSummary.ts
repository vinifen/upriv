import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import type { VaultGroup } from "../vault-groups";
import { kdfCostFromChoice, kdfCostLabel } from "../vault-settings";
import { storageModeIsPlaintext } from "../vault/types";
import { createVaultErrorsForField, type CreateVaultErrorField } from "./fieldErrors";
import { createVaultMakesNewStore, createVaultSettingsLocked } from "./importKind";
import type { CreateVaultDraft } from "./types";
import type { CreateVaultValidationCode } from "./validate";
import { createVaultVisibility } from "./visibility";

type Translate = (key: I18nKey, params?: I18nParams) => string;

/** The sections of the Settings step, in screen order. */
export type CreateVaultSectionId =
  | "kdf"
  | "backup"
  | "storage"
  | "unlocked_folder"
  | "auto_close"
  | "clipboard"
  | "list"
  | "file_manager"
  | "privacy";

/** The controls of a section that can hold a problem, the sections in screen order. */
const SECTION_FIELDS: Record<CreateVaultSectionId, readonly CreateVaultErrorField[]> = {
  kdf: [],
  backup: ["backupFolder"],
  storage: [],
  unlocked_folder: ["unlockedFolder"],
  auto_close: [],
  clipboard: [],
  list: ["group", "groupName"],
  file_manager: [],
  privacy: [],
};

/** What a section's header says beside its title, so its choice shows while it is closed. */
export interface CreateVaultSectionSummary {
  text: string;
  tone: "neutral" | "error";
}

interface SummaryContext {
  /** What the step still misses, shown or not. */
  problems: readonly CreateVaultValidationCode[];
  /** The problems to show: all of them once Create was pressed. */
  errors: readonly CreateVaultValidationCode[];
  groups: readonly VaultGroup[];
  locale: string;
  t: Translate;
}

/** A control of `section` holds one of `codes`. */
export function createVaultSectionHas(
  section: CreateVaultSectionId,
  codes: readonly CreateVaultValidationCode[],
): boolean {
  return SECTION_FIELDS[section].some(
    (field) => createVaultErrorsForField(codes, field).length > 0,
  );
}

/** The first section on the screen that holds one of `codes`. */
export function createVaultFirstSectionWith(
  codes: readonly CreateVaultValidationCode[],
): CreateVaultSectionId | undefined {
  const sections = Object.keys(SECTION_FIELDS) as CreateVaultSectionId[];
  return sections.find((section) => createVaultSectionHas(section, codes));
}

/** The group the vault joins; `null` when it joins none. */
function groupName(draft: CreateVaultDraft, groups: readonly VaultGroup[]): string | null {
  if (draft.groupMode === "create") return draft.groupName.trim();
  if (draft.groupMode !== "existing") return null;
  return groups.find(({ id }) => id === draft.groupId)?.displayName ?? null;
}

function listText(draft: CreateVaultDraft, { groups, t }: SummaryContext): string {
  const { hidden } = createVaultVisibility(draft, groups);
  const shown = t(hidden ? "vault.create.summary.hidden" : "vault.create.summary.shown");
  const group = groupName(draft, groups);
  return group ? `${group} · ${shown}` : shown;
}

function fileManagerText({ file_manager }: CreateVaultDraft, t: Translate): string {
  const { confirm_delete, confirm_suspicious_links } = file_manager;
  if (confirm_delete && confirm_suspicious_links) return t("vault.create.summary.asks_all");
  return confirm_delete || confirm_suspicious_links
    ? t("vault.create.summary.asks_some")
    : t("vault.create.summary.asks_none");
}

function privacyText({ security }: CreateVaultDraft, t: Translate): string {
  const mode = t(`modal.delete_mode.${security.overwrite}.title`);
  const sizes = t(`vault.create.summary.sizes_${security.hide_sizes ? "hidden" : "shown"}`);
  return `${mode} · ${sizes}`;
}

function kdfText(draft: CreateVaultDraft, { locale, t }: SummaryContext): string | null {
  const cost = createVaultMakesNewStore(draft) ? kdfCostFromChoice(draft.kdf) : draft.archiveKdf;
  return cost ? kdfCostLabel(cost, locale, t) : null;
}

function backupText({ backup }: CreateVaultDraft, t: Translate): string {
  if (!backup.enabled) return t("vault.create.summary.off");
  if (backup.retention === "keep_all") return t("vault.create.summary.backup_all");
  return backup.keep_last === 1
    ? t("vault.create.summary.backup_last_one")
    : t("vault.create.summary.backup_last", { count: backup.keep_last });
}

function valueText(
  section: CreateVaultSectionId,
  draft: CreateVaultDraft,
  context: SummaryContext,
): string | null {
  const { t } = context;
  switch (section) {
    case "kdf":
      return kdfText(draft, context);
    case "backup":
      return backupText(draft, t);
    case "auto_close":
      return draft.auto_close.enabled
        ? t("vault.create.summary.auto_close", { minutes: draft.auto_close.idle_minutes })
        : t("vault.create.summary.off");
    case "clipboard":
      return draft.clipboard.enabled
        ? t("modal.info.value.clipboard_timed", { minutes: draft.clipboard.clear_minutes })
        : t("modal.info.value.clipboard_on_lock");
    case "list":
      return listText(draft, context);
    case "file_manager":
      return fileManagerText(draft, t);
    case "storage":
      return t(`modal.storage.option.${draft.storage.mode}`);
    case "unlocked_folder":
      return storageModeIsPlaintext(draft.storage.mode)
        ? t("modal.info.value.encrypted_switch.on")
        : t(`modal.info.value.encrypted_switch.${draft.unlocked_folder.when_encrypted}`);
    case "privacy":
      return privacyText(draft, t);
  }
}

/**
 * What the header of `section` says: a problem inside it first, then that it
 * waits for the `.7z`'s password test, then its choice. `null` when there is
 * nothing to say: a copied vault whose effort is not known.
 */
export function createVaultSectionSummary(
  section: CreateVaultSectionId,
  draft: CreateVaultDraft,
  context: SummaryContext,
): CreateVaultSectionSummary | null {
  const { problems, errors, t } = context;
  if (createVaultSectionHas(section, errors)) {
    return { text: t("vault.create.step_status.error"), tone: "error" };
  }
  if (createVaultSectionHas(section, problems)) {
    return { text: t("vault.create.step_status.incomplete"), tone: "neutral" };
  }
  // No file fills the group.
  if (createVaultSettingsLocked(draft)) {
    const group = section === "list" ? groupName(draft, context.groups) : null;
    return { text: group ?? t("vault.create.step_status.waiting"), tone: "neutral" };
  }
  const text = valueText(section, draft, context);
  return text === null ? null : { text, tone: "neutral" };
}
