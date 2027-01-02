import { useFolderPosition, type FolderPosition, usePathPreview } from "@upriv/shared/react";
import { useRef, useState } from "react";
import { StyleSheet, View, type StyleProp, type TextInput, type ViewStyle } from "react-native";
import { ROW_NAME_MAX_CHARS } from "@upriv/shared";
import { PathField } from "@/components/PathField";
import { ThemedInput } from "@/components/settings/settingsFields";
import { Button } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { CARD_PADDING } from "./parts";
import { shownPath } from "./shownPath";

/** How a row's folder changes: picked on this phone, typed for another device. */
export type RowFolderEdit =
  | {
      kind: "picked";
      /** The folder the row holds now; empty until one is picked. */
      path: string;
      /** Why the folder cannot change now (an open vault holds it); `null` when it can. */
      held: string | null;
      onPick: () => void;
    }
  | {
      kind: "typed";
      path: string;
      /** What Save writes when the field shows a shorter form (a phone's address). */
      storedAs?: string;
      onPath: (path: string) => void;
    };

/** How soon after a typed move a field that loses the focus lost it to the move. */
const MOVE_BLUR_MS = 500;

/**
 * A choice's place in the order, as a number the person types. React Native
 * moves a card up by taking it out of the screen and putting it back, and
 * Android then takes the focus from its field and closes the keyboard, so the
 * field takes the focus again and goes on from the digit just typed.
 */
function PositionField({
  position,
  style,
}: {
  position: FolderPosition;
  style: StyleProp<ViewStyle>;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const input = useRef<TextInput>(null);
  const movedAt = useRef(-Infinity);
  /** The focus stays from one digit to the next, which then joins the number. */
  const [typing, setTyping] = useState(false);
  const field = useFolderPosition({
    ...position,
    move: (place) => {
      movedAt.current = Date.now();
      position.move(place);
    },
  });
  return (
    <View style={style}>
      <Text style={[typography.caption, styles.label, { color: colors.onSurfaceVariant }]}>
        {t("folder_list.field.position")}
      </Text>
      <ThemedInput
        accessibilityLabel={t("folder_list.field.position")}
        ref={input}
        keyboardType="number-pad"
        selectTextOnFocus={!typing}
        value={field.value}
        onChangeText={(text) => {
          setTyping(true);
          field.change(text);
        }}
        onBlur={() => {
          if (Date.now() - movedAt.current < MOVE_BLUR_MS) {
            movedAt.current = -Infinity;
            input.current?.focus();
            return;
          }
          setTyping(false);
          field.onBlur();
        }}
      />
    </View>
  );
}

/** The editor of a fixed choice: its place is all the person changes. */
export function PositionEditor({ position }: { position: FolderPosition }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.editor, { borderTopColor: colors.outlineVariant }]}>
      <PositionField position={position} style={styles.placeField} />
    </View>
  );
}

/**
 * A row's name, place, and folder, edited in place under its text (desktop
 * `RowEditor` parity). The folder itself holds the name, so a name that
 * cannot change now (`nameHeld`) is read only, with why. This phone's folder
 * is a storage-access grant, so it is picked, never typed: its field shows
 * the folder it holds, read-only with its open button, and Choose folder
 * beside it. Another device's folder is text checked against that device's
 * system. Each edit goes to the window's draft at once, and the window's own
 * Save, Apply, or Continue writes it; Edit in the row's menu closes the
 * fields again.
 */
export function RowEditor({
  position,
  name,
  nameHeld,
  onName,
  folder,
}: {
  position: FolderPosition;
  name: string;
  /** Why the name cannot change now; `null` when it can. */
  nameHeld: string | null;
  onName: (name: string) => void;
  folder: RowFolderEdit;
}) {
  const { t } = useTranslation();
  const preview = usePathPreview(folder.path, folder.kind === "picked");
  const stored = (folder.kind === "typed" ? folder.storedAs : undefined) ?? preview?.stored;
  const { colors, typography } = useTheme();
  const label = [typography.caption, styles.label, { color: colors.onSurfaceVariant }];

  return (
    <View style={[styles.editor, { borderTopColor: colors.outlineVariant }]}>
      <View style={styles.line}>
        <View style={[styles.field, styles.fill]}>
          <Text style={label}>{t("folder_list.field.name")}</Text>
          <ThemedInput
            value={name}
            maxLength={ROW_NAME_MAX_CHARS}
            editable={nameHeld === null}
            placeholder={t("folder_list.field.name_placeholder")}
            accessibilityLabel={t("folder_list.field.name")}
            returnKeyType="done"
            blurOnSubmit
            onChangeText={onName}
          />
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {nameHeld ?? t("folder_list.name.shared")}
          </Text>
        </View>
        {position.count > 1 ? (
          <PositionField position={position} style={styles.placeField} />
        ) : null}
      </View>
      <View style={styles.field}>
        <Text style={label}>{t("folder_list.field.path")}</Text>
        {folder.kind === "typed" ? (
          <ThemedInput
            mono
            value={folder.path}
            placeholder={t("modal.folder_field.placeholder")}
            accessibilityLabel={t("folder_list.field.path")}
            // A new row opens on its path: the step it still lacks.
            autoFocus={!folder.path.trim()}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={folder.onPath}
          />
        ) : (
          <>
            <PathField
              value={folder.path.trim() ? shownPath(folder.path) : ""}
              openPath={folder.path}
              editable={false}
              placeholder={t("vault.create.action.choose_folder")}
            />
            {folder.held ? (
              <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
                {folder.held}
              </Text>
            ) : (
              <Button
                label={t("modal.app_settings.action.choose_folder")}
                size="sm"
                variant="secondary"
                icon="folder"
                onPress={folder.onPick}
                style={styles.start}
              />
            )}
          </>
        )}
        {stored && stored !== folder.path.trim() ? (
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {t("folder_list.stored", { path: stored })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  editor: {
    marginTop: CARD_PADDING,
    paddingTop: CARD_PADDING,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
  },
  line: { flexDirection: "row", gap: spacing.md },
  fill: { flex: 1 },
  field: { gap: spacing.xs },
  placeField: { width: 80, gap: spacing.xs },
  label: { fontWeight: "500" },
  start: { alignSelf: "flex-start" },
});
