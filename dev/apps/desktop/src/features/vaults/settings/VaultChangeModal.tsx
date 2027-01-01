import { useEffect, useId, useMemo } from "react";
import {
  PASSWORD_WEAKNESS_I18N_KEYS,
  VAULT_SETTINGS_MENU_ICON,
  jobStepCopy,
  resolveVaultListStatus,
  vaultEditAllowed,
  vaultPublicText,
  vaultSettingsAreaTitleKey,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import {
  useCloseQuestion,
  usePasswordWeakness,
  useSecondPress,
  useVaultChangeScreens,
  useVaultSettingsRead,
  type UseVaultChangeScreensOptions,
} from "@upriv/shared/react";
import {
  SettingsField,
  VaultChangeKdfFields,
  VaultChangePasswordFields,
  VaultChangeStorageFields,
} from "@/components/settings";
import {
  Button,
  ContentSkeleton,
  JobProgressBar,
  JobStopButton,
  Modal,
  PasswordInput,
  WindowFooter,
} from "@/components/ui";
import { useRevealWhen } from "@/hooks/useRevealWhen";
import { useTranslation } from "@/i18n";
import { onEnterPress } from "@/lib/enterPress";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useVaultService } from "@/platform/services";
import { VaultSettingsLoadView } from "./VaultSettingsLoadView";

interface VaultChangeModalProps extends Pick<
  UseVaultChangeScreensOptions,
  "area" | "passwordChange" | "kdfChange" | "storageChange"
> {
  vault: VaultListItem | null;
  pipeline: VaultPipelineListStatus;
  onClose: () => void;
  /** List toast. */
  onNotice: (message: string) => void;
}

/**
 * The screens of a vault's settings whose change takes its password: Change
 * password (or Finish), Unlock effort, and Storage. Each asks for a second
 * press, and its progress takes the screen's place; once the change ends, the
 * list closes the window.
 */
export function VaultChangeModal({
  vault,
  area,
  pipeline,
  passwordChange,
  kdfChange,
  storageChange,
  onClose,
  onNotice,
}: VaultChangeModalProps) {
  const { t } = useTranslation();
  const vaultId = vault?.id ?? null;
  const read = useVaultSettingsRead(useVaultService(), area === "storage" ? vaultId : null);
  const confirmation = useSecondPress(true);
  const screens = useVaultChangeScreens({
    vaultId,
    area,
    vaultListStatus: vault ? resolveVaultListStatus(vault, pipeline) : "closed",
    // The list row already read `header/vault.header`; unknown is not the default.
    kdf: vault?.kdf,
    storage: read.settings?.storage ?? null,
    passwordChangeUnfinished: vault?.passwordChange === "unfinished",
    passwordChange,
    kdfChange,
    storageChange,
    t,
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
    notice: onNotice,
    dismissConfirm: () => dismiss(),
  });
  const { active: screen, password, kdf, storage } = screens;
  /** The change this screen started, while it runs. */
  const job = screen?.job ?? null;
  const question = useCloseQuestion({
    dirty: screen?.dirty ?? false,
    // A change running here goes on after the window closes.
    saving: job !== null,
    onClose,
    onDiscard: screen?.reset,
  });
  const { armed, disarm } = confirmation;
  const dismiss = () => {
    disarm();
    question.keepEditing();
  };
  useEffect(disarm, [area, vaultId, disarm]);

  /** A change starting here brings its progress into view. */
  const progressRef = useRevealWhen<HTMLDivElement>(job !== null);
  const finishPasswordId = useId();
  const vaultText = useMemo(
    () => vaultPublicText({ displayName: vault?.displayName ?? "" }),
    [vault?.displayName],
  );
  const weakness = usePasswordWeakness(
    password.fields.newPassword,
    vaultText,
    password.fields.currentPassword,
  );

  if (!vault || !area || !screen) return null;

  const title = t(vaultSettingsAreaTitleKey(area));
  const blocked = !vaultEditAllowed("action.change_password", vault, pipeline);
  /** Finish also runs on the recovery row an unfinished change makes. */
  const finishBlocked = !vaultEditAllowed("action.finish_password_change", vault, pipeline);
  /** What the confirmation warns of: a new password that is easy to guess, or a lower effort. */
  const riskKey =
    area === "password" && weakness ? PASSWORD_WEAKNESS_I18N_KEYS[weakness] : screen.riskKey;

  const requestClose = () => {
    if (armed) disarm();
    else question.requestClose();
  };
  /** The footer's main button, and Enter in a screen's last field. */
  const submit = () => {
    if (!screen.canSubmit) return;
    question.keepEditing();
    confirmation.press(screen.submit);
  };

  const progress = job && (
    <div ref={progressRef} className="space-y-1.5">
      <JobProgressBar
        progress={job.progress}
        startedAt={job.startedAt}
        label={title}
        copy={jobStepCopy(job.progress, "job.step.unlocking")}
        stages={screen.progressStages}
      />
      {area === "kdf" && job.progress?.step === "updating_key_copies" ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("vault.change_kdf.key_copies_running")}
        </p>
      ) : null}
    </div>
  );

  const finishForm = () => (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("vault.change_password.unfinished")}
      </p>
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("vault.change_password.finish_help")}
      </p>
      <SettingsField
        label={t("vault.change_password.finish_password")}
        htmlFor={finishPasswordId}
        disabled={finishBlocked}
      >
        <PasswordInput
          id={finishPasswordId}
          value={password.finishPassword}
          autoFocus
          disabled={finishBlocked}
          aria-invalid={password.passwordFieldError ? true : undefined}
          onChange={(event) => password.editFinishPassword(event.target.value)}
          onKeyDown={onEnterPress(submit)}
          autoComplete="current-password"
        />
        {password.passwordFieldError ? (
          <p role="alert" className="text-xs text-on-error-container">
            {password.passwordFieldError}
          </p>
        ) : null}
      </SettingsField>
      {password.formError ? (
        <p className="text-xs text-on-error-container">{password.formError}</p>
      ) : null}
    </div>
  );

  const passwordForm = () => (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("modal.vault_settings.change_password_help")}
      </p>
      <p className="text-sm font-medium text-on-error-container">{t("warning.password_loss")}</p>
      <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-on-surface-variant">
        <li>{t("vault.change_password.stop_note")}</li>
        <li>{t("vault.change_password.crash_note")}</li>
        <li>{t("vault.change_password.unreadable_note")}</li>
        <li>{t("warning.password_change_backups")}</li>
      </ul>
      <VaultChangePasswordFields
        key={vault.id}
        fields={password.fields}
        weakness={weakness}
        vaultText={vaultText}
        backUpFirst={password.backUpFirst}
        onBackUpFirstChange={password.setBackUpFirst}
        blocked={blocked}
        passwordFieldError={password.passwordFieldError}
        onChange={password.edit}
        error={password.formError}
        onEnter={submit}
      />
    </div>
  );

  const form = () => {
    switch (area) {
      case "password":
        return password.mode === "finish" ? finishForm() : passwordForm();
      case "kdf":
        return kdf.fields && kdf.current !== undefined ? (
          <VaultChangeKdfFields
            current={kdf.current}
            blocked={blocked}
            fields={kdf.fields}
            riskKey={kdf.riskKey}
            passwordFieldError={kdf.passwordFieldError}
            onChange={kdf.edit}
            error={kdf.formError}
            onEnter={submit}
          />
        ) : (
          // The list row has not read the header's cost yet.
          <ContentSkeleton label={t("modal.info.loading")} />
        );
      case "storage":
        return storage.fields && storage.current ? (
          <VaultChangeStorageFields
            vaultId={vault.id}
            current={storage.current}
            blocked={blocked}
            fields={storage.fields}
            passwordFieldError={storage.passwordFieldError}
            onChange={storage.edit}
            error={storage.formError}
            onEnter={submit}
          />
        ) : (
          <VaultSettingsLoadView load={read} />
        );
    }
  };

  return (
    <Modal
      open
      title={title}
      titleIcon={VAULT_SETTINGS_MENU_ICON[area]}
      contextTitle={vault.displayName}
      onClose={requestClose}
      panelClassName="max-w-3xl"
      footer={
        <WindowFooter
          question={question}
          line={
            armed ? (
              <>
                <p className="text-on-surface-variant">{t(screen.confirmKey)}</p>
                {riskKey ? <p className="text-on-error-container">{t(riskKey)}</p> : null}
              </>
            ) : null
          }
        >
          {job ? (
            <JobStopButton
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={screen.stop}
            />
          ) : (
            <>
              <Button
                // As an armed Stop: red, and it says what the next press does.
                variant={armed ? "danger" : "primary"}
                disabled={!screen.canSubmit}
                onClick={submit}
              >
                {t(armed ? screen.confirmLabelKey : screen.labelKey)}
              </Button>
              {armed ? (
                <Button variant="ghost" onClick={disarm}>
                  {t("action.cancel")}
                </Button>
              ) : null}
            </>
          )}
        </WindowFooter>
      }
    >
      <div onPointerDown={dismiss}>{progress ?? form()}</div>
    </Modal>
  );
}
