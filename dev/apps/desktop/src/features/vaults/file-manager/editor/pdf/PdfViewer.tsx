import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { PdfZoom } from "@upriv/shared";
import { useElapsed } from "@upriv/shared/react";
import type { PdfViewer as PdfViewerCore } from "@upriv/shared/pdf-viewer";
import { Button, PasswordInput } from "@/components/ui";
import { useTranslation } from "@/i18n";

/** What the pane shows over the pages. */
type ViewerState =
  | { kind: "loading" }
  | { kind: "shown" }
  | { kind: "password"; wrong: boolean }
  | { kind: "invalid" }
  | { kind: "read_failed" };

export interface PdfViewerHandle {
  goToPage(page: number): void;
  setZoom(zoom: PdfZoom): void;
}

export interface PdfViewerProps {
  name: string;
  size: number;
  readRange: (offset: number, length: number) => Promise<Uint8Array>;
  /** Where it opens; later moves go through the handle. */
  page: number;
  zoom: PdfZoom;
  onDocument: (pages: number) => void;
  onPage: (page: number) => void;
  onZoom: (zoom: PdfZoom, scale: number) => void;
  onReadFailed: (error: unknown) => void;
  /** What a PDF pdf.js cannot read offers: Send to folder or Show in unlocked folder. */
  invalidAction?: ReactNode;
}

function Notice({
  kicker,
  body,
  children,
}: {
  kicker: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-surface-container-high px-6 text-center">
      <p className="font-mono text-[10px] uppercase tracking-widest text-on-surface-variant">
        {kicker}
      </p>
      <p className="max-w-sm text-sm text-on-surface-variant">{body}</p>
      {children}
    </div>
  );
}

/**
 * A PDF tab's pages, drawn by the shared viewer (`@upriv/shared/pdf-viewer`,
 * loaded the first time a PDF shows). The document lives while this is
 * mounted; the parent mounts it again when the file changes. The PDF's own
 * password goes straight to pdf.js and is kept nowhere else.
 */
export const PdfViewer = forwardRef<PdfViewerHandle, PdfViewerProps>(
  function PdfViewer(props, ref) {
    const { t } = useTranslation();
    const containerRef = useRef<HTMLDivElement>(null);
    const viewerRef = useRef<PdfViewerCore | null>(null);
    const propsRef = useRef(props);
    propsRef.current = props;
    const tRef = useRef(t);
    tRef.current = t;
    const [state, setState] = useState<ViewerState>({ kind: "loading" });
    const [loadingSince, setLoadingSince] = useState(Date.now);
    const [password, setPassword] = useState("");
    const loading = useElapsed(state.kind === "loading" ? loadingSince : null);

    useImperativeHandle(
      ref,
      () => ({
        goToPage: (page) => viewerRef.current?.goToPage(page),
        setZoom: (zoom) => viewerRef.current?.setZoom(zoom),
      }),
      [],
    );

    useEffect(() => {
      let ended = false;
      let viewer: PdfViewerCore | null = null;
      const end = (next: ViewerState) => {
        setState(next);
        viewer?.destroy();
        viewerRef.current = null;
      };
      import("@upriv/shared/pdf-viewer").then(
        ({ createPdfViewer }) => {
          const container = containerRef.current;
          if (ended || !container) return;
          const initial = propsRef.current;
          viewer = createPdfViewer({
            container,
            size: initial.size,
            readRange: (offset, length) => propsRef.current.readRange(offset, length),
            page: initial.page,
            zoom: initial.zoom,
            pageLabel: (page) =>
              tRef.current("modal.file_manager.pdf.page_label", { page: String(page) }),
            onDocument: (pages) => {
              setState({ kind: "shown" });
              propsRef.current.onDocument(pages);
            },
            onPage: (page) => propsRef.current.onPage(page),
            onZoom: (zoom, scale) => propsRef.current.onZoom(zoom, scale),
            onPassword: (wrong) => setState({ kind: "password", wrong }),
            onFailed: (failure) => {
              if (failure.kind === "read") propsRef.current.onReadFailed(failure.error);
              end({ kind: failure.kind === "read" ? "read_failed" : "invalid" });
            },
          });
          viewerRef.current = viewer;
        },
        () => {
          if (!ended) end({ kind: "invalid" });
        },
      );
      return () => {
        ended = true;
        viewer?.destroy();
        viewerRef.current = null;
      };
    }, []);

    const submitPassword = () => {
      if (!password) return;
      viewerRef.current?.submitPassword(password);
      setPassword("");
      setLoadingSince(Date.now());
      setState({ kind: "loading" });
    };

    return (
      <div className="relative flex min-h-0 flex-1 flex-col bg-surface-container-high">
        <div
          ref={containerRef}
          role="region"
          aria-label={t("modal.file_manager.pdf.label", { name: props.name })}
          aria-busy={state.kind === "loading"}
          className="min-h-0 flex-1"
        />
        {state.kind === "loading" && loading?.visible ? (
          <div
            role="status"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3"
          >
            <span className="h-6 w-6 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
            <p className="text-sm text-on-surface-variant">
              {t("modal.file_manager.pdf.loading", { name: props.name })}
            </p>
          </div>
        ) : null}
        {state.kind === "password" ? (
          <div className="absolute inset-0 flex items-center justify-center bg-surface-container-high px-6">
            <form
              className="flex w-full max-w-xs flex-col items-center gap-3 text-center"
              onSubmit={(event) => {
                event.preventDefault();
                submitPassword();
              }}
            >
              <p className="text-sm font-medium text-on-surface">
                {t("modal.file_manager.pdf.password_title")}
              </p>
              <p className="text-xs text-on-surface-variant">
                {t("modal.file_manager.pdf.password_body")}
              </p>
              <PasswordInput
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                aria-label={t("modal.file_manager.pdf.password_label")}
                aria-invalid={state.wrong}
                autoComplete="off"
                spellCheck={false}
                inputClassName="w-full rounded-lg border border-transparent bg-surface-container-highest px-3 py-2 text-sm text-on-surface outline-none focus:border-[var(--accent)]"
              />
              {state.wrong ? (
                <p role="alert" className="text-xs text-error">
                  {t("modal.file_manager.pdf.password_wrong")}
                </p>
              ) : null}
              <Button type="submit" variant="primary" size="sm" disabled={!password}>
                {t("action.unlock")}
              </Button>
            </form>
          </div>
        ) : null}
        {state.kind === "invalid" ? (
          <Notice
            kicker={t("modal.file_manager.pdf.failed_kicker")}
            body={t("modal.file_manager.pdf.invalid_body", { name: props.name })}
          >
            {props.invalidAction}
          </Notice>
        ) : null}
        {state.kind === "read_failed" ? (
          <Notice
            kicker={t("modal.file_manager.pdf.failed_kicker")}
            body={t("modal.file_manager.pdf.read_failed_body", { name: props.name })}
          />
        ) : null}
      </div>
    );
  },
);
