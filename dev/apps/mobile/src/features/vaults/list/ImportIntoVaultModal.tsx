import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import {
  IMPORT_INTO_PROGRESS_COPY,
  chosenItemRows,
  requireVaultEditLockedI18nKey,
  vaultEditAllowed,
  type ImportIntoChoice,
  type VaultListItem,
  type VaultPipelineListStatus,
  type WindowFailure,
} from "@upriv/shared";
import { useImportIntoBackup, useImportIntoItems, type ImportIntoJob } from "@upriv/shared/react";
import { FieldLabel, PasswordInput, SwitchRow } from "@/components/settings";
import {
  Button,
  FooterFailure,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
} from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { chosenFolders, createPickedFolderHold } from "@/lib/pickedFolderHold";
import { usePickedFolderGrants, useVaultService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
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
 * and Back up when it ends. The window holds the grants of the folders it
 * shows until it closes. Import starts the job, which the list owns: the
 * window shows it with Stop, which keeps what got in, and the list closes the
 * window when it ends.
 * A failure brings back what was typed and chosen, with a refused password
 * marked on its field and any other reason above the buttons, and so does the
 * answer to a question about items that cannot be imported. Closed meanwhile,
 * the import keeps running.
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
  const { colors, typography } = useTheme();
  const vaultService = useVaultService();
  const grants = usePickedFolderGrants();
  const [hold] = useState(() => createPickedFolderHold(grants));
  const [password, setPassword] = useState("");
  const passwordRef = useOpeningFocus(password);
  const [backup, setBackup] = useImportIntoBackup(vaultService, vault.id);

  const { passwordError, reason } = failure;
  /** The items or the backup changed: a refused password still waits for its own edit. */
  const clearReason = () => {
    if (reason !== null) onClearFailure();
  };
  const { items, picking, pickError, add, remove } = useImportIntoItems({
    onChange: clearReason,
    onLate: (late) => chosenFolders(late).forEach(hold.drop),
  });
  // The folders shown keep their grants until the window closes.
  useEffect(() => hold.keep(chosenFolders(items)), [hold, items]);
  useEffect(() => () => hold.keep([]), [hold]);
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

  return (
    <Modal
      open={!asideForQuestion}
      title={t("modal.import_into.title")}
      titleIcon="add"
      contextTitle={vault.displayName}
      onClose={onClose}
      size="form"
      footer={
        <View style={styles.footer}>
          {reason ? <FooterFailure>{reason}</FooterFailure> : null}
          <ModalFooterActions layout="dialog">
            {running ? (
              <JobStopButton
                stoppingSince={running.stoppingSince}
                stoppable={running.progress?.stoppable ?? true}
                onStop={onStop}
              />
            ) : (
              <>
                <Button label={t("action.cancel")} variant="ghost" onPress={onClose} />
                <Button
                  label={t("modal.import_into.submit")}
                  variant="primary"
                  disabled={!ready}
                  onPress={submit}
                />
              </>
            )}
          </ModalFooterActions>
        </View>
      }
    >
      {running ? (
        <View style={styles.body}>
          <JobProgressBar
            progress={running.progress}
            startedAt={running.startedAt}
            label={t("modal.import_into.title")}
            copy={IMPORT_INTO_PROGRESS_COPY}
          />
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {t("modal.import_into.running")}
          </Text>
          <ChosenItemList items={chosenItemRows(running.items)} />
        </View>
      ) : (
        <View style={styles.body}>
          {blocked ? (
            <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
              {t(requireVaultEditLockedI18nKey("action.import_into"))}
            </Text>
          ) : null}
          <View style={styles.group}>
            <FieldLabel>{t("modal.import_into.password")}</FieldLabel>
            <PasswordInput
              ref={passwordRef}
              value={password}
              editable={!blocked}
              invalid={passwordError !== null}
              autoComplete="password"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType={ready ? "go" : "done"}
              onSubmitEditing={submit}
              onChangeText={(value) => {
                setPassword(value);
                onClearFailure();
              }}
            />
            {passwordError ? (
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {passwordError}
              </Text>
            ) : null}
          </View>
          <View style={styles.group}>
            <FieldLabel>{t("modal.import_into.source")}</FieldLabel>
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
            />
            {pickError ? (
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {t(mobileErrorI18nKey(pickError, "error.unexpected"))}
              </Text>
            ) : null}
            <ChosenItemList
              items={chosenItemRows(items)}
              disabled={blocked || picking}
              onRemove={remove}
            />
            <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
              {t("modal.import_into.lands")}
            </Text>
          </View>
          <SwitchRow
            label={t("modal.import_into.backup")}
            hint={t("modal.import_into.backup_help")}
            value={backup ?? false}
            disabled={blocked || backup === null}
            onValueChange={(next) => {
              setBackup(next);
              clearReason();
            }}
          />
        </View>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  group: { gap: spacing.sm },
  footer: { gap: spacing.sm },
});
