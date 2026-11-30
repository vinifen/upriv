import { useRef, useState } from "react";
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
  const name = fileBaseName(path);
  const presence = fm.folderPresence?.get(path);
  const sendable = presence === "none";

  return (
    <>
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
        name={name}
        size={size}
        readRange={(offset, length) => fm.readPdfRange(path, offset, length)}
        page={page}
        zoom={zoom}
        onDocument={setPages}
        onPage={(next) => fm.dispatch({ type: "set_file_pdf_page", path, page: next })}
        onZoom={(next, shown) => {
          setScale(shown);
          fm.dispatch({ type: "set_file_pdf_zoom", path, zoom: next });
        }}
        onReadFailed={(error) => fm.pdfReadFailed(path, error)}
        invalidAction={
          sendable ? (
            <Button variant="ghost" size="sm" onClick={() => void fm.sendToFolder([path])}>
              {t("modal.file_manager.context.send_to_folder")}
            </Button>
          ) : fm.osFolderAvailable ? (
            <Button variant="ghost" size="sm" onClick={() => void fm.openInSystemFileManager(path)}>
              {t("modal.file_manager.context.show_in_unlocked_folder")}
            </Button>
          ) : null
        }
      />
    </>
  );
}
