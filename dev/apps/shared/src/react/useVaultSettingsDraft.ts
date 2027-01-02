import { useMemo, useRef, useState } from "react";
import {
  isEmptyVaultListChanges,
  isVaultInHiddenGroup,
  listsSavedNotice,
  normalizeStoredName,
  normalizeVaultSettings,
  rebaseQuietLockedVaultSettings,
  shouldBumpDataFolderEpoch,
  vaultEditAllowed,
  vaultFolderLists,
  vaultListChanges,
  vaultRenameMessage,
  vaultRowControls,
  vaultSettingsEqual,
  vaultSettingsEqualIgnoringIdentity,
  vaultSettingsToListPatch,
  type DeviceId,
  type TakenVaultName,
  type VaultGroup,
  type VaultListItem,
  type VaultPipelineListStatus,
  type VaultSettings,
  type VaultSettingsListPatch,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { I18nParams } from "../i18n/types";
import type {
  BackupService,
  FolderListService,
  VaultRenameResult,
  VaultService,
} from "../services";
import { useCloseQuestion } from "./useCloseQuestion";
import { useFolderSessionDraft } from "./useFolderSessionDraft";
import { useOtherBackups } from "./useOtherBackups";
import { useSettingsSave } from "./useSettingsSave";
import { useVaultSettingsRead } from "./useVaultSettingsRead";

export interface VaultSettingsDraftOptions {
  /** The vault the open window shows, or `null` while it is closed. */
  vault: VaultListItem | null;
  pipeline: VaultPipelineListStatus;
  groups: readonly VaultGroup[];
  /** The names a vault cannot take, those of the list included. */
  takenNames: readonly TakenVaultName[];
  hereId: DeviceId | null;
  dataFolderEpoch: number;
  vaultService: VaultService;
  backupService: BackupService;
  folderLists: FolderListService;
  /** Read the app's settings again: a list change also moved the device registry. */
  reloadSettings: () => Promise<void>;
  onSaved?: (vaultId: string, patch: VaultSettingsListPatch) => void;
  /** A rename landed; `takeOthers` takes the backups that are not on record here too. */
  onRenamed?: (renamed: VaultRenameResult, takeOthers: boolean) => void;
  /** Block Open/Unlock for these vault ids while their settings are saved. */
  onPersistBusyChange?: (vaultIds: readonly string[] | null) => void;
  /** List toast. */
  onNotice: (message: string, durationMs?: number) => void;
  onDataFolderLost: (error: unknown) => void;
  onClose: () => void;
  t: (key: I18nKey, params?: I18nParams) => string;
  /** Why a save of the vault named `name` failed. */
  explain: (error: unknown, name: string) => string;
}

interface Shown {
  id: string;
  /** The id a rename of this window left, which the row may still have for a moment. */
  renamedFrom: string | null;
  /** `null` until an edit: the window shows the settings as they are. */
  draft: VaultSettings | null;
}

/** A hidden group hides its vaults, whatever their own settings say. */
function hideWith(hidden: boolean, settings: VaultSettings): VaultSettings {
  if (!hidden || settings.vault.hidden) return settings;
  return { ...settings, vault: { ...settings.vault, hidden: true } };
}

/**
 * The draft of a vault's General settings and its save: the new name, then the
 * settings with the folder lists, then the choices of this run in those lists.
 * Each part is saved on its own, so after a failure only what did not save is
 * still unsaved. A rename changes the vault's id while the window stays open
 * on it.
 */
export function useVaultSettingsDraft(options: VaultSettingsDraftOptions) {
  const { vault, pipeline, groups, takenNames, hereId, vaultService, onClose, t } = options;
  const latest = useRef(options);
  latest.current = options;
  const vaultId = vault?.id ?? null;
  const [shown, setShown] = useState<Shown | null>(null);
  const fits = vaultId !== null && (shown?.id === vaultId || shown?.renamedFrom === vaultId);
  const shownId = fits && shown ? shown.id : vaultId;

  const save = useSettingsSave<VaultSettings>({
    windowKey: shownId,
    dataFolderEpoch: options.dataFolderEpoch,
    onNotice: options.onNotice,
    timedOut: t("error.operation_timed_out"),
  });
  const read = useVaultSettingsRead(vaultService, shownId);

  if (vaultId === null ? shown !== null : !fits) {
    // A save still running, or one that failed, shows its values again.
    setShown(vaultId === null ? null : { id: vaultId, renamedFrom: null, draft: save.values });
  }

  const hiddenLocked = vaultId !== null && isVaultInHiddenGroup(groups, vaultId);
  const saved = useMemo(
    () => read.settings && hideWith(hiddenLocked, read.settings),
    [hiddenLocked, read.settings],
  );
  const draft = useMemo(
    () => (shown?.draft ? hideWith(hiddenLocked, shown.draft) : saved),
    [hiddenLocked, saved, shown?.draft],
  );

  const allowed = (target: Parameters<typeof vaultEditAllowed>[0]) =>
    vault !== null && vaultEditAllowed(target, vault, pipeline);
  const nameLocked = !allowed("vault.display_name");
  /** This device's unlocked folder group and the encrypted switch (`vault_quiet`). */
  const unlockedLocked = !allowed("unlocked_folder");
  /** Confirm new or changed folders, which the open session holds (`vault_open`). */
  const confirmLocked = !allowed("unlocked_folder.confirm_changes");

  const nameProblem =
    draft && saved ? vaultRenameMessage(saved.vault, draft.vault.display_name, takenNames) : null;
  const otherBackups = useOtherBackups(
    options.backupService,
    shownId,
    hereId,
    draft && !nameLocked && !nameProblem ? draft.vault.display_name : null,
  );

  const session = useFolderSessionDraft({
    service: options.folderLists,
    open: shownId !== null,
    vault: shownId,
    hereId,
    saved: vaultFolderLists(saved),
    draft: vaultFolderLists(draft),
    onEdit: () => edited(),
  });
  const settingsDirty = useMemo(
    () => draft !== null && saved !== null && !vaultSettingsEqual(draft, saved),
    [draft, saved],
  );
  const dirty = settingsDirty || session.dirty;
  const question = useCloseQuestion({
    dirty,
    saving: save.saving,
    onClose,
    onDiscard: save.edited,
  });
  const edited = () => {
    question.keepEditing();
    save.edited();
  };

  const patch = <S extends keyof VaultSettings>(section: S, change: Partial<VaultSettings[S]>) => {
    if (section === "vault" && "display_name" in change && nameLocked) return;
    if (section === "unlocked_folder" && "when_encrypted" in change && unlockedLocked) return;
    if (section === "unlocked_folder" && "confirm_changes" in change && confirmLocked) return;
    edited();
    setShown((current) => {
      const from = current?.draft ?? read.settings;
      if (!current || !from) return current;
      return { ...current, draft: { ...from, [section]: { ...from[section], ...change } } };
    });
  };

  const saveBlocked =
    !vaultService.canPersistSettings ||
    vault === null ||
    vaultRowControls(vault, pipeline).settingsSaveBlocked ||
    nameProblem !== null;

  const submit = () => {
    if (!vault || !shownId || !draft || !saved || !dirty || saveBlocked) return;
    const from = shownId;
    const before = saved;
    const wanted = hideWith(
      hiddenLocked,
      normalizeVaultSettings(rebaseQuietLockedVaultSettings(draft, before, vault, pipeline)),
    );
    const takeOthers = otherBackups.taken;
    let name = before.vault.display_name;

    save.run(
      wanted,
      async (running) => {
        let id = from;
        let base = before;
        let next = wanted;
        let notice: string | null = null;
        const done = () => ({
          done: t("toast.settings_saved_for", { name: next.vault.display_name }),
          notice,
        });
        /** `base` is on the disk: the window goes on from it, and so does the row, still `rowId`. */
        const landed = (rowId: string, unsaved: VaultSettings | null) => {
          if (running.waiting() && running.showing()) {
            read.replace(id, base);
            setShown((current) => ({
              id,
              renamedFrom: id === from ? (current?.renamedFrom ?? null) : from,
              draft: unsaved,
            }));
          }
          latest.current.onSaved?.(rowId, vaultSettingsToListPatch(base));
        };

        latest.current.onPersistBusyChange?.([from]);
        try {
          if (next.vault.display_name !== normalizeStoredName(base.vault.display_name)) {
            name = next.vault.display_name;
            const renamed = await vaultService.rename(from, name);
            id = renamed.id;
            const identity = { id, display_name: renamed.displayName };
            base = { ...base, vault: { ...base.vault, ...identity } };
            next = { ...next, vault: { ...next.vault, ...identity } };
            latest.current.onPersistBusyChange?.([from, id]);
            running.rename(id, next);
            landed(from, next);
            latest.current.onRenamed?.(renamed, takeOthers);
            if (!running.waiting()) return done();
          }
          if (!vaultSettingsEqualIgnoringIdentity(base, next)) {
            // This device's unlocked folder group keeps its rows while the vault is not quiet.
            const lists = vaultListChanges(base, next, hereId, { unlockedHere: unlockedLocked });
            notice = listsSavedNotice(
              await vaultService.registerSettings(id, next, lists),
              t,
              (vaultId) => vaultId,
            );
            base = next;
            landed(id, null);
            if (!isEmptyVaultListChanges(lists)) {
              await latest.current.reloadSettings();
              // Core applied the change to the lists as the file held them: read them back.
              const now = await vaultService.getSettings(id);
              if (now) {
                base = next = normalizeVaultSettings(now);
                landed(id, null);
              }
            }
          }
          await session.commit(id);
          return done();
        } finally {
          latest.current.onPersistBusyChange?.(null);
        }
      },
      (error) => {
        const { explain, onClose, onDataFolderLost } = latest.current;
        if (!shouldBumpDataFolderEpoch(error)) return explain(error, name);
        onClose();
        onDataFolderLost(error);
        return null;
      },
    );
  };

  return {
    /** The draft; `null` while the settings load. */
    form: draft,
    saved,
    patch,
    dirty,
    load: read,
    locks: {
      name: nameLocked,
      unlocked: unlockedLocked,
      confirmChanges: confirmLocked,
      hidden: hiddenLocked,
    },
    nameProblem,
    otherBackups,
    sessions: session.drafts,
    save,
    saveBlocked,
    question,
    submit,
  };
}
