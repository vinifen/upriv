import { useEffect, useState } from "react";
import { Modal as RnModal, Pressable, StyleSheet, Text, View } from "react-native";
import { ImportBlockedModal } from "@/components/ImportBlockedModal";
import { Button, Checkbox, Modal, ModalFooterActions, Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  DELETE_MODE_I18N,
  deleteTargetsBody,
  fileBaseName,
  unsavedPromptBodyKey,
  unsavedPromptConfirmsAllFiles,
  unsavedPromptIsImport,
} from "@upriv/shared";
import { useOperationLimit } from "@upriv/shared/react";
import { useTheme } from "@/theme";
import type { FileManagerApi } from "../hooks/useVaultFileManager";
import { UnclaimedFilesDialog } from "./UnclaimedFilesDialog";

interface FileManagerDialogsProps {
  fm: FileManagerApi;
  promptsOpen?: boolean;
}

export function FileManagerDialogs({ fm, promptsOpen = true }: FileManagerDialogsProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const saveLimit = useOperationLimit(fm.unsavedSaving);
  const { abandonUnsavedSave } = fm;

  useEffect(() => {
    if (saveLimit.timedOut) abandonUnsavedSave();
  }, [abandonUnsavedSave, saveLimit.timedOut]);

  /** The prompt holds through a save, so the files do not change under it. */
  const cancelUnsavedPrompt = () => {
    if (!fm.unsavedSaving) fm.dispatch({ type: "set_unsaved_prompt", prompt: null });
  };
  const deleteTargets = fm.workspace.deleteTargets;
  const deleteTarget = deleteTargets.length === 1 ? deleteTargets[0]! : null;
  const unsavedPrompt = fm.workspace.unsavedPrompt;
  const isMultiFilePrompt = unsavedPromptConfirmsAllFiles(unsavedPrompt);
  const isImportInProgressPrompt = unsavedPromptIsImport(unsavedPrompt);
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const closeDelete = () => {
    setDontAskAgain(false);
    fm.dispatch({ type: "set_delete_targets", targets: [] });
  };

  const handleConfirmDelete = () => {
    const persistPref = dontAskAgain;
    setDontAskAgain(false);
    fm.confirmDelete();
    if (persistPref) fm.stopAskingBeforeDelete();
  };

  return (
    <>
      {promptsOpen && fm.links?.url ? (
        <Modal
          open
          title={t("modal.file_manager.link.title")}
          onClose={fm.links.cancel}
          panelClassName="max-w-md"
          footer={
            <ModalFooterActions layout="dialog">
              <Button
                label={t("action.cancel")}
                variant="ghost"
                size="sm"
                onPress={fm.links.cancel}
              />
              <Button
                label={t("modal.file_manager.link.open")}
                variant="primary"
                size="sm"
                onPress={fm.links.confirm}
              />
            </ModalFooterActions>
          }
        >
          <View style={{ gap: 12 }}>
            <Text style={[typography.mono, { color: colors.onSurface }]}>{fm.links.url}</Text>
            <View style={{ gap: 6 }}>
              {fm.links.warnings.map(({ reason, params }) => (
                <View key={reason} style={{ flexDirection: "row", gap: 8 }}>
                  <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>•</Text>
                  <Text style={[typography.body, { flex: 1, color: colors.onSurfaceVariant }]}>
                    {t(`modal.file_manager.link.reason.${reason}`, params)}
                  </Text>
                </View>
              ))}
            </View>
            <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
              {t("modal.file_manager.link.body")}
            </Text>
            <Pressable
              onPress={() => fm.links.setSkip((prev) => !prev)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: fm.links.skip }}
              accessibilityLabel={t("modal.file_manager.link.skip")}
            >
              <Checkbox checked={fm.links.skip} interactive={false} />
              <Text style={[typography.body, { color: colors.onSurfaceVariant, flex: 1 }]}>
                {t("modal.file_manager.link.skip")}
              </Text>
            </Pressable>
          </View>
        </Modal>
      ) : null}
      <Modal
        open={promptsOpen && deleteTargets.length > 0}
        title={t("modal.file_manager.delete.title")}
        titleIcon="trash"
        contextTitle={deleteTarget?.name}
        panelClassName="max-w-md"
        onClose={closeDelete}
        footer={
          <ModalFooterActions layout="dialog">
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={closeDelete} />
            <Button
              label={t("action.delete")}
              variant="danger"
              size="sm"
              onPress={handleConfirmDelete}
            />
          </ModalFooterActions>
        }
      >
        {deleteTargets.length > 0 ? (
          <View style={{ gap: 12 }}>
            <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
              {deleteTargetsBody(deleteTargets, t)}
            </Text>
            <Text style={typography.caption}>
              {t("modal.delete_mode.in_use", { mode: t(DELETE_MODE_I18N[fm.overwrite].title) })}
            </Text>
            <Pressable
              onPress={() => setDontAskAgain((prev) => !prev)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: dontAskAgain }}
              accessibilityLabel={t("modal.file_manager.delete.dont_ask_again")}
            >
              <Checkbox checked={dontAskAgain} interactive={false} />
              <Text style={[typography.body, { color: colors.onSurfaceVariant, flex: 1 }]}>
                {t("modal.file_manager.delete.dont_ask_again")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </Modal>

      <Modal
        open={promptsOpen && unsavedPrompt !== null}
        title={
          isImportInProgressPrompt
            ? t("modal.file_manager.import_in_progress.title")
            : t("modal.file_manager.unsaved.title")
        }
        titleIcon="file"
        panelClassName="max-w-md"
        onClose={cancelUnsavedPrompt}
        footer={
          isImportInProgressPrompt ? (
            <ModalFooterActions layout="dialog">
              <Button
                label={t("modal.file_manager.import_in_progress.close_and_cancel")}
                variant="danger"
                size="sm"
                onPress={fm.cancelImportAndDismiss}
              />
              <Button
                label={t("modal.file_manager.import_in_progress.stay")}
                variant="primary"
                size="sm"
                onPress={() => fm.dispatch({ type: "set_unsaved_prompt", prompt: null })}
              />
            </ModalFooterActions>
          ) : (
            <ModalFooterActions layout="dialog">
              <Button
                label={t("action.cancel")}
                variant="ghost"
                size="sm"
                disabled={fm.unsavedSaving}
                onPress={cancelUnsavedPrompt}
              />
              <Button
                label={
                  isMultiFilePrompt
                    ? t("modal.file_manager.unsaved.discard_all")
                    : t("modal.file_manager.unsaved.discard")
                }
                variant="danger"
                size="sm"
                disabled={fm.unsavedSaving}
                onPress={fm.confirmUnsaved}
              />
              <Button
                label={
                  isMultiFilePrompt
                    ? t("modal.file_manager.unsaved.save_all")
                    : t("modal.file_manager.unsaved.save_and_close")
                }
                variant="primary"
                size="sm"
                disabled={fm.unsavedSaving}
                onPress={fm.confirmSaveUnsaved}
              />
            </ModalFooterActions>
          )
        }
      >
        <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
          {unsavedPrompt ? t(unsavedPromptBodyKey(unsavedPrompt)) : null}
        </Text>
      </Modal>

      <Modal
        open={promptsOpen && fm.changedFile.path !== null}
        title={t("modal.file_manager.changed.title")}
        titleIcon="file"
        panelClassName="max-w-md"
        onClose={() => fm.changedFile.answer("cancel")}
        footer={
          <ModalFooterActions layout="dialog">
            <Button
              label={t("action.cancel")}
              variant="ghost"
              size="sm"
              onPress={() => fm.changedFile.answer("cancel")}
            />
            <Button
              label={t("modal.file_manager.changed.use_file")}
              variant="danger"
              size="sm"
              onPress={() => fm.changedFile.answer("use_file")}
            />
            <Button
              label={t("modal.file_manager.changed.save_draft")}
              variant="primary"
              size="sm"
              onPress={() => fm.changedFile.answer("save_draft")}
            />
          </ModalFooterActions>
        }
      >
        <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
          {fm.changedFile.path
            ? t("modal.file_manager.changed.body", { name: fileBaseName(fm.changedFile.path) })
            : null}
        </Text>
      </Modal>

      <UnclaimedFilesDialog fm={fm} open={promptsOpen} />

      <ImportBlockedModal
        {...fm.importBlocked}
        report={promptsOpen ? fm.importBlocked.report : null}
      />

      {promptsOpen || !fm.toast ? (
        <Toast toast={fm.toast} onDismiss={fm.dismissToast} bottomExtra={56} />
      ) : (
        <RnModal
          transparent
          visible
          animationType="none"
          statusBarTranslucent
          onRequestClose={fm.dismissToast}
        >
          <View pointerEvents="box-none" style={styles.toastHost}>
            <Toast toast={fm.toast} onDismiss={fm.dismissToast} bottomExtra={56} />
          </View>
        </RnModal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  toastHost: {
    flex: 1,
  },
});
