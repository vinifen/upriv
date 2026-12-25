import { useCallback, useEffect, useRef, useState } from "react";
import {
  editorText,
  FileNotTextError,
  FilePreviewTooLargeError,
  fileProblemOfError,
  isImportQueueSlotPath,
  isImportWalkPlaceholderPath,
  markTabRecent,
  TAB_CONTENT_CACHE_CHARS,
  tabContentsToLoad,
  tabsNeedingContent,
  trimTabContents,
  withSavedDrafts,
  withTabContent,
  type FileProblem,
  type TabContent,
  type TabContents,
  type VaultFileSystemService,
  type VaultWorkspaceState,
} from "@upriv/shared";

interface UseOpenTabContentsOptions {
  fs: Pick<
    VaultFileSystemService,
    "getFileContent" | "isFileViewable" | "readsByRange" | "previewFits"
  >;
  vaultId: string;
  workspace: VaultWorkspaceState;
  /** Imports still writing. Their tabs are read once the file lands. */
  unresolvedImportPaths: ReadonlySet<string>;
  /**
   * A read failed (the editor shows that tab's error). `problem` when core
   * found the file's data missing or damaged; core has marked the file.
   */
  onReadFailed: (path: string, problem: FileProblem | null) => void;
}

async function readTabContent(
  fs: UseOpenTabContentsOptions["fs"],
  vaultId: string,
  path: string,
  revision: number,
  /** A tab already on screen keeps being read, so low RAM cannot take its file away. */
  alreadyShown: boolean,
): Promise<TabContent> {
  if (!fs.isFileViewable(vaultId, path)) return { state: "loaded", text: "", revision };
  try {
    if (fs.readsByRange(vaultId, path)) {
      const fit = await fs.previewFits(vaultId, path);
      if (!fit.stamp) return { state: "failed", revision };
      if (!fit.fits && !alreadyShown) return { state: "too_large", revision };
      return { state: "ranged", size: fit.size, stamp: fit.stamp, revision };
    }
    if (!alreadyShown && !(await fs.previewFits(vaultId, path)).fits) {
      return { state: "too_large", revision };
    }
    const file = await fs.getFileContent(vaultId, path);
    if (file === null) return { state: "failed", revision };
    return { state: "loaded", text: editorText(file.content), revision };
  } catch (error) {
    if (error instanceof FilePreviewTooLargeError) return { state: "too_large", revision };
    if (error instanceof FileNotTextError) return { state: "not_text", revision };
    const problem = fileProblemOfError(error);
    return problem ? { state: "failed", revision, problem } : { state: "failed", revision };
  }
}

/**
 * Open tabs' file content, read when needed: the tab on screen and every
 * unsaved tab. Other tabs keep what was read while it fits
 * {@link TAB_CONTENT_CACHE_CHARS}, so opening a tab reads one file and many
 * open tabs do not hold every file in RAM. A tree change reads the needed tabs
 * again and leaves the text on screen until the new read lands.
 */
export function useOpenTabContents({
  fs,
  vaultId,
  workspace,
  unresolvedImportPaths,
  onReadFailed,
}: UseOpenTabContentsOptions) {
  const { activeTabPath, dirtyPaths, editorDrafts, openTabs, treeRevision } = workspace;
  const [contents, setContents] = useState<TabContents>({});
  const contentsRef = useRef(contents);
  contentsRef.current = contents;
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  const revisionRef = useRef(treeRevision);
  revisionRef.current = treeRevision;
  const onReadFailedRef = useRef(onReadFailed);
  onReadFailedRef.current = onReadFailed;
  const fsRef = useRef(fs);
  fsRef.current = fs;
  const vaultRef = useRef(vaultId);
  vaultRef.current = vaultId;
  const unresolvedRef = useRef(unresolvedImportPaths);
  unresolvedRef.current = unresolvedImportPaths;
  /** Most recently shown first. */
  const recentRef = useRef<string[]>([]);
  /** One token per read, so a late read does not clear a newer one's mark. */
  const inFlightRef = useRef(new Map<string, { revision: number }>());
  const disposedRef = useRef(false);

  useEffect(() => {
    const reads = inFlightRef.current;
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      // A pending read or a retained editor callback can outlive the vault.
      reads.clear();
      contentsRef.current = {};
      recentRef.current = [];
    };
  }, []);

  useEffect(() => {
    setContents((current) => withSavedDrafts(current, { dirtyPaths, editorDrafts }));
  }, [dirtyPaths, editorDrafts]);

  // Trim when the tabs change and after each read lands: a read of a tab left
  // before it finished must not stay past the budget until the next switch.
  useEffect(() => {
    const open = new Set(openTabs);
    const recent = activeTabPath
      ? markTabRecent(recentRef.current, activeTabPath)
      : recentRef.current;
    recentRef.current = recent.filter((path) => open.has(path));
    setContents((current) =>
      trimTabContents(current, {
        openTabs,
        needed: tabsNeedingContent({ activeTabPath, dirtyPaths }),
        recent: recentRef.current,
        budgetChars: TAB_CONTENT_CACHE_CHARS,
      }),
    );
  }, [activeTabPath, contents, dirtyPaths, openTabs]);

  // A key, so a new dirty list with the same paths does not read again.
  const neededKey = tabsNeedingContent({ activeTabPath, dirtyPaths }).join("\0");
  const neededKeyRef = useRef(neededKey);
  neededKeyRef.current = neededKey;

  const startRead = useCallback((path: string, revision: number): Promise<void> => {
    const read = { revision };
    inFlightRef.current.set(path, read);
    const shown = contentsRef.current[path]?.state;
    const alreadyShown = shown === "loaded" || shown === "ranged";
    return readTabContent(fsRef.current, vaultRef.current, path, revision, alreadyShown).then(
      (content) => {
        if (inFlightRef.current.get(path) !== read) return;
        inFlightRef.current.delete(path);
        if (disposedRef.current || !openTabsRef.current.includes(path)) return;
        setContents((current) => withTabContent(current, path, content));
        if (content.state === "failed") onReadFailedRef.current(path, content.problem ?? null);
      },
    );
  }, []);

  useEffect(() => {
    const needed = neededKey
      .split("\0")
      .filter(
        (path) =>
          path &&
          !unresolvedImportPaths.has(path) &&
          !isImportWalkPlaceholderPath(path) &&
          !isImportQueueSlotPath(path),
      );
    const inFlight = new Set<string>();
    for (const [path, read] of inFlightRef.current) {
      if (read.revision >= treeRevision) inFlight.add(path);
    }
    for (const path of tabContentsToLoad(contents, needed, treeRevision, inFlight)) {
      void startRead(path, treeRevision);
    }
  }, [contents, neededKey, startRead, treeRevision, unresolvedImportPaths, vaultId]);

  /**
   * Re-read currently needed tabs immediately and drop cached content for
   * background open tabs so switching to them fetches fresh bytes too.
   * Paths in `skip` (e.g. tabs just pruned as deleted) are evicted without
   * issuing another read.
   */
  const reload = useCallback(
    (skip?: ReadonlySet<string>): Promise<void> => {
      if (disposedRef.current) return Promise.resolve();
      const needed = neededKeyRef.current
        .split("\0")
        .filter(
          (path) =>
            path &&
            !skip?.has(path) &&
            !unresolvedRef.current.has(path) &&
            !isImportWalkPlaceholderPath(path) &&
            !isImportQueueSlotPath(path),
        );
      const keep = new Set(needed);
      if (skip) {
        for (const path of skip) keep.add(path);
      }
      setContents((current) => {
        const paths = Object.keys(current);
        if (paths.every((path) => keep.has(path))) return current;
        const next: Record<string, TabContent> = {};
        for (const path of paths) {
          if (keep.has(path)) next[path] = current[path];
        }
        return next;
      });
      return Promise.all(needed.map((path) => startRead(path, revisionRef.current))).then(
        () => undefined,
      );
    },
    [startRead],
  );

  /** The editor's copy after a save wrote `text`. */
  const storeSavedText = useCallback((path: string, text: string) => {
    setContents((current) => {
      const previous = current[path];
      if (previous?.state === "loaded" && previous.text === text) return current;
      const revision = Math.max(previous?.revision ?? 0, revisionRef.current);
      return { ...current, [path]: { state: "loaded", text, revision } };
    });
  }, []);

  return { contents, storeSavedText, reload };
}
