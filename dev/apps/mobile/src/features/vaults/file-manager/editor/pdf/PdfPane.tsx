import { useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { fileBaseName, filePdfPage, filePdfZoom } from "@upriv/shared";
import { Button } from "@/components/ui";
import { useTranslation } from "@/i18n";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { EditorPathBar } from "../EditorPathBar";
import { PdfControls } from "./PdfControls";
import { PdfViewer, type PdfViewerHandle } from "./PdfViewer";

/**
 * A PDF tab: the path bar with its page and zoom, and the pages. Mounted once
 * per file version (the parent keys it by path, size, and stamp), so a changed
 * file opens again. The page and zoom it shows go to the tab's `fileStates`.
 */
export function PdfPane({
  fm,
  vaultName,
  path,
  size,
}: {
  fm: FileManagerApi;
  vaultName: string;
  path: string;
  size: number;
}) {
  const { t } = useTranslation();
  const viewerRef = useRef<PdfViewerHandle>(null);
  const [pages, setPages] = useState<number | null>(null);
  const [scale, setScale] = useState(1);
  const page = filePdfPage(fm.workspace, path);
  const zoom = filePdfZoom(fm.workspace, path);
  const presence = fm.folderPresence?.get(path);
  const sendable = presence === "none";

  return (
    <View style={styles.column}>
      <EditorPathBar vaultName={vaultName} path={path}>
        {pages !== null ? (
          <PdfControls
            page={page}
            pages={pages}
            zoom={zoom}
            scale={scale}
            onGoToPage={(next) => viewerRef.current?.goToPage(next)}
            onZoom={(next) => viewerRef.current?.setZoom(next)}
          />
        ) : null}
      </EditorPathBar>
      <PdfViewer
        ref={viewerRef}
        vaultId={fm.vaultId}
        path={path}
        name={fileBaseName(path)}
        size={size}
        page={page}
        zoom={zoom}
        onDocument={setPages}
        onPage={(next) => fm.dispatch({ type: "set_file_pdf_page", path, page: next })}
        onZoom={(next, shown) => {
          setScale(shown);
          fm.dispatch({ type: "set_file_pdf_zoom", path, zoom: next });
        }}
        onReadFailed={(code) => fm.pdfReadFailed(path, code)}
        invalidAction={
          sendable ? (
            <Button
              label={t("modal.file_manager.context.send_to_folder")}
              variant="ghost"
              size="sm"
              onPress={() => void fm.sendToFolder([path])}
            />
          ) : fm.osFolderAvailable ? (
            <Button
              label={t("modal.file_manager.context.show_in_unlocked_folder")}
              variant="ghost"
              size="sm"
              onPress={() => void fm.openInSystemFileManager(path)}
            />
          ) : null
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1, minHeight: 0, minWidth: 0 },
});
