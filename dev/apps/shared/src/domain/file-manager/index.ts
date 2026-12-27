export type {
  EditorDraft,
  FileContextMenuState,
  FileDeleteTarget,
  MarkdownViewMode,
  PerFileWorkspaceState,
  UnsavedPromptAction,
  VaultWorkspaceState,
} from "./workspaceTypes";
export {
  createDefaultWorkspaceState,
  fileEditorWordWrap,
  fileMarkdownOutlineOpen,
  fileMarkdownOutlineWidth,
  fileMarkdownView,
  filePdfPage,
  filePdfZoom,
  fileSearchQuery,
  hasUnsavedWorkspaceChanges,
  isPathDirty,
  markdownViewMode,
  sessionPathKind,
} from "./workspaceTypes";
export {
  OUTLINE_MAX_ROW_SHARE,
  OUTLINE_WIDTH_MAX_PX,
  OUTLINE_WIDTH_MIN_PX,
  clampOutlineWidth,
  displayOutlineWidth,
  isOutlineDragCollapsed,
  outlineWidthFromDrag,
  persistableOutlineWidth,
} from "./outlineWidth";
export type { IndexedMatch, TextMatch } from "./fileSearch";
export {
  findTextMatches,
  lineStartOffsets,
  matchesBySpan,
  spanAt,
  stepMatchIndex,
} from "./fileSearch";
export {
  EDITOR_BLOCK_LINES,
  editorBlocks,
  gutterLabels,
  lineFirstRows,
  rowStartsByLine,
  SINGLE_ROW,
  type LineRows,
} from "./editorRows";
export { previewSearchMatches, type PreviewSearch, type PreviewTextNode } from "./previewSearch";
export type { OutlineScroll } from "./outlineScroll";
export { activeOutlineIndex } from "./outlineScroll";
export type { SessionPathKind } from "./workspaceTypes";
export type { VaultWorkspaceAction } from "./workspaceReducer";
export { vaultWorkspaceReducer, resolveUnsavedPrompt, reorderOpenTabs } from "./workspaceReducer";
export {
  draftSaveErrorText,
  saveDirtyVaultDrafts,
  draftSaveToastKey,
  saveDraft,
  type DirtyDraftsSaved,
  type DraftSaver,
  type DraftSaveStatus,
} from "./saveDirtyDrafts";
export { editorText } from "./lineEndings";
export { FileNotTextError, FilePreviewTooLargeError } from "./previewErrors";
export {
  TAB_CONTENT_CACHE_CHARS,
  markTabRecent,
  tabContentsToLoad,
  tabsNeedingContent,
  trimTabContents,
  withSavedDrafts,
  withTabContent,
  type TabContent,
  type TabContents,
} from "./tabContents";
export {
  unsavedPromptBodyKey,
  unsavedPromptConfirmsAllFiles,
  unsavedPromptIsImport,
} from "./unsavedPrompt";
export {
  fileTabMenuAction,
  fileTabMenuItems,
  type FileManagerTabMenuItemId,
  type FileTabMenuItem,
  type FileTabMenuItemId,
  type FileTabMenuOptions,
} from "./tabMenu";
export { dirtyPathsUnder } from "./savePaths";
export { DELETE_NAMES_SHOWN, deleteTargetNames, deleteTargetsBody } from "./deleteTargets";
export {
  parseFenceInfo,
  SECRET_FENCE_MASK,
  SECRET_FENCE_PREFIX,
  type ParsedFenceInfo,
} from "./secretFence";
export { clampPdfPage, clampPdfZoom, stepPdfZoom, type PdfZoom } from "./pdfView";
export { wheelZoomFactor } from "./zoom";
export {
  anchoredImageScroll,
  clampImageZoom,
  IMAGE_ZOOM_MAX,
  imageCloseUpScale,
  imageFitScale,
  imageScale,
  imageStart,
  placeImage,
  stepImageZoom,
  type ImagePlacement,
  type ImageSize,
  type ImageZoom,
  type ViewPoint,
} from "./imageZoom";
export type {
  FileManagerAction,
  FileManagerDismissIntent,
  FileManagerEntry,
  FileManagerState,
  FileManagerSurface,
} from "./dockReducer";
export {
  createEmptyFileManagerState,
  fileManagerBlockingPrompt,
  fileManagerDismissIntent,
  fileManagerReducer,
} from "./dockReducer";
export {
  createFileManagerStore,
  fileManagerIndicator,
  fileManagerShell,
  sameFileManagerShell,
  type FileManagerShell,
  type FileManagerShellEntry,
} from "./fileManagerStore";
export {
  importLogicalFiles,
  type ImportLogicalFile,
  type ImportLogicalResult,
} from "./importLogicalFiles";
export { desktopImportsAtOnce, phoneImportsAtOnce } from "./importsAtOnce";
export { yieldToPaint } from "./yieldToPaint";
export { markdownLinkHref } from "./markdownLink";
export { breadcrumbShrink, pathBreadcrumbs } from "./pathBreadcrumbs";
export {
  inlineText as markdownInlineText,
  createMarkdownParser,
  MARKDOWN_MAX_PARSE_MS,
  MARKDOWN_PREVIEW_MAX_CHARS,
  parseMarkdownNote,
  toggleMarkdownTask,
} from "./markdownDocument";
export type {
  MarkdownAlign,
  MarkdownBlock,
  MarkdownFootnote,
  MarkdownInline,
  MarkdownListItem,
  MarkdownOutlineEntry,
  MarkdownOutlineModel,
  MarkdownParser,
  MarkdownPreviewModel,
} from "./markdownDocument";
export {
  UPRIV_WORKSPACE_FILE_NAME,
  UPRIV_WORKSPACE_PATH,
  WORKSPACE_SNAPSHOT_FORMAT_VERSION,
  isInternalVaultFileName,
  isInternalVaultPath,
  omitInternalVaultNodes,
  parseWorkspaceSnapshot,
  workspaceSnapshotTooNew,
  serializedLayoutSnapshot,
  serializeWorkspaceSnapshot,
  sanitizeWorkspaceSnapshot,
  workspaceFileStates,
  workspaceSnapshotFromState,
  workspaceSnapshotPaths,
  snapshotsEqual,
  workspaceSnapshotToHydrate,
  type PerFileWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "./workspaceSnapshot";
export { CLIPBOARD_UNAVAILABLE, copyMarkedOrPlain } from "./vaultClipboard";
export { createImportProgress } from "./importProgress";
