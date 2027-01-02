import { useId, useState } from "react";
import {
  DELETE_MODE_I18N,
  backupDeleteConfirmPhrase,
  fileNameOfPath,
  matchesBackupDeleteConfirmation,
  type DeleteMode,
} from "@upriv/shared";
import { Button } from "@/components/ui";
import { settingsControlClass } from "@/components/settings";
import { useTranslation } from "@/i18n";

interface BackupDeleteStepProps {
  vaultId: string;
  /** The backups to delete, by key. */
  keys: readonly string[];
  /** The vault's Overwriting setting, which the delete goes by. */
  mode: DeleteMode;
  /** Deleting backups is not allowed now. */
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** What a delete of backups takes, and the vault's ID with their number typed to confirm it. */
export function BackupDeleteStep({
  vaultId,
  keys,
  mode,
  disabled,
  onConfirm,
  onCancel,
}: BackupDeleteStepProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  return (
    <div className="space-y-3 rounded-xl bg-surface-container px-4 py-4">
      <DeleteTargetsSentence targets={keys} />
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("modal.delete_mode.in_use", { mode: t(DELETE_MODE_I18N[mode].title) })}
      </p>
      <label htmlFor={inputId} className="block text-sm text-on-surface-variant">
        {t("modal.backup.delete_confirm")}
      </label>
      <p className="font-mono text-xs text-on-surface-variant">
        {backupDeleteConfirmPhrase(vaultId, keys.length)}
      </p>
      <input
        id={inputId}
        type="text"
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        className={settingsControlClass}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={disabled || !matchesBackupDeleteConfirmation(typed, vaultId, keys.length)}
          onClick={onConfirm}
        >
          {t("action.delete")}
        </Button>
      </div>
    </div>
  );
}

/** Stands in for the names in the translated sentence, so each name can be its own span. */
const NAMES_SLOT = "\u0000";

/**
 * "These 2 backups will be deleted: a.zip, b.zip." A name moves to the next
 * line whole rather than breaking at its hyphen.
 */
function DeleteTargetsSentence({ targets }: { targets: readonly string[] }) {
  const { t } = useTranslation();
  const sentence =
    targets.length === 1
      ? t("modal.backup.delete_list_one", { name: NAMES_SLOT })
      : t("modal.backup.delete_list", { count: String(targets.length), names: NAMES_SLOT });
  const [before, after = ""] = sentence.split(NAMES_SLOT);
  return (
    <p className="max-h-32 overflow-y-auto text-sm text-on-surface-variant">
      {before}
      {targets.map((key, index) => (
        <span key={key}>
          {index > 0 ? ", " : null}
          <span className="inline-block max-w-full break-all">{fileNameOfPath(key)}</span>
        </span>
      ))}
      {after}
    </p>
  );
}
