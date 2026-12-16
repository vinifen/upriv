import { useId } from "react";
import { DELETE_MODE_I18N, DELETE_MODES, deleteModeBadges, type DeleteMode } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { PolicyRadioOption } from "./vaultSettingsForm";

interface DeleteModeOptionsProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  /** What each mode is said to do: to a vault or data folder being deleted, or to what a vault lets go of. */
  describes: "vault_delete" | "data_folder_delete" | "setting";
  /** The vault's Overwriting setting, which wears In use. */
  inUse?: DeleteMode;
  disabled?: boolean;
  /** The group's name: the id of a heading that names it, or the name itself. */
  name: { labelledBy: string } | { label: string };
}

/**
 * The three modes in their order, each with the badges it wears wherever they
 * show. No mode needs another step, so choosing one opens nothing.
 */
export function DeleteModeOptions({
  value,
  onChange,
  describes,
  inUse,
  disabled = false,
  name,
}: DeleteModeOptionsProps) {
  const { t } = useTranslation();
  const groupName = useId();
  return (
    <div
      role="radiogroup"
      aria-labelledby={"labelledBy" in name ? name.labelledBy : undefined}
      aria-label={"label" in name ? name.label : undefined}
      className="grid gap-2"
    >
      {DELETE_MODES.map((mode) => (
        <PolicyRadioOption
          key={mode}
          groupName={groupName}
          value={mode}
          checked={value === mode}
          title={t(DELETE_MODE_I18N[mode].title)}
          description={t(
            describes === "setting"
              ? DELETE_MODE_I18N[mode].setting
              : describes === "data_folder_delete"
                ? DELETE_MODE_I18N[mode].dataFolder
                : DELETE_MODE_I18N[mode].description,
          )}
          badge={deleteModeBadges(mode, inUse)}
          disabled={disabled}
          onSelect={() => onChange(mode)}
        />
      ))}
    </div>
  );
}

interface DeleteModeChoiceProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  /** The vault's Overwriting setting, which wears In use. */
  inUse?: DeleteMode;
  /** Copy tailored to deleting a vault or deleting an entire data folder. */
  describes?: "vault_delete" | "data_folder_delete";
  disabled?: boolean;
}

/** How Delete removes files, with the note on drives that keep old copies. */
export function DeleteModeChoice({
  value,
  onChange,
  inUse,
  describes = "vault_delete",
  disabled = false,
}: DeleteModeChoiceProps) {
  const { t } = useTranslation();
  const headingId = useId();
  return (
    <div className="space-y-2">
      <h3 id={headingId} className="text-sm font-medium text-on-surface">
        {t("modal.delete_mode.heading")}
      </h3>
      <DeleteModeOptions
        value={value}
        onChange={onChange}
        describes={describes}
        inUse={inUse}
        disabled={disabled}
        name={{ labelledBy: headingId }}
      />
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.delete_mode.note")}
      </p>
    </div>
  );
}
