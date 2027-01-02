import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  besideFolder,
  holdsTooNew,
  plainFolderClassI18nKey,
  plainHeldGroups,
  plainPlaceProblem,
  type AppUnlockedChoice,
  type DeviceGroups,
  type PlainFolderClass,
  type PlainPlaceChoice,
  type RowProblem,
  type VaultUnlockedChoice,
  rowProblemText,
} from "@upriv/shared";
import {
  hereDevice,
  useDataFolderPath,
  useDeviceInfo,
  type PlainFolderWatch,
} from "@upriv/shared/react";
import { Button, Checkbox, Modal, ModalFooterActions } from "@/components/ui";
import { PathField } from "@/components/PathField";
import { PolicyRadioOption } from "@/components/settings";
import { shownPath } from "@/components/folder-list";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useDeviceService, useTooNew, useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface PlainPlaceModalProps {
  open: boolean;
  vaultName: string;
  /** The app's unlocked folders can change only while no vault is open. */
  appChoices: boolean;
  /** The app's unlocked folders, which a folder picked for the app's list may not repeat. */
  appUnlocked: DeviceGroups<AppUnlockedChoice>;
  /** The vault's own unlocked folders; `null` while they load. */
  vaultUnlocked: DeviceGroups<VaultUnlockedChoice> | null;
  submitting: boolean;
  onClose: () => void;
  onContinue: (choice: PlainPlaceChoice, path: string) => void;
}

/**
 * "Where should the files go?" before the password, when this phone has no
 * unlocked folder chosen for a plain-text vault: Beside the data folder, a
 * folder added to the app's list, or one added to this vault's own list.
 * Folders are picked, for their grants. A picked folder is checked at once
 * by the rules of the row it becomes (a folder already in that list, one
 * inside a `.upriv`); Continue waits until it passes, then saves it as that
 * list's choice on this phone. The unlock window that follows names the
 * folder, and warns when its drive is removable, network, or cloud.
 */
export function PlainPlaceModal({
  open,
  vaultName,
  appChoices: editable,
  appUnlocked,
  vaultUnlocked,
  submitting,
  onClose,
  onContinue,
}: PlainPlaceModalProps) {
  const settingsTooNew = holdsTooNew(useTooNew(), "app_settings");
  const appChoices = editable && !settingsTooNew;
  const { t, locale } = useTranslation();
  const { typography, colors } = useTheme();
  const dataFolderService = useDataFolderService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const [choice, setChoice] = useState<PlainPlaceChoice | null>(null);
  const [appPath, setAppPath] = useState("");
  const [vaultPath, setVaultPath] = useState("");
  const [pickError, setPickError] = useState<string | null>(null);
  const dataFolder = useDataFolderPath(dataFolderService, locale, open);
  const besidePath = here && dataFolder ? besideFolder(here.system, dataFolder) : null;

  useEffect(() => {
    if (open) return;
    setChoice(null);
    setAppPath("");
    setVaultPath("");
    setPickError(null);
  }, [open]);

  // The first option starts chosen. With the app's folders locked, only this
  // vault's own list is left.
  useEffect(() => {
    if (!open) return;
    setChoice((current) => (appChoices ? (current ?? "beside_data_folder") : "vault_folder"));
  }, [open, appChoices]);

  /**
   * What the row a folder choice adds gets wrong; `undefined` while the
   * vault's list still loads. A phone's data folder is a tree address that no
   * picked folder repeats, so only the list's own rows count.
   */
  const ruleProblem = (
    folderChoice: "app_folder" | "vault_folder",
    path: string,
  ): RowProblem | null | undefined => {
    if (!path.trim()) return "empty";
    if (!here || (folderChoice === "vault_folder" && !vaultUnlocked)) return undefined;
    return plainPlaceProblem({
      choice: folderChoice,
      path,
      here,
      appUnlocked,
      vaultUnlocked: vaultUnlocked ?? {},
      dataFolder: null,
    });
  };
  const appRule = ruleProblem("app_folder", appPath);
  const vaultRule = ruleProblem("vault_folder", vaultPath);

  // A chosen option that still lacks its folder, or whose folder the list
  // refuses, carries the attention border and holds Continue; choosing it
  // opens nothing. Still loading holds Continue with no border.
  const refused = (rule: RowProblem | null | undefined) => rule !== null && rule !== undefined;
  const canContinue =
    (appChoices && choice === "beside_data_folder") ||
    (appChoices && choice === "app_folder" && appRule === null) ||
    (choice === "vault_folder" && vaultRule === null);
  const ruleLine = (rule: RowProblem | null | undefined) =>
    rule && rule !== "empty" ? rowProblemText(rule, "unlocked_folder", t) : null;

  const pickInto = (apply: (path: string) => void) => {
    void (async () => {
      setPickError(null);
      try {
        const picked = await dataFolderService.pickFolder(
          null,
          t("modal.app_settings.action.choose_folder"),
        );
        if (picked?.trim()) apply(picked.trim());
      } catch (error) {
        setPickError(t(mobileErrorI18nKey(error, "error.unexpected")));
      }
    })();
  };

  return (
    <Modal
      open={open}
      title={t("plain.place.title")}
      titleIcon="folder"
      size="form"
      contextTitle={vaultName}
      onClose={() => {
        if (!submitting) onClose();
      }}
      dismissible={!submitting}
      footer={
        <ModalFooterActions layout="dialog">
          <Button
            label={t("action.cancel")}
            variant="ghost"
            size="sm"
            disabled={submitting}
            onPress={onClose}
          />
          <Button
            label={t("action.continue")}
            variant="primary"
            size="sm"
            disabled={submitting || !canContinue || !choice}
            onPress={() => {
              if (!choice || !canContinue) return;
              const path =
                choice === "app_folder" ? appPath : choice === "vault_folder" ? vaultPath : "";
              onContinue(choice, path.trim());
            }}
          />
        </ModalFooterActions>
      }
    >
      <View style={styles.stack}>
        <Text style={typography.bodyMuted}>{t("plain.place.body")}</Text>
        <View style={styles.actions}>
          {!appChoices ? (
            <Text style={typography.bodyMuted}>
              {t(settingsTooNew ? "modal.app_settings.too_new" : "plain.place.app_locked")}
            </Text>
          ) : null}
          <PolicyRadioOption
            value="beside_data_folder"
            checked={choice === "beside_data_folder"}
            title={t("plain.place.beside")}
            badge="default"
            description={t("plain.place.beside_desc")}
            disabled={submitting || !appChoices}
            onSelect={() => setChoice("beside_data_folder")}
            footer={
              <PathField
                value={besidePath ? shownPath(besidePath) : ""}
                openPath={besidePath}
                editable={false}
              />
            }
          />
          <PolicyRadioOption
            value="app_folder"
            checked={choice === "app_folder"}
            attention={refused(appRule)}
            title={t("plain.place.app_folder")}
            description={t("plain.place.app_folder_desc")}
            disabled={submitting || !appChoices}
            onSelect={() => setChoice("app_folder")}
            footer={
              <PlacePathPicker
                value={appPath}
                problem={ruleLine(appRule)}
                disabled={submitting}
                onPick={() => pickInto(setAppPath)}
              />
            }
          />
          <PolicyRadioOption
            value="vault_folder"
            checked={choice === "vault_folder"}
            attention={refused(vaultRule)}
            title={t("plain.place.vault_folder")}
            description={t("plain.place.vault_folder_desc")}
            disabled={submitting}
            onSelect={() => setChoice("vault_folder")}
            footer={
              <PlacePathPicker
                value={vaultPath}
                problem={ruleLine(vaultRule)}
                disabled={submitting}
                onPick={() => pickInto(setVaultPath)}
              />
            }
          />
          {pickError ? (
            <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
              {pickError}
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

/** A picked folder, shown by its name: a phone folder is a grant, never a typed path. */
function PlacePathPicker({
  value,
  problem,
  disabled,
  onPick,
}: {
  value: string;
  /** Why the list refuses this folder, under it. */
  problem: string | null;
  disabled: boolean;
  onPick: () => void;
}) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  return (
    <View style={styles.pathEditor}>
      <PathField
        value={shownPath(value)}
        editable={false}
        placeholder={t("vault.create.action.choose_folder")}
      />
      <Button
        size="sm"
        variant="ghost"
        label={t("modal.app_settings.action.choose_folder")}
        disabled={disabled}
        onPress={onPick}
      />
      {problem ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {problem}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Files that went missing, empty, or shorter in an open plain-text vault's
 * folder: the vault keeps them until the person decides.
 */
export function PlainHeldModal({ watch }: { watch: PlainFolderWatch }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { question, apply, restore, close } = watch;
  const submitting = question?.submitting ?? false;
  const groups = question ? plainHeldGroups(question) : [];
  return (
    <Modal
      open={question !== null}
      title={t("plain.held.title")}
      titleIcon="folder"
      size="form"
      contextTitle={question?.vaultName}
      onClose={close}
      footer={
        <ModalFooterActions layout="dialog">
          <Button
            label={t("plain.held.apply")}
            variant="danger"
            size="sm"
            disabled={submitting}
            onPress={apply}
          />
          <Button
            label={t("plain.held.restore")}
            variant="primary"
            size="sm"
            disabled={submitting}
            onPress={restore}
          />
        </ModalFooterActions>
      }
    >
      <View style={styles.held}>
        <Text style={typography.bodyMuted}>
          {t("plain.held.body", { name: question?.vaultName ?? "" })}
        </Text>
        {groups.map(({ kind, title, paths, more }) => (
          <View key={kind} style={styles.heldGroup}>
            <Text style={[typography.body, { color: colors.onSurface }]}>
              {t(title.key, title.params)}
            </Text>
            {paths.map((path) => (
              <Text key={path} style={typography.caption}>
                {path}
              </Text>
            ))}
            {more ? <Text style={typography.caption}>{t(more.key, more.params)}</Text> : null}
          </View>
        ))}
        <Text style={typography.caption}>{t("plain.held.restore_hint")}</Text>
        {question && question.error !== null ? (
          <Text
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.onErrorContainer }]}
          >
            {t(mobileErrorI18nKey(question.error, "error.unexpected"))}
          </Text>
        ) : null}
      </View>
    </Modal>
  );
}

interface PlainUnlockedConfirmModalProps {
  open: boolean;
  vaultName: string;
  path: string;
  folderClass: PlainFolderClass | null;
  submitting: boolean;
  onApprove: (dontAskAgain: boolean) => void;
  onReject: () => void;
}

export function PlainUnlockedConfirmModal({
  open,
  vaultName,
  path,
  folderClass,
  submitting,
  onApprove,
  onReject,
}: PlainUnlockedConfirmModalProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const [dontAskAgain, setDontAskAgain] = useState(false);

  useEffect(() => {
    setDontAskAgain(false);
  }, [open, path]);

  const warningKey = folderClass ? plainFolderClassI18nKey(folderClass) : null;
  return (
    <Modal
      open={open}
      title={t("unlocked_folder.confirm.title")}
      titleIcon="folder"
      size="form"
      contextTitle={vaultName}
      onClose={onReject}
      dismissible={false}
      footer={
        <ModalFooterActions layout="dialog">
          <Button
            label={t("unlocked_folder.confirm.choose_another")}
            variant="ghost"
            size="sm"
            disabled={submitting}
            onPress={onReject}
          />
          <Button
            label={t(
              submitting ? "unlocked_folder.confirm.busy" : "unlocked_folder.confirm.approve",
            )}
            variant="primary"
            size="sm"
            disabled={submitting}
            onPress={() => onApprove(dontAskAgain)}
          />
        </ModalFooterActions>
      }
    >
      <View style={styles.stack}>
        <Text style={typography.bodyMuted}>{t("unlocked_folder.confirm.body_plain")}</Text>
        <Text style={typography.mono}>{shownPath(path)}</Text>
        <Text style={typography.caption}>{t("unlocked_folder.confirm.detail_plain")}</Text>
        {warningKey ? (
          <Text style={[typography.caption, { color: colors.onSurface }]}>{t(warningKey)}</Text>
        ) : null}
        <View style={styles.dontAskBlock}>
          <Pressable
            onPress={() => {
              if (!submitting) setDontAskAgain((prev) => !prev);
            }}
            style={styles.dontAskRow}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: dontAskAgain, disabled: submitting }}
            accessibilityLabel={t("unlocked_folder.confirm.dont_ask")}
          >
            <Checkbox checked={dontAskAgain} interactive={false} />
            <Text style={[typography.body, { color: colors.onSurfaceVariant, flex: 1 }]}>
              {t("unlocked_folder.confirm.dont_ask")}
            </Text>
          </Pressable>
          {dontAskAgain ? (
            <Text style={typography.caption}>{t("unlocked_folder.confirm.dont_ask_hint")}</Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.md },
  held: { gap: spacing.md },
  heldGroup: { gap: spacing.xs },
  actions: { gap: spacing.sm },
  pathEditor: { gap: spacing.sm },
  dontAskBlock: { gap: spacing.xs },
  dontAskRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
});
