import { VaultLinkContext } from "../../workspace/VaultLinkContext";
import {
  forwardRef,
  useContext,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { clampPdfZoom, type PdfZoom } from "@upriv/shared";
import { useElapsed } from "@upriv/shared/react";
import { getUprivPdfView, type UprivPdfViewHandle } from "upriv-core";
import { PasswordInput } from "@/components/settings/settingsFields";
import { Button } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

/** What the pane shows over the pages. */
type ViewerState =
  | { kind: "loading" }
  | { kind: "shown" }
  | { kind: "password"; wrong: boolean }
  | { kind: "invalid" }
  | { kind: "unsupported" }
  | { kind: "missing" }
  | { kind: "read_failed" };

export interface PdfViewerHandle {
  goToPage(page: number): void;
  setZoom(zoom: PdfZoom): void;
}

export interface PdfViewerProps {
  vaultId: string;
  path: string;
  name: string;
  size: number;
  /** Where it opens; later moves go through the handle. */
  page: number;
  zoom: PdfZoom;
  onDocument: (pages: number) => void;
  onPage: (page: number) => void;
  onZoom: (zoom: PdfZoom, scale: number) => void;
  /** A range could not be read; `code` is core's. */
  onReadFailed: (code: string) => void;
  /** What a PDF this viewer cannot show offers: Send to folder or Show in unlocked folder. */
  invalidAction?: ReactNode;
}

function zoomOf(value: string): PdfZoom {
  return value === "fit" ? "fit" : clampPdfZoom(Number(value));
}

/**
 * A PDF tab's pages in the native view (`UprivPdfView`): an Android WebView
 * running the shared pdf.js viewer, which Kotlin feeds by range from core, so
 * the file's bytes never pass through this JS thread. The view lives while
 * this is mounted; the parent mounts it again when the file changes. The
 * PDF's own password goes straight to the view and is kept nowhere else.
 */
export const PdfViewer = forwardRef<PdfViewerHandle, PdfViewerProps>(
  function PdfViewer(props, ref) {
    const { t } = useTranslation();
    const { colors, typography } = useTheme();
    const openLink = useContext(VaultLinkContext);
    const NativePdfView = getUprivPdfView();
    const nativeRef = useRef<UprivPdfViewHandle>(null);
    const [state, setState] = useState<ViewerState>({ kind: "loading" });
    const [loadingSince, setLoadingSince] = useState(Date.now);
    const [password, setPassword] = useState("");
    const loading = useElapsed(state.kind === "loading" ? loadingSince : null);
    // What the page opens with, once: later moves go through the handle.
    const [options] = useState(() =>
      JSON.stringify({
        size: props.size,
        page: props.page,
        zoom: props.zoom,
        pageLabel: t("modal.file_manager.pdf.page_label", { page: "{page}" }),
      }),
    );

    useImperativeHandle(
      ref,
      () => ({
        goToPage: (page) => void nativeRef.current?.goToPage(page),
        setZoom: (zoom) => void nativeRef.current?.setZoom(String(zoom)),
      }),
      [],
    );

    const submitPassword = () => {
      if (!password) return;
      void nativeRef.current?.submitPassword(password);
      setPassword("");
      setLoadingSince(Date.now());
      setState({ kind: "loading" });
    };

    const failed =
      state.kind === "invalid" ||
      state.kind === "unsupported" ||
      state.kind === "missing" ||
      state.kind === "read_failed";
    const notice = (body: string, children?: ReactNode) => (
      <View style={[styles.cover, { backgroundColor: colors.surfaceContainerHigh }]}>
        <Text style={[typography.caption, styles.kicker, { color: colors.onSurfaceVariant }]}>
          {t("modal.file_manager.pdf.failed_kicker")}
        </Text>
        <Text style={[typography.body, styles.body, { color: colors.onSurfaceVariant }]}>
          {body}
        </Text>
        {children}
      </View>
    );

    return (
      <View
        style={[styles.root, { backgroundColor: colors.surfaceContainerHigh }]}
        accessibilityLabel={t("modal.file_manager.pdf.label", { name: props.name })}
      >
        {NativePdfView && !failed ? (
          <NativePdfView
            ref={nativeRef}
            style={styles.root}
            vaultId={props.vaultId}
            path={props.path}
            options={options}
            onLink={({ nativeEvent }) => openLink(nativeEvent.url)}
            onDocument={({ nativeEvent }) => {
              setState({ kind: "shown" });
              props.onDocument(nativeEvent.pages);
            }}
            onPage={({ nativeEvent }) => props.onPage(nativeEvent.page)}
            onZoom={({ nativeEvent }) => props.onZoom(zoomOf(nativeEvent.zoom), nativeEvent.scale)}
            onPassword={({ nativeEvent }) =>
              setState({ kind: "password", wrong: nativeEvent.wrong })
            }
            onFailed={({ nativeEvent: { kind, code } }) => {
              if (kind === "read") {
                props.onReadFailed(code);
                setState({ kind: "read_failed" });
              } else {
                setState({ kind: kind === "unsupported" || kind === "missing" ? kind : "invalid" });
              }
            }}
          />
        ) : null}
        {state.kind === "loading" && loading?.visible ? (
          <View style={styles.cover} pointerEvents="none" accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
              {t("modal.file_manager.viewer.loading", { name: props.name })}
            </Text>
          </View>
        ) : null}
        {state.kind === "password" ? (
          <View style={[styles.cover, { backgroundColor: colors.surfaceContainerHigh }]}>
            <View style={styles.form}>
              <Text style={[typography.body, styles.title, { color: colors.onSurface }]}>
                {t("modal.file_manager.pdf.password_title")}
              </Text>
              <Text style={[typography.caption, styles.body, { color: colors.onSurfaceVariant }]}>
                {t("modal.file_manager.pdf.password_body")}
              </Text>
              <PasswordInput
                autoFocus
                value={password}
                onChangeText={setPassword}
                invalid={state.wrong}
                accessibilityLabel={t("modal.file_manager.pdf.password_label")}
                autoComplete="off"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={submitPassword}
              />
              {state.wrong ? (
                <Text
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.onErrorContainer }]}
                >
                  {t("modal.file_manager.pdf.password_wrong")}
                </Text>
              ) : null}
              <Button
                label={t("action.unlock")}
                size="sm"
                disabled={!password}
                onPress={submitPassword}
              />
            </View>
          </View>
        ) : null}
        {state.kind === "invalid"
          ? notice(
              t("modal.file_manager.pdf.invalid_body", { name: props.name }),
              props.invalidAction,
            )
          : null}
        {state.kind === "unsupported"
          ? notice(t("modal.file_manager.pdf.unsupported_body"), props.invalidAction)
          : null}
        {state.kind === "missing"
          ? notice(t("modal.file_manager.pdf.missing_body"), props.invalidAction)
          : null}
        {state.kind === "read_failed"
          ? notice(t("modal.file_manager.pdf.read_failed_body", { name: props.name }))
          : null}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  cover: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  form: { width: "100%", maxWidth: 320, alignItems: "center", gap: spacing.sm },
  title: { fontWeight: "600", textAlign: "center" },
  kicker: {
    textTransform: "uppercase",
    letterSpacing: 0.8,
    fontWeight: "600",
    textAlign: "center",
  },
  body: { textAlign: "center", maxWidth: 360 },
});
