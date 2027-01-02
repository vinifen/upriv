import { useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { AppTextInput } from "@/components/ui/AppTextInput";
import { Text } from "@/components/ui/Text";
import { clampPdfPage, stepPdfZoom, type PdfZoom } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { ViewerButton, ZoomStepper } from "../ViewerControls";

/**
 * Path-bar controls of a PDF tab: page {page} of {count}, zoom − and +, and
 * Fit width, which a second press turns off back to the zoom it had.
 */
export function PdfControls({
  page,
  pages,
  zoom,
  scale,
  onGoToPage,
  onZoom,
}: {
  page: number;
  pages: number;
  zoom: PdfZoom;
  /** What the zoom shows (1 is 100%). */
  scale: number;
  onGoToPage: (page: number) => void;
  onZoom: (zoom: PdfZoom) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  /** The page typed so far; `null` shows the page on screen. */
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const typed = Number.parseInt(draft, 10);
    setDraft(null);
    if (Number.isFinite(typed)) onGoToPage(clampPdfPage(typed, pages));
  };
  const fit = zoom === "fit";
  /** The zoom before Fit width, which a second press goes back to. */
  const beforeFit = useRef(typeof zoom === "number" ? zoom : 1);
  if (typeof zoom === "number") beforeFit.current = zoom;
  const toggleFit = () => onZoom(fit ? beforeFit.current : "fit");
  const text = { color: colors.onSurfaceVariant };

  return (
    <View style={styles.row}>
      <AppTextInput
        accessibilityLabel={t("modal.file_manager.pdf.page_input")}
        value={draft ?? String(page)}
        onChangeText={(value) => setDraft(value.replace(/\D/g, ""))}
        onBlur={commit}
        onSubmitEditing={commit}
        selectTextOnFocus
        keyboardType="number-pad"
        returnKeyType="go"
        style={[
          styles.pageInput,
          { backgroundColor: colors.surfaceContainerHighest, color: colors.onSurface },
        ]}
      />
      <Text style={[styles.label, text]}>
        {t("modal.file_manager.pdf.page_count", { count: String(pages) })}
      </Text>
      <ZoomStepper scale={scale} onStep={(direction) => onZoom(stepPdfZoom(scale, direction))} />
      <ViewerButton
        label={t("modal.file_manager.pdf.fit_width")}
        icon="fit-width"
        selected={fit}
        onPress={toggleFit}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
  pageInput: {
    minWidth: 24,
    height: 20,
    borderRadius: 4,
    paddingHorizontal: 2,
    paddingVertical: 0,
    fontSize: 12,
    textAlign: "center",
  },
  label: { fontSize: 12 },
});
