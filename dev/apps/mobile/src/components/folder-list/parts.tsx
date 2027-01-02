import type { FolderPosition } from "@upriv/shared/react";
import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import {
  Button,
  DropdownMenu,
  ICON_BUTTON_SIZE,
  IconButton,
  type DropdownMenuItem,
} from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation, type I18nKey } from "@/i18n";
import { useTheme, type ThemeColors } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

const PLACE_SIZE = 20;

/** The room between a card's border and what it holds. */
export const CARD_PADDING = 10;

/** A card's two buttons touch, so neither takes the other's touches. */
const CARD_BUTTON_SLOP = { top: 8, bottom: 8 };

/** A choice's mark and its gap: where its text starts on a card with no grip. */
export const MARK_ROOM = PLACE_SIZE + spacing.sm;

/**
 * A choice's card: the attention border while it misses a step, else the
 * accent while it is the one to use; dimmed while the list is locked.
 */
export function rowCardStyle(
  colors: ThemeColors,
  chosen: boolean,
  attention: boolean,
  locked: boolean,
): StyleProp<ViewStyle> {
  return [
    styles.card,
    {
      backgroundColor: colors.surfaceContainer,
      borderColor: attention
        ? colors.vaultStatusRecovery
        : chosen
          ? colors.accent
          : colors.outlineVariant,
      borderWidth: attention || chosen ? 2 : 1,
      opacity: locked ? 0.6 : 1,
    },
  ];
}

/** A card that is no part of the order: a row Save takes off, a choice not in the list. */
export function looseCardStyle(colors: ThemeColors): StyleProp<ViewStyle> {
  return [
    styles.card,
    styles.dashed,
    { backgroundColor: colors.surfaceContainer, borderColor: colors.outlineVariant },
  ];
}

/** A choice's place in the order (desktop `PlaceMark` parity); an empty mark for one that has none. */
export function PlaceMark({ place }: { place: number | null }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  if (place === null) {
    return <View style={[styles.place, styles.dashed, { borderColor: colors.outlineVariant }]} />;
  }
  return (
    <View
      style={[
        styles.place,
        {
          backgroundColor:
            place === 1 ? colorAlpha(colors.accent, 0.22) : colors.surfaceContainerHighest,
        },
      ]}
    >
      <Text
        accessibilityLabel={t("folder_list.position", { number: place })}
        style={[
          styles.placeText,
          { color: place === 1 ? colors.onSurface : colors.onSurfaceVariant },
        ]}
      >
        {place}
      </Text>
    </View>
  );
}

type BadgeKind = "in_use" | "next_unlock" | "unsaved" | "removing" | "deleting";

const BADGE_KEYS: Record<BadgeKind, I18nKey> = {
  in_use: "folder_list.badge.in_use",
  next_unlock: "folder_list.badge.next_unlock",
  unsaved: "folder_list.badge.unsaved",
  removing: "folder_list.badge.removing",
  deleting: "folder_list.badge.deleting",
};

function badgeColors(kind: BadgeKind, colors: ThemeColors) {
  switch (kind) {
    case "in_use":
    case "next_unlock":
      return {
        backgroundColor: colorAlpha(colors.vaultStatusOpen, 0.2),
        color: colors.vaultStatusOpen,
      };
    case "unsaved":
      return { backgroundColor: colorAlpha(colors.accent, 0.18), color: colors.onSurface };
    case "removing":
      return { backgroundColor: colors.surfaceContainerHighest, color: colors.onSurfaceVariant };
    case "deleting":
      return {
        backgroundColor: colorAlpha(colors.errorContainer, 0.22),
        color: colors.onErrorContainer,
      };
  }
}

/**
 * A word beside a choice's name (desktop `ListBadge` parity): In use, Next
 * unlock, Not saved, or what Save does to it.
 */
export function ListBadge({ kind }: { kind: BadgeKind }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const tone = badgeColors(kind, colors);
  return (
    <View style={[styles.badge, { backgroundColor: tone.backgroundColor }]}>
      <Text style={[styles.badgeText, { color: tone.color }]}>
        {t(BADGE_KEYS[kind]).toLocaleUpperCase()}
      </Text>
    </View>
  );
}

/** A small uppercase heading over part of a list (Other devices). */
export function ListOverline({ children }: { children: string }) {
  const { colors, typography } = useTheme();
  return (
    <Text
      accessibilityRole="header"
      style={[typography.caption, styles.overline, { color: colors.onSurfaceVariant }]}
    >
      {children.toLocaleUpperCase()}
    </Text>
  );
}

/**
 * What a choice says (desktop `RowText` parity): its name with its badges, a
 * description, its folder as a list shows it, then any lines under them (a
 * problem, a status).
 */
export function RowText({
  title,
  strikethrough = false,
  badges,
  description,
  folder,
  children,
}: {
  title: string;
  strikethrough?: boolean;
  badges?: ReactNode;
  description?: string;
  folder?: string | null;
  children?: ReactNode;
}) {
  const { colors, typography } = useTheme();
  return (
    <View style={styles.text}>
      <View style={styles.titleRow}>
        <Text
          style={[
            typography.body,
            styles.strong,
            styles.title,
            strikethrough ? styles.strikethrough : null,
            { color: colors.onSurface },
          ]}
        >
          {title}
        </Text>
        {badges}
      </View>
      {description ? (
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>{description}</Text>
      ) : null}
      {folder ? (
        <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>{folder}</Text>
      ) : null}
      {children}
    </View>
  );
}

/**
 * A choice's actions, behind one ⋯ at its end (desktop `RowMenu` parity).
 * The button sits in the middle of the row's height and keeps a full touch
 * target.
 */
export function RowMenu({ name, items }: { name: string; items: readonly DropdownMenuItem[] }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu
      label={name}
      align="right"
      minWidth={220}
      trigger={
        <IconButton
          label={t("action.row_options", { name })}
          icon="more-horizontal"
          size={18}
          hitSlop={CARD_BUTTON_SLOP}
          style={styles.cardButton}
        />
      }
      items={items}
    />
  );
}

/**
 * Use always: puts the choice called `name` first (desktop `UseAlwaysButton`
 * parity). The first card keeps the button's room empty, so every ⋯ lines up;
 * a list with one choice has neither.
 */
export function UseAlwaysButton({
  name,
  position,
  disabled = false,
  reason = null,
  onUse,
}: {
  name: string;
  position: FolderPosition;
  disabled?: boolean;
  /** Why it is disabled, when there is something to say. */
  reason?: string | null;
  onUse: () => void;
}) {
  const { t } = useTranslation();
  if (position.count < 2) return null;
  if (position.place === 1) return <View style={[styles.cardButton, styles.cardButtonRoom]} />;
  const action = `${t("folder_list.action.use_always")}: ${name}`;
  return (
    <IconButton
      label={reason ? `${action}. ${reason}` : action}
      icon="to-top"
      size={18}
      hitSlop={CARD_BUTTON_SLOP}
      disabled={disabled}
      onPress={onUse}
      style={styles.cardButton}
    />
  );
}

/** A question a row asks before it leaves the list, under it, with Cancel and its confirm. */
export function RowConfirm({
  question,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  question: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View style={[styles.below, { borderTopColor: colors.outlineVariant }]}>
      <Text accessibilityRole="alert" style={[typography.caption, { color: colors.onSurface }]}>
        {question}
      </Text>
      <View style={styles.actions}>
        <Button label={t("action.cancel")} size="sm" variant="ghost" onPress={onCancel} />
        <Button label={confirmLabel} size="sm" variant="primary" onPress={onConfirm} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.md,
    padding: CARD_PADDING,
  },
  dashed: { borderWidth: 1, borderStyle: "dashed" },
  place: {
    width: PLACE_SIZE,
    height: PLACE_SIZE,
    borderRadius: radii.full,
    alignItems: "center",
    justifyContent: "center",
  },
  placeText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    includeFontPadding: false,
  },
  badge: {
    borderRadius: radii.xs,
    paddingHorizontal: 6,
    paddingVertical: 2,
    flexShrink: 0,
  },
  badgeText: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: "600",
    letterSpacing: 0.25,
    includeFontPadding: false,
  },
  overline: { fontWeight: "600", letterSpacing: 0.5 },
  strong: { fontWeight: "500" },
  text: { flex: 1, minWidth: 0, gap: 2 },
  titleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: spacing.sm,
    rowGap: spacing.xs,
  },
  title: { flexShrink: 1 },
  strikethrough: { textDecorationLine: "line-through" },
  // 40 pt to touch, taking no height of its own: a one-line row stays as tall.
  cardButton: { marginTop: -10, marginBottom: -10, marginRight: -spacing.sm },
  cardButtonRoom: { width: ICON_BUTTON_SIZE },
  below: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: spacing.sm,
  },
});
