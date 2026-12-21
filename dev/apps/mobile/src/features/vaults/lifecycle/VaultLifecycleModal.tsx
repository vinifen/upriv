import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import {
  kdfCostLabel,
  lifecycleBusyLabelKey,
  offersVaultRebuild,
  requireVaultErrorI18nKey,
  storageModeIsPlaintext,
  unlockFolderLine,
  VAULT_ERROR_CODES,
  type ErrorMessage,
  type UnlockedDestination,
  type VaultListItem,
  type VaultRowWork,
} from "@upriv/shared";
import { useUnlockedDestination } from "@upriv/shared/react";
import { rpcVaultUnlockedDestination } from "@/lib/rpc";
import { useVaultLifecycleService } from "@/platform/services";
import { useTranslation } from "@/i18n";
import { Button, JobStepLine, JobStopButton, Modal, ModalFooterActions } from "@/components/ui";
import { UnlockedFolderLineView } from "@/components/settings";
import { FieldLabel, PasswordInput } from "@/components/settings/settingsFields";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface VaultLifecycleModalProps {
  vault: VaultListItem | null;
  open: boolean;
  submitting?: boolean;
  pipelineStep?: number;
  /** The open in flight for this vault: its clock and its Stop. */
  work?: VaultRowWork | null;
  /** Why the last try failed; a lack of RAM names its sizes. */
  verifyError?: ErrorMessage | null;
  /** Reopen an in-flight unlock with the password already entered. */
  initialPassword?: string;
  /**
   * Where the files will appear, when the step before the window looked it
   * up. Without it the window looks it up itself and fills the line in.
   */
  destination?: UnlockedDestination | null;
  onClose: () => void;
  onConfirm: (password: string) => void;
  onStop: () => void;
  /**
   * The unlock found the vault's index or header lost: rebuild it with the
   * password typed. The vault list runs the rebuild, so the window closes.
   */
  onRebuild: (password: string) => void;
}

/**
 * Unlock password dialog. Lock starts the close without a dialog. When the
 * vault's index or header is lost, the dialog offers the rebuild from the
 * vault's own data. A password change that did not finish asks for the new
 * password. Before the password a plain-text vault names the folder its
 * files will be written to; a phone mounts no encrypted vault's folder, so
 * an encrypted vault has no line. Then the unlock effort its header states,
 * which sets how long the unlock takes.
 */
export function VaultLifecycleModal(props: VaultLifecycleModalProps) {
  if (!props.open || !props.vault) return null;
  return <UnlockDialog key={props.vault.id} {...props} vault={props.vault} />;
}

// A failed try keeps the field editable. Closing or switching vaults unmounts it.
function UnlockDialog({
  vault,
  submitting = false,
  pipelineStep = 0,
  work = null,
  verifyError = null,
  initialPassword,
  destination = null,
  onClose,
  onConfirm,
  onStop,
  onRebuild,
}: VaultLifecycleModalProps & { vault: VaultListItem }) {
  const { t, locale } = useTranslation();
  const { colors, typography } = useTheme();
  const lifecycleService = useVaultLifecycleService();
  const [password, setPassword] = useState(initialPassword ?? "");
  const [error, setError] = useState<string | null>(null);
  const passwordRef = useRef<TextInput>(null);
  const mode = vault.storageMode ?? "encrypted";
  const lookedUp = useUnlockedDestination(
    rpcVaultUnlockedDestination,
    vault.id,
    mode,
    destination === null && storageModeIsPlaintext(mode),
  );
  const folderAnswer = destination ?? lookedUp.answer;

  useEffect(() => {
    if (!verifyError) return;
    setError(t(verifyError.key, verifyError.params));
  }, [t, verifyError]);

  useEffect(() => {
    // Android shows the dialog with FLAG_NOT_FOCUSABLE and clears that flag
    // only after Dialog.show() returns. autoFocus lands in that window, so
    // the field looks focused and the keyboard never opens.
    const id = setTimeout(() => passwordRef.current?.focus(), 100);
    return () => clearTimeout(id);
  }, []);

  const handleConfirm = () => {
    if (!lifecycleService.validateLifecyclePassword(password)) {
      setError(t(requireVaultErrorI18nKey(VAULT_ERROR_CODES.WRONG_PASSWORD)));
      return;
    }
    setError(null);
    onConfirm(password);
  };

  const canSubmit = !submitting && lifecycleService.validateLifecyclePassword(password);
  // Shown for the password that found the index or header lost; editing it hides the offer.
  const rebuildOffered =
    !submitting && error !== null && offersVaultRebuild(verifyError?.key ?? null);
  const headerLost =
    verifyError?.key === requireVaultErrorI18nKey(VAULT_ERROR_CODES.HEADER_UNREADABLE);
  const busyKey = lifecycleBusyLabelKey("unlock", pipelineStep);

  return (
    <Modal
      open
      title={t("unlock.title")}
      titleIcon="lock-open"
      contextTitle={vault.displayName}
      onClose={onClose}
      panelClassName="max-w-md"
      dismissible
      footer={
        <ModalFooterActions layout="dialog">
          {submitting && work?.stop ? (
            <JobStopButton
              stoppingSince={work.stoppingSince}
              stoppable={work.stop !== "final"}
              onStop={onStop}
            />
          ) : rebuildOffered ? (
            <Button
              label={t("unlock.rebuild")}
              variant="primary"
              onPress={() => onRebuild(password)}
            />
          ) : (
            <Button
              label={t("unlock.submit")}
              variant="primary"
              disabled={!canSubmit}
              onPress={handleConfirm}
            />
          )}
        </ModalFooterActions>
      }
    >
      {vault.passwordChange === "pending" && error === null ? (
        <Text style={[typography.body, { color: colors.onSurface }]}>
          {t("unlock.password_change_pending")}
        </Text>
      ) : null}
      <UnlockedFolderLineView
        checking={destination === null && lookedUp.checking}
        line={folderAnswer ? unlockFolderLine(folderAnswer, mode) : null}
        checkingKey="unlock.folder.checking"
      />
      {vault.kdf ? (
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
          {t("unlock.effort", { effort: kdfCostLabel(vault.kdf, locale, t) })}
        </Text>
      ) : null}
      <View style={styles.passwordField}>
        <FieldLabel>{t("unlock.password")}</FieldLabel>
        <PasswordInput
          ref={passwordRef}
          value={password}
          onChangeText={(value) => {
            setPassword(value);
            setError(null);
          }}
          showSoftInputOnFocus
          onSubmitEditing={() => {
            if (canSubmit) handleConfirm();
          }}
        />
      </View>

      {error ? (
        <Text style={[typography.body, { color: colors.onErrorContainer }]}>{error}</Text>
      ) : null}
      {rebuildOffered ? (
        <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
          {t(headerLost ? "unlock.rebuild_header_help" : "unlock.rebuild_help")}
        </Text>
      ) : null}

      {/* Stop counts its own wait; the line shows the step until then. */}
      {submitting && work?.stop !== "stopping" ? (
        <JobStepLine text={t(busyKey)} startedAt={work?.startedAt ?? null} />
      ) : null}
    </Modal>
  );
}

const styles = StyleSheet.create({
  passwordField: { gap: spacing.sm },
});
