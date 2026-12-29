import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  IMPORT_INTO_PROGRESS_COPY,
  importIntoLanding,
  requireVaultConfigEditLockedI18nKey,
  vaultConfigEditAllowed,
  type ImportIntoChoice,
  type ImportIntoSource,
  type VaultListItem,
  type VaultPipelineListStatus,
  type WindowFailure,
} from "@upriv/shared";
import { useImportIntoBackup, type ImportIntoJob } from "@upriv/shared/react";
import { PathField } from "@/components/PathField";
import { FieldLabel, PasswordInput, SwitchRow } from "@/components/settings";
import {
  Button,
  FooterFailure,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
} from "@/components/ui";
import { pickImportFolderGrant } from "@/features/vaults/file-manager/lib/osFileImport";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { createPickedFolderHold } from "@/lib/pickedFolderHold";
import { usePickedFolderGrants, useVaultService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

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
 * The vault's password, above the choice, the folder to import (a picked
 * storage-access folder: a phone imports a folder), where it lands, and Back
 * up when it ends. The window holds the grant of the folder it shows until it
 * closes. Import starts the job, which the list owns: the window shows it with
 * Stop, which keeps what got in, and the list closes the window when it ends.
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
  const [source, setSource] = useState<ImportIntoSource | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickFailed, setPickFailed] = useState(false);
  const [backup, setBackup] = useImportIntoBackup(vaultService, vault.id);
  const mounted = useRef(true);

  // The folder shown keeps its grant until the window closes.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      hold.clear();
    };
  }, [hold]);
  useEffect(() => {
    if (source) hold.pick(source.path);
  }, [hold, source]);

  const { passwordError, reason } = failure;
  /** The source or the backup changed: a refused password still waits for its own edit. */
  const clearReason = () => {
    if (reason !== null) onClearFailure();
  };
  const running = job?.vaultId === vault.id ? job : null;
  const blocked = !vaultConfigEditAllowed("action.import_into", vault, pipelineListStatus);
  const ready =
    !blocked &&
    !picking &&
    password.length > 0 &&
    source !== null &&
    backup !== null &&
    passwordError === null;

  const chooseFolder = () => {
    if (picking) return;
    setPicking(true);
    setPickFailed(false);
    void pickImportFolderGrant()
      .then((grant) => {
        if (!grant) return;
        // A pick that answers after the window closed is not kept.
        if (!mounted.current) {
          hold.drop(grant.directoryUri);
          return;
        }
        setSource({
          path: grant.directoryUri,
          name: grant.folderName,
          kind: "folder",
          namedByPicker: true,
        });
        clearReason();
      })
      .catch(() => {
        if (mounted.current) setPickFailed(true);
      })
      .finally(() => {
        if (mounted.current) setPicking(false);
      });
  };

  const submit = () => {
    if (!ready || source === null || backup === null) return;
    onImport(vault, { source, backup }, password);
  };

  const landing = source ? importIntoLanding(source) : null;

  return (
    <Modal
      open={!asideForQuestion}
      title={t("modal.import_into.title")}
      titleIcon="add"
      contextTitle={vault.displayName}
      onClose={onClose}
      panelClassName="max-w-lg"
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
            {t("modal.import_into.running", { source: running.sourceName })}
          </Text>
        </View>
      ) : (
        <View style={styles.body}>
          {blocked ? (
            <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
              {t(requireVaultConfigEditLockedI18nKey("action.import_into"))}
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
            <PathField
              value={source?.name ?? ""}
              openPath={source?.path ?? ""}
              editable={false}
              placeholder={t("modal.import_into.source_none")}
            />
            <Button
              size="sm"
              variant="ghost"
              label={t("modal.import_into.choose_folder")}
              disabled={blocked || picking}
              busy={picking}
              onPress={chooseFolder}
            />
            {pickFailed ? (
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {t("error.unexpected")}
              </Text>
            ) : null}
            {landing ? (
              <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
                {t("modal.import_into.lands", landing)}
              </Text>
            ) : null}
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
