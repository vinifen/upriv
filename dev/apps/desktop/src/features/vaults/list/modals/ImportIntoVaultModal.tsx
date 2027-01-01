import { useId, useState } from "react";
import {
  IMPORT_INTO_PROGRESS_COPY,
  chosenItemRows,
  fileNameOfPath,
  requireVaultEditLockedI18nKey,
  vaultEditAllowed,
  type ImportIntoChoice,
  type VaultListItem,
  type VaultPipelineListStatus,
  type WindowFailure,
} from "@upriv/shared";
import { useImportIntoBackup, useImportIntoItems, type ImportIntoJob } from "@upriv/shared/react";
import { SettingsField } from "@/components/settings";
import {
  Button,
  FooterFailure,
  JobProgressBar,
  JobStopButton,
  Modal,
  PasswordInput,
  SwitchRow,
} from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useVaultService } from "@/platform/services";
import { droppedItems } from "../lib/vaultImportDrop";
import { ChosenItemList, ChosenItemsPicker } from "./ChosenItems";

interface ImportIntoVaultModalProps {
  /** The vault whose window is open; `null` keeps the window closed. */
  vault: VaultListItem | null;
  /** An import's question shows: the window waits out of sight, with what it holds. */
  asideForQuestion: boolean;
  pipelineListStatus: VaultPipelineListStatus;
  /** The import into a vault the list runs, if any. */
  job: ImportIntoJob | null;
  /** Why the last import failed. */
  failure: WindowFailure;
  /** What was refused changed, so the reason no longer applies. */
  onClearFailure: () => void;
  onClose: () => void;
  /** Start the import. False when another import runs. */
  onImport: (vault: VaultListItem, choice: ImportIntoChoice, password: string) => boolean;
  onStop: () => void;
}

/**
 * The Import into vault window, from Import in the row's More options. Each
 * opening starts with nothing typed or chosen, and the switch as the vault's
 * backups are.
 */
export function ImportIntoVaultModal({ vault, ...props }: ImportIntoVaultModalProps) {
  if (!vault) return null;
  return <ImportIntoVaultWindow key={vault.id} vault={vault} {...props} />;
}

/**
 * The vault's password, above the choice, the files and folders to import,
 * and Back up when it ends. Import starts the job, which the list owns: the
 * window shows it with Stop, which keeps what got in, and the list closes the
 * window when it ends. A failure brings back what was typed and chosen, with a
 * refused password marked on its field and any other reason above the buttons,
 * and so does the answer to a question about items that cannot be imported.
 * Closed meanwhile, the import keeps running.
 */
function ImportIntoVaultWindow({
  vault,
  asideForQuestion,
  pipelineListStatus,
  job,
  failure,
  onClearFailure,
  onClose,
  onImport,
  onStop,
}: Omit<ImportIntoVaultModalProps, "vault"> & { vault: VaultListItem }) {
  const { t } = useTranslation();
  const vaultService = useVaultService();
  const passwordId = useId();
  const itemsId = useId();
  const [password, setPassword] = useState("");
  const [backup, setBackup] = useImportIntoBackup(vaultService, vault.id);

  const { passwordError, reason } = failure;
  /** The items or the backup changed: a refused password still waits for its own edit. */
  const clearReason = () => {
    if (reason !== null) onClearFailure();
  };
  const { items, picking, pickError, add, remove } = useImportIntoItems({ onChange: clearReason });
  const running = job?.vaultId === vault.id ? job : null;
  const blocked = !vaultEditAllowed("action.import_into", vault, pipelineListStatus);
  const ready =
    !blocked &&
    !picking &&
    password.length > 0 &&
    items.length > 0 &&
    backup !== null &&
    passwordError === null;

  const submit = () => {
    if (!ready || backup === null) return;
    onImport(vault, { items, backup }, password);
  };

  const footer = running ? (
    <div className="flex flex-wrap justify-end gap-2">
      <JobStopButton
        size="sm"
        stoppingSince={running.stoppingSince}
        stoppable={running.progress?.stoppable ?? true}
        onStop={onStop}
      />
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-2">
      {reason ? <FooterFailure>{reason}</FooterFailure> : null}
      <Button variant="ghost" size="sm" onClick={onClose}>
        {t("action.cancel")}
      </Button>
      <Button variant="primary" size="sm" disabled={!ready} onClick={submit}>
        {t("modal.import_into.submit")}
      </Button>
    </div>
  );

  return (
    <Modal
      open={!asideForQuestion}
      title={t("modal.import_into.title")}
      titleIcon="add"
      contextTitle={vault.displayName}
      onClose={onClose}
      size="form"
      footer={footer}
    >
      {running ? (
        <div className="space-y-2">
          <JobProgressBar
            progress={running.progress}
            startedAt={running.startedAt}
            label={t("modal.import_into.title")}
            copy={IMPORT_INTO_PROGRESS_COPY}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.import_into.running")}
          </p>
          <ChosenItemList items={chosenItemRows(running.items)} />
        </div>
      ) : (
        <fieldset disabled={blocked} className="min-w-0 space-y-4">
          {blocked ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t(requireVaultEditLockedI18nKey("action.import_into"))}
            </p>
          ) : null}
          <SettingsField
            label={t("modal.import_into.password")}
            htmlFor={passwordId}
            disabled={blocked}
          >
            <PasswordInput
              id={passwordId}
              value={password}
              autoFocus
              aria-invalid={passwordError ? true : undefined}
              aria-errormessage={passwordError ? `${passwordId}-error` : undefined}
              onChange={(event) => {
                setPassword(event.target.value);
                onClearFailure();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") submit();
              }}
              autoComplete="current-password"
            />
            {passwordError ? (
              <p
                id={`${passwordId}-error`}
                role="alert"
                className="text-xs text-on-error-container"
              >
                {passwordError}
              </p>
            ) : null}
          </SettingsField>
          <div role="group" aria-labelledby={itemsId} className="space-y-2">
            <p id={itemsId} className="text-sm font-medium text-on-surface">
              {t("modal.import_into.source")}
            </p>
            <ChosenItemsPicker
              disabled={blocked || picking}
              onPick={(kind) =>
                add(() =>
                  vaultService.pickImportItems(
                    kind,
                    t(
                      kind === "folder"
                        ? "vault.import.pick_folder_title"
                        : "vault.import.pick_files_title",
                    ),
                  ),
                )
              }
              onDrop={(snapshot) =>
                add(async () =>
                  (await droppedItems(snapshot)).map(({ path, kind }) => ({
                    path,
                    name: fileNameOfPath(path),
                    kind,
                  })),
                )
              }
            />
            {pickError ? (
              <p role="alert" className="text-xs text-on-error-container">
                {t(desktopErrorI18nKey(pickError, "error.unexpected"))}
              </p>
            ) : null}
            <ChosenItemList
              items={chosenItemRows(items)}
              disabled={blocked || picking}
              onRemove={remove}
            />
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.import_into.lands")}
            </p>
          </div>
          <SwitchRow
            checked={backup ?? false}
            disabled={backup === null}
            onChange={(next) => {
              setBackup(next);
              clearReason();
            }}
            label={t("modal.import_into.backup")}
            hint={t("modal.import_into.backup_help")}
          />
        </fieldset>
      )}
    </Modal>
  );
}
