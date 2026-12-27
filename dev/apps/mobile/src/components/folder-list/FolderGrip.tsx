import { useFolderDrag, type FolderPosition } from "@upriv/shared/react";
import { StyleSheet, View } from "react-native";
import { useScrollPane } from "@/components/ui/RevealScrollView";
import { VaultDragHandle } from "@/features/vaults/list/VaultDragHandle";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { CARD_PADDING } from "./parts";

const GRIP_WIDTH = 28;
const GRIP_OVERLAP = 6;

/** What a grip and its gap add before the mark. */
export const GRIP_ROOM = GRIP_WIDTH - CARD_PADDING - GRIP_OVERLAP + spacing.sm;

/**
 * The moves of one list, whose moved card scrolls into sight, and whose pane
 * scrolls while a card is dragged near its edge.
 */
export function useRowDrag() {
  const { reveal, dragPane } = useScrollPane();
  return useFolderDrag<View>(
    (node, report) => node.measureInWindow((_x, y, _width, height) => report(y, y + height)),
    reveal,
    dragPane,
  );
}

/** Drags a choice to another place (desktop `FolderGrip` parity); a screen reader steps it. */
export function FolderGrip({
  drag,
  position,
  disabled = false,
}: {
  drag: ReturnType<typeof useRowDrag>;
  position: FolderPosition;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (position.count < 2) return null;
  return (
    <View
      style={styles.grip}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={t("folder_list.field.position")}
      accessibilityValue={{ min: 1, max: position.count, now: position.place }}
      accessibilityState={{ disabled }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => {
        if (!disabled) drag.step(position, event.nativeEvent.actionName === "increment" ? 1 : -1);
      }}
    >
      <VaultDragHandle
        style={styles.handle}
        iconSize={16}
        disabled={disabled}
        onDragStart={drag.start}
        onDragMove={drag.hover}
        onDragEnd={(_, y) => drag.end(y, position)}
        onDragCancel={drag.cancel}
      />
    </View>
  );
}

/** The room of a grip on a card that has none, so its mark lines up with the other cards'. */
export function GripRoom({ count }: { count: number }) {
  return count < 2 ? null : <View style={styles.grip} />;
}

const styles = StyleSheet.create({
  // Against the card's border and as tall as its row, which makes it easy to touch.
  grip: {
    width: GRIP_WIDTH,
    alignSelf: "stretch",
    marginVertical: -CARD_PADDING,
    marginLeft: -CARD_PADDING,
    marginRight: -GRIP_OVERLAP,
  },
  handle: { flex: 1 },
});
