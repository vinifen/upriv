import { useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import {
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  VAULT_DELETE_HOLD_I18N_KEY,
  VAULT_SETTINGS_MENU_ICON,
  confirmsVaultId,
  isVaultDeleteUnfinished,
  jobStepCopy,
  vaultDeleteHold,
  type DeleteMode,
  type VaultDeleteRequest,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import type { DeleteQueueView } from "@upriv/shared/react";
import { DeleteModeChoice, FieldLabel, SwitchRow, ThemedInput } from "@/components/settings";
import { Button, JobProgressBar, Modal, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useVaultService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

/** Below it (a phone on its side) the ID field beside the buttons would hide the choices. */
const LOW_SCREEN_HEIGHT = 480;

interface VaultDeleteModalProps {
  /** The vault whose window is open; `null` keeps the window closed. */
  vault: VaultListItem | null;
  pipelineListStatus: VaultPipelineListStatus;
  /** The delete queue, which the list owns. */
  queue: DeleteQueueView;
  onClose: () => void;
  /** Put the delete in the queue, or Continue one that did not finish. False when the queue refuses it. */
  onDelete: (vaultId: string, request: VaultDeleteRequest) => boolean;
  /** Take a waiting delete out of the queue. */
  onCancel: (id: string) => void;
}

/**
 * The Delete vault window, opened from the row's Settings menu. Each opening
 * starts with nothing typed, the vault's Overwriting mode, and the outside
 * backups kept.
 */
export function VaultDeleteModal({ vault, ...props }: VaultDeleteModalProps) {
  if (!vault) return null;
  return <VaultDeleteWindow key={vault.id} vault={vault} {...props} />;
}

/**
 * What a delete removes, how (the vault's Overwriting mode wears In use), and
 * the outside-backups switch, disabled with a line while the vault keeps no
 * backups outside the data folder. The vault ID to type sits with the buttons,
 * in sight, and on a low screen after the choices, which scroll. A delete
 * waiting its turn says so, with Cancel. While it runs, its step, bar, and
 * elapsed time take their place: it goes on when the window closes, and Delete
 * now in More options ends it early. One that did not finish offers Continue,
 * in the mode it began with.
 */
function VaultDeleteWindow({
  vault,
  pipelineListStatus,
  queue,
  onClose,
  onDelete,
  onCancel,
}: Omit<VaultDeleteModalProps, "vault"> & { vault: VaultListItem }) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const vaultService = useVaultService();
  const lowScreen = useWindowDimensions().height < LOW_SCREEN_HEIGHT;
  const [confirm, setConfirm] = useState("");
  const inUse = vault.overwrite ?? DEFAULT_DELETE_MODE;
  const [mode, setMode] = useState<DeleteMode>(inUse);
  const [removeOutsideBackups, setRemoveOutsideBackups] = useState(false);
  const hasOutsideBackups = vault.outsideBackups === true;

  const running =
    queue.running?.kind === "vault" && queue.running.vaultId === vault.id ? queue.running : null;
  const waiting =
    queue.waiting.find((item) => item.kind === "vault" && item.vaultId === vault.id) ?? null;
  const unfinished = isVaultDeleteUnfinished(vault, pipelineListStatus);
  const recordedMode = vault.deleteMode ?? DEFAULT_DELETE_MODE;
  // A delete in the queue reads as `deleting` too: the hold is for the form only.
  const hold = running || waiting || unfinished ? null : vaultDeleteHold(vault, pipelineListStatus);
  const canSubmit =
    vaultService.canDeleteVault &&
    (unfinished || (hold === null && confirmsVaultId(confirm, vault.id)));

  const submit = () => {
    if (!canSubmit) return;
    // Continue goes on with the mode and the choice the delete began with.
    const request: VaultDeleteRequest = unfinished
      ? { mode: recordedMode, outsideBackups: false }
      : { mode, outsideBackups: hasOutsideBackups && removeOutsideBackups };
    if (onDelete(vault.id, request)) setConfirm("");
  };

  const muted = [typography.body, { color: colors.onSurfaceVariant }];
  const note = [typography.caption, { color: colors.onSurfaceVariant }];

  const idField = (
    <View style={styles.confirm}>
      <FieldLabel disabled={hold !== null}>{t("modal.delete_vault.confirm")}</FieldLabel>
      <Text style={typography.mono}>{vault.id}</Text>
      <ThemedInput
        value={confirm}
        onChangeText={setConfirm}
        onSubmitEditing={submit}
        accessibilityLabel={t("modal.delete_vault.confirm")}
        disabled={hold !== null}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        spellCheck={false}
        mono
      />
    </View>
  );

  const footer = running ? undefined : waiting ? (
    <ModalFooterActions layout="dialog">
      <Button
        label={t("action.cancel")}
        variant="secondary"
        size="md"
        onPress={() => onCancel(waiting.id)}
      />
    </ModalFooterActions>
  ) : (
    <>
      {unfinished || lowScreen ? null : idField}
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="md" onPress={onClose} />
        <Button
          label={t(unfinished ? "action.continue_delete" : "modal.delete_vault.submit")}
          variant="danger"
          size="md"
          disabled={!canSubmit}
          onPress={submit}
        />
      </ModalFooterActions>
    </>
  );

  return (
    <Modal
      open
      title={t("modal.delete_vault.title")}
      titleIcon={VAULT_SETTINGS_MENU_ICON.delete}
      contextTitle={vault.displayName}
      size="form"
      onClose={onClose}
      footer={footer}
    >
      {running ? (
        <View style={styles.body}>
          <JobProgressBar
            progress={running.progress}
            startedAt={running.startedAt}
            label={t("modal.delete_vault.title")}
            copy={jobStepCopy(running.progress, DELETE_MODE_I18N[running.mode].step)}
          />
          <Text style={note}>{t("modal.delete_vault.running")}</Text>
          {queue.deleteNowOffered ? (
            <Text style={note}>{t("modal.delete_vault.running_delete_now")}</Text>
          ) : null}
        </View>
      ) : waiting ? (
        <View style={styles.body}>
          <JobProgressBar
            progress={null}
            startedAt={null}
            label={t("modal.delete_vault.title")}
            copy={jobStepCopy(null, DELETE_MODE_I18N[waiting.mode].step)}
          />
          <Text style={note}>{t("modal.delete.queued_note")}</Text>
        </View>
      ) : unfinished ? (
        <Text style={muted}>
          {t("modal.delete_vault.unfinished", { mode: t(DELETE_MODE_I18N[recordedMode].title) })}
        </Text>
      ) : (
        <View style={styles.body}>
          <Text style={muted}>{t("modal.delete_vault.help")}</Text>
          {hold ? <Text style={muted}>{t(VAULT_DELETE_HOLD_I18N_KEY[hold])}</Text> : null}
          <DeleteModeChoice value={mode} onChange={setMode} disabled={hold !== null} />
          <SwitchRow
            label={t("modal.delete_vault.outside_backups")}
            hint={t(
              hasOutsideBackups
                ? "modal.delete_vault.outside_backups_help"
                : "modal.delete_vault.outside_backups_none",
            )}
            value={hasOutsideBackups && removeOutsideBackups}
            onValueChange={setRemoveOutsideBackups}
            disabled={hold !== null || !hasOutsideBackups}
          />
          {lowScreen ? idField : null}
        </View>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  confirm: { gap: spacing.xs },
});
