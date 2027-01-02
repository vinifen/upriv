import { Pressable, StyleSheet, View } from "react-native";
import type { ChosenItemRow, ChosenKind } from "@upriv/shared";
import { Icon } from "@/components/icons";
import { IconButton } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface ChosenItemsPickerProps {
  disabled: boolean;
  /** Opens the system's file or folder screen. */
  onPick: (kind: ChosenKind) => void;
}

const PICKS = [
  { kind: "file", labelKey: "chosen_items.files" },
  { kind: "folder", labelKey: "chosen_items.folder" },
] as const;

/**
 * Where a window that takes several files and folders is given them: two cards
 * that share the width, whatever the letter size and the language.
 */
export function ChosenItemsPicker({ disabled, onPick }: ChosenItemsPickerProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <View style={styles.picks}>
      {PICKS.map(({ kind, labelKey }) => (
        <Pressable
          key={kind}
          accessibilityRole="button"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onPick(kind)}
          style={({ pressed }) => [
            styles.pick,
            { borderColor: colors.outlineVariant, backgroundColor: colors.surfaceContainer },
            pressed ? styles.pressed : null,
            disabled ? styles.disabled : null,
          ]}
        >
          <Icon name={kind} size={22} color={colors.accent} />
          <Text style={[styles.pickLabel, { color: colors.onSurface }]}>{t(labelKey)}</Text>
        </Pressable>
      ))}
    </View>
  );
}

interface ChosenItemListProps {
  items: readonly ChosenItemRow[];
  disabled?: boolean;
  /** Takes an item off the list. Left out while the list cannot change. */
  onRemove?: (index: number) => void;
}

/** What was chosen so far: each item's kind, name, and folder, and what takes it off the list. */
export function ChosenItemList({ items, disabled = false, onRemove }: ChosenItemListProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  if (items.length === 0) return null;
  const detailText = [typography.caption, { color: colors.onSurfaceVariant }];
  return (
    <View style={[styles.list, { borderColor: colors.outlineVariant }]}>
      {items.map(({ key, name, place, kind, detail }, index) => (
        <View
          key={key}
          style={[
            styles.row,
            index > 0 && { borderTopWidth: 1, borderTopColor: colors.outlineVariant },
          ]}
        >
          <Icon name={kind} size={18} color={colors.onSurfaceVariant} />
          <View style={styles.name}>
            <Text style={[typography.body, { color: colors.onSurface }]}>{name}</Text>
            {place ? (
              <Text numberOfLines={1} ellipsizeMode="head" style={detailText}>
                {place}
              </Text>
            ) : null}
          </View>
          {detail ? <Text style={detailText}>{detail}</Text> : null}
          {onRemove ? (
            <IconButton
              icon="remove"
              label={t("chosen_items.remove", { name })}
              disabled={disabled}
              onPress={() => onRemove(index)}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  picks: { flexDirection: "row", gap: spacing.sm },
  pick: {
    flex: 1,
    minHeight: 76,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.md,
    borderWidth: 1,
    borderRadius: radii.lg,
  },
  pickLabel: { fontSize: 14, fontWeight: "600", textAlign: "center" },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.45 },
  list: { borderWidth: 1, borderRadius: radii.lg },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  name: { flex: 1 },
});
