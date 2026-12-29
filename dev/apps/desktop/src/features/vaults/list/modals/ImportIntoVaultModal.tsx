import { useId, useState } from "react";
import {
  IMPORT_INTO_PROGRESS_COPY,
  importIntoLanding,
  vaultConfigEditAllowed,
  requireVaultConfigEditLockedI18nKey,
  type ImportIntoChoice,
  type ImportIntoSource,
  type VaultListItem,
  type VaultPipelineListStatus,
  type WindowFailure,
} from "@upriv/shared";
import { useImportIntoBackup, type ImportIntoJob } from "@upriv/shared/react";
import { PathField } from "@/components/PathField";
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
import { useTranslation, type I18nKey } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useCreateVaultService, useVaultService } from "@/platform/services";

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
 * The Import into vault window, from Import in the row's More options. Each opening starts with
 * nothing typed or chosen, and the switch as the vault's backups are.
 */
export function ImportIntoVaultModal({ vault, ...props }: ImportIntoVaultModalProps) {
  if (!vault) return null;
  return <ImportIntoVaultWindow key={vault.id} vault={vault} {...props} />;
}

/**
 * The vault's password, above the choice, what to import, where it lands,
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
  const createVaultService = useCreateVaultService();
  const passwordId = useId();
  const sourceId = useId();
  /** Why the last pick failed; `null` once a pick answers. */
  const [pickError, setPickError] = useState<I18nKey | null>(null);
  const [password, setPassword] = useState("");
  const [source, setSource] = useState<ImportIntoSource | null>(null);
  const [backup, setBackup] = useImportIntoBackup(vaultService, vault.id);

  const { passwordError, reason } = failure;
  /** The source or the backup changed: a refused password still waits for its own edit. */
  const clearReason = () => {
    if (reason !== null) onClearFailure();
  };
  const running = job?.vaultId === vault.id ? job : null;
  const blocked = !vaultConfigEditAllowed("action.import_into", vault, pipelineListStatus);
  const ready =
    !blocked && password.length > 0 && source !== null && backup !== null && passwordError === null;

  const choose = (kind: ImportIntoSource["kind"]) => {
    setPickError(null);
    const picked =
      kind === "file"
        ? createVaultService.selectImportPackageForProbe(t("vault.import.pick_file_title"))
        : createVaultService.selectImportFolder?.(t("vault.import.pick_folder_title"));
    void picked?.then(
      (answer) => {
        if (!answer) return;
        setSource({ path: answer.path, name: answer.fileName, kind });
        clearReason();
      },
      (error: unknown) => setPickError(desktopErrorI18nKey(error, "error.unexpected")),
    );
  };

  const submit = () => {
    if (!ready || source === null || backup === null) return;
    onImport(vault, { source, backup }, password);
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

  const landing = source ? importIntoLanding(source) : null;

  return (
    <Modal
      open={!asideForQuestion}
      title={t("modal.import_into.title")}
      titleIcon="add"
      contextTitle={vault.displayName}
      onClose={onClose}
      panelClassName="max-w-lg"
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
            {t("modal.import_into.running", { source: running.sourceName })}
          </p>
        </div>
      ) : (
        <fieldset disabled={blocked} className="min-w-0 space-y-4">
          {blocked ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t(requireVaultConfigEditLockedI18nKey("action.import_into"))}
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
          <SettingsField
            label={t("modal.import_into.source")}
            htmlFor={sourceId}
            disabled={blocked}
          >
            <PathField
              id={sourceId}
              value={source?.name ?? ""}
              openPath={source?.path ?? ""}
              readOnly
              placeholder={t("modal.import_into.source_none")}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" size="md" onClick={() => choose("file")}>
                {t("modal.import_into.choose_file")}
              </Button>
              {createVaultService.selectImportFolder ? (
                <Button type="button" variant="ghost" size="md" onClick={() => choose("folder")}>
                  {t("modal.import_into.choose_folder")}
                </Button>
              ) : null}
            </div>
            {pickError ? (
              <p role="alert" className="text-xs text-on-error-container">
                {t(pickError)}
              </p>
            ) : null}
            {landing ? (
              <p className="text-xs leading-relaxed text-on-surface-variant">
                {t("modal.import_into.lands", landing)}
              </p>
            ) : null}
          </SettingsField>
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
