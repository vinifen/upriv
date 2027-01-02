import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Collapse } from "@/components/ui/Collapse";
import { DisclosureChevron } from "@/components/ui/DisclosureChevron";
import { Text } from "@/components/ui/Text";
import { useTheme } from "@/theme";
import { radii, settingsSectionBoxShadow, spacing } from "@/theme/tokens";

interface SettingsAccordionSectionProps {
  title: string;
  titleBadge?: ReactNode;
  /** The section's choice in a few words, under the title, so it shows while the section is closed. */
  summary?: { text: string; tone: "neutral" | "error" } | null;
  defaultOpen?: boolean;
  /** When set, expansion is controlled by the parent (desktop `VaultSettingsSection` parity). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** End of the header, outside the expand control, so its controls never toggle the section. */
  aside?: ReactNode;
  /** The section opens and shows its values, and none of them changes. */
  readOnly?: boolean;
  /** Inside a radio card: an outline on the card's own color. */
  nested?: boolean;
  children: ReactNode;
}

/** Accordion card matching desktop `VaultSettingsSection` / app-settings sections. */
export function SettingsAccordionSection({
  title,
  titleBadge,
  summary = null,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  aside,
  readOnly = false,
  nested = false,
  children,
}: SettingsAccordionSectionProps) {
  const { colors, typography, theme } = useTheme();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = openProp !== undefined;
  const open = isControlled ? openProp : internalOpen;

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <View
      style={[
        styles.card,
        nested
          ? { borderWidth: 1, borderColor: colors.outlineVariant }
          : {
              backgroundColor: colors.surfaceContainer,
              // Soft desktop-shaped shadow; opacity bumped for mobile only (see tokens).
              boxShadow: settingsSectionBoxShadow(theme),
            },
      ]}
    >
      <View style={styles.headerRow}>
        <Pressable
          onPress={toggle}
          style={styles.header}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
        >
          <DisclosureChevron open={open} color={colors.onSurfaceVariant} />
          <View style={styles.titles}>
            <Text style={[typography.caption, styles.title, { color: colors.onSurface }]}>
              {title}
            </Text>
            {summary ? (
              <Text
                numberOfLines={1}
                style={[
                  typography.caption,
                  {
                    color:
                      summary.tone === "error" ? colors.onErrorContainer : colors.onSurfaceVariant,
                  },
                ]}
              >
                {summary.text}
              </Text>
            ) : null}
          </View>
          {titleBadge}
        </Pressable>
        {aside ? <View style={styles.aside}>{aside}</View> : null}
      </View>
      <Collapse open={open}>
        <View
          pointerEvents={readOnly ? "none" : "auto"}
          accessibilityElementsHidden={readOnly}
          importantForAccessibility={readOnly ? "no-hide-descendants" : "auto"}
          style={[styles.body, readOnly ? styles.readOnly : undefined]}
        >
          {children}
        </View>
      </Collapse>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.md,
    overflow: "visible",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  header: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  titles: { flexShrink: 1, minWidth: 0, gap: 2 },
  title: {
    textTransform: "uppercase",
    letterSpacing: 0.6,
    fontWeight: "600",
  },
  aside: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingRight: spacing.md,
  },
  body: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    gap: spacing.sm,
  },
  readOnly: { opacity: 0.6 },
});
