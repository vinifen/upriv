import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  answeredBackupFolder,
  backupFoldersToAsk,
  backupKeyFolder,
  type BackupFolderInUse,
  type BackupFolderListing,
  type BackupFolderRead,
  type BackupFolders,
} from "../domain";
import type { BackupService } from "../services";

type FolderAnswer = Omit<BackupFolderRead, "folder">;

const NOT_ASKED: FolderAnswer = { listing: null, error: null, reading: true };
const NO_ANSWERS: ReadonlyMap<string, FolderAnswer> = new Map();

/** What the Backups window knows of a vault's folders (`useVaultBackups`). */
export type VaultBackups = ReturnType<typeof useVaultBackups>;

/**
 * A vault's backups, folder by folder, and what the Backups window does with
 * them: pin, rename, and forget a folder. Core names the folders with no
 * drive asked, then each answers on its own, so one that hangs holds only its
 * own section. What a folder answered stays while it is asked again. Deletes
 * go through the delete queue the vault list owns (`useDeleteQueue`).
 */
export function useVaultBackups(
  backupService: BackupService,
  vaultId: string | null,
  open: boolean,
  /** Bumped when list-owned work on its backups ends (Back up now, a delete), so an open window reloads. */
  refreshToken = 0,
) {
  const [known, setKnown] = useState<BackupFolders | null>(null);
  const [answers, setAnswers] = useState(NO_ANSWERS);
  const [inUse, setInUse] = useState<BackupFolderInUse | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [isBusy, setIsBusy] = useState(false);
  /** The newest call of each kind. The answer of an older one changes nothing. */
  const newest = useRef(new Map<string, symbol>());

  /** Register a call about `what`; the function it gives says whether it is still the newest. */
  const begin = useCallback((what: string) => {
    const mine = Symbol(what);
    newest.current.set(what, mine);
    return () => newest.current.get(what) === mine;
  }, []);

  const askFolder = useCallback(
    async (id: string, folder: string) => {
      const isNewest = begin(`folder ${folder}`);
      const land = (patch: Partial<FolderAnswer>) => {
        if (!isNewest()) return;
        setAnswers((current) =>
          new Map(current).set(folder, { ...(current.get(folder) ?? NOT_ASKED), ...patch }),
        );
      };
      land({ reading: true });
      try {
        const listing: BackupFolderListing = await backupService.listFolder(id, folder);
        land({ listing, error: null, reading: false });
      } catch (err) {
        land({ listing: null, error: err, reading: false });
      }
    },
    [backupService, begin],
  );

  /** Ask which folder is in use, and ask that one for its backups when nobody did. */
  const askInUse = useCallback(
    async (id: string, asked: ReadonlySet<string>) => {
      const isNewest = begin("in use");
      // Without it no section wears In use, which its own status explains.
      const answer = await backupService.folderInUse(id).catch(() => null);
      if (!answer || !isNewest()) return;
      setInUse(answer);
      if (!asked.has(answer.folder)) await askFolder(id, answer.folder);
    },
    [askFolder, backupService, begin],
  );

  const load = useCallback(
    async (id: string) => {
      const isNewest = begin("folders");
      let folders: BackupFolders;
      try {
        folders = await backupService.folders(id);
      } catch (err) {
        if (isNewest()) setError(err);
        return;
      }
      if (!isNewest()) return;
      setError(null);
      setKnown(folders);
      const asked = backupFoldersToAsk(folders, null).map(({ folder }) => folder);
      for (const folder of asked) void askFolder(id, folder);
      void askInUse(id, new Set(asked));
    },
    [askFolder, askInUse, backupService, begin],
  );

  useEffect(() => {
    const calls = newest.current;
    if (open && vaultId) void load(vaultId);
    return () => {
      calls.clear();
      setKnown(null);
      setAnswers(NO_ANSWERS);
      setInUse(null);
      setError(null);
      setIsBusy(false);
    };
  }, [load, open, vaultId]);

  const appliedRefresh = useRef(refreshToken);
  useEffect(() => {
    if (appliedRefresh.current === refreshToken) return;
    appliedRefresh.current = refreshToken;
    if (open && vaultId) void load(vaultId);
  }, [load, open, refreshToken, vaultId]);

  /**
   * Run one change, then read what it touched again, also when it failed part
   * way. A failure is the caller's to show; one of a window that closed or
   * went to another vault is dropped.
   */
  const change = useCallback(
    async (work: (id: string) => Promise<unknown>, readAgain: (id: string) => Promise<unknown>) => {
      if (!vaultId) return;
      const isNewest = begin("change");
      setIsBusy(true);
      try {
        await work(vaultId);
      } catch (err) {
        if (isNewest()) throw err;
      } finally {
        if (isNewest()) await readAgain(vaultId);
        if (isNewest()) setIsBusy(false);
      }
    },
    [begin, vaultId],
  );

  const changeBackups = useCallback(
    (keys: readonly string[], work: (id: string) => Promise<unknown>) => {
      const touched = [...new Set(keys.map(backupKeyFolder))];
      return change(work, (id) => Promise.all(touched.map((folder) => askFolder(id, folder))));
    },
    [askFolder, change],
  );

  /** Pin rotating backups, one by one. */
  const pin = useCallback(
    (keys: readonly string[]) =>
      changeBackups(keys, async (id) => {
        for (const key of keys) await backupService.pin(id, key);
      }),
    [backupService, changeBackups],
  );

  /** Name a backup, which pins it, or take its name away. */
  const renameBackup = useCallback(
    (key: string, name: string) =>
      changeBackups([key], (id) => backupService.renameBackup(id, key, name)),
    [backupService, changeBackups],
  );

  /** Stop listing a folder that cannot be reached. Its files stay. */
  const forgetFolder = useCallback(
    (folder: string) => change((id) => backupService.forgetFolder(id, folder), load),
    [backupService, change, load],
  );

  /** Ask one folder again, and which one is in use, since that may be this one now. */
  const retryFolder = useCallback(
    (folder: string) => {
      if (!vaultId) return;
      void askFolder(vaultId, folder);
      void askInUse(vaultId, new Set([folder, ...answers.keys()]));
    },
    [answers, askFolder, askInUse, vaultId],
  );

  const everyFolder = useMemo<BackupFolders | null>(
    () =>
      known && {
        ...known,
        folders: known.folders.map((folder) =>
          answeredBackupFolder(folder, answers.get(folder.folder)?.listing ?? null),
        ),
      },
    [answers, known],
  );
  const folders = useMemo<BackupFolderRead[]>(
    () =>
      (everyFolder ? backupFoldersToAsk(everyFolder, inUse?.folder ?? null) : []).map((folder) => ({
        folder,
        ...(answers.get(folder.folder) ?? NOT_ASKED),
      })),
    [answers, everyFolder, inUse],
  );

  const reload = useCallback(() => {
    if (vaultId) void load(vaultId);
  }, [load, vaultId]);

  return {
    /** The folders asked for backups, with what each answered. */
    folders,
    /** Every folder of the vault's record and of this device's lists; `null` until core names them. */
    everyFolder,
    inUse,
    /** Why core could not name the folders. */
    error,
    /** A change is running. */
    isBusy,
    pin,
    renameBackup,
    forgetFolder,
    retryFolder,
    reload,
  };
}
