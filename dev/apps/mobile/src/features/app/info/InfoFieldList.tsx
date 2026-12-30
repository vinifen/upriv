import { useState } from "react";
import { Animated, Linking, StyleSheet, Text, View } from "react-native";
import type { InfoField } from "@upriv/shared";
import { RevealPathButton } from "@/components/RevealPathButton";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { colorAlpha, spacing } from "@/theme/tokens";
import { ThirdPartyNoticesModal } from "./ThirdPartyNoticesModal";

interface InfoFieldListProps {
  fields: InfoField[];
}

/** What a row's value does when pressed: open its page, or the window it opens. */
function valuePress(field: InfoField, openNotices: () => void): (() => void) | undefined {
  if (field.href) {
    const href = field.href;
    return () => {
      void Linking.openURL(href);
    };
  }
  return field.opens === "third_party_notices" ? openNotices : undefined;
}

/** Label and value rows (desktop parity); a value still being read shows a skeleton bar. */
export function InfoFieldList({ fields }: InfoFieldListProps) {
  const { colors, typography } = useTheme();
  const { t } = useTranslation();
  const pulse = usePulseOpacity();
  const [noticesOpen, setNoticesOpen] = useState(false);
  const opensNotices = fields.some((field) => field.opens === "third_party_notices");
  const openNotices = () => setNoticesOpen(true);

  return (
    <View style={styles.list}>
      {fields.map((field) => {
        const press = valuePress(field, openNotices);
        return (
          <View key={field.id} style={styles.row}>
            <Text style={[typography.caption, styles.label, { color: colors.onSurfaceVariant }]}>
              {field.label}
            </Text>
            {field.loading ? (
              <Animated.View
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel={t("modal.info.loading")}
                style={[
                  styles.skeleton,
                  {
                    backgroundColor: colorAlpha(colors.onSurfaceVariant, 0.22),
                    opacity: pulse,
                  },
                ]}
              />
            ) : (
              <View style={styles.valueRow}>
                <Text
                  selectable
                  accessibilityRole={press ? "link" : "text"}
                  onPress={press}
                  style={[
                    typography.mono,
                    styles.value,
                    { color: colors.onSurface },
                    press ? styles.link : undefined,
                  ]}
                >
                  {field.value}
                </Text>
                {/* The app home is private app storage: the Files app cannot open it. */}
                {field.id === "app_home" ? null : <RevealPathButton path={field.openPath} />}
              </View>
            )}
          </View>
        );
      })}
      {opensNotices ? (
        <ThirdPartyNoticesModal open={noticesOpen} onClose={() => setNoticesOpen(false)} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    gap: spacing.sm,
  },
  row: {
    gap: 2,
  },
  label: {
    textTransform: "none",
  },
  valueRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.xs,
  },
  value: {
    flex: 1,
    flexShrink: 1,
  },
  link: {
    textDecorationLine: "underline",
  },
  skeleton: {
    width: "40%",
    height: 12,
    marginTop: 4,
    borderRadius: 4,
  },
});
