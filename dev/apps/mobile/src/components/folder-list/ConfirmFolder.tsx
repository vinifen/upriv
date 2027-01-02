import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Button } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { nativePickedTrees } from "@/platform/native/pickedTrees";
import { safHasGrant } from "@/platform/native/safDataFolder";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { RowConfirm } from "./parts";
import { shownPath } from "./shownPath";

interface Props {
  /** The row's folder: a phone address another device may have typed. */
  path: string;
  /** Open the storage picker on `initial`, then hand the folder picked to `apply`. */
  pick: (apply: (picked: string) => void, initial?: string) => void;
  /** The person confirmed this folder for the row: its own, or another one. */
  accept: (path: string) => void;
}

/**
 * Whether this phone holds no grant for `path` (typed on another device, or a
 * grant revoked), and what says the person gave one. False while the grant is
 * held or cannot be checked: the row's status reports a folder that is away.
 */
export function useGrantMissing(path: string | null): [boolean, () => void] {
  const [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    if (path === null) return;
    let active = true;
    void safHasGrant(path)
      .then((granted) => {
        if (active) setMissing(granted === false ? path : null);
      })
      .catch(() => {
        /* The ordinary folder status reports probe failures. */
      });
    return () => {
      active = false;
    };
  }, [path]);
  return [path !== null && missing === path, () => setMissing(null)];
}

/**
 * A row whose folder this phone holds no grant for (`useGrantMissing`): a line
 * saying so and Confirm, which opens the picker on that folder. Picking it
 * takes the grant; picking another asks once whether to use that one instead.
 */
export function ConfirmFolder({ path, pick, accept }: Props) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const [alternate, setAlternate] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pending.current) nativePickedTrees.forget(pending.current);
      pending.current = null;
    };
  }, []);
  const confirm = (folder: string) => {
    // A confirmed pick becomes part of the folder draft, just like Add folder.
    pending.current = null;
    accept(folder);
  };
  return (
    <View style={styles.confirm}>
      <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
        {t("folder_list.status.confirm_here")}
      </Text>
      {alternate ? (
        <RowConfirm
          question={t("folder_list.confirm_alternate") + " " + shownPath(alternate)}
          confirmLabel={t("folder_list.action.confirm_here")}
          onConfirm={() => confirm(alternate)}
          onCancel={() => {
            nativePickedTrees.forget(alternate);
            pending.current = null;
            setAlternate(null);
          }}
        />
      ) : (
        <Button
          size="sm"
          variant="secondary"
          style={styles.end}
          label={t("folder_list.action.confirm_here")}
          onPress={() =>
            pick((folder) => {
              if (!mounted.current) {
                nativePickedTrees.forget(folder);
              } else if (folder === path) {
                confirm(folder);
              } else {
                pending.current = folder;
                setAlternate(folder);
              }
            }, path)
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  confirm: { gap: spacing.sm, marginTop: spacing.sm },
  end: { alignSelf: "flex-end" },
});
