import { useState } from "react";
import { StyleSheet, View } from "react-native";
import {
  deviceName,
  unreachablePlainRecord,
  unreachablePlainRecordI18nKey,
  type PlainRecordForget,
  type VaultListItem,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import { Button } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface VaultPlainRecordLineProps {
  vault: VaultListItem;
  /** Check the recorded folders again (a list refresh). */
  onRetry: () => void;
  /** Drop the record: its files stay where they are. */
  onForget: (vault: VaultListItem, forget: PlainRecordForget) => void;
}

/**
 * A plain-text folder on record keeps the vault from opening while this
 * phone cannot reach it, or while Upriv cannot read where it is: the row
 * names its device and folder, with Retry, or says the record does not read.
 * Forget asks first.
 */
export function VaultPlainRecordLine({ vault, onRetry, onForget }: VaultPlainRecordLineProps) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const [asking, setAsking] = useState(false);
  const record = vault.plainRecordUnreadable
    ? null
    : unreachablePlainRecord(vault.plainRecords ?? []);
  if (!vault.plainRecordUnreadable && !record) return null;
  const forget: PlainRecordForget = record ? { token: record.token } : { unreadable: true };
  const message = !record
    ? t("plain.record.unreadable")
    : t(unreachablePlainRecordI18nKey(record), {
        device: deviceName(record.device.id, record.device.system, deviceRegistry, t),
        path: shownPath(record.path),
      });
  return (
    // A tap here acts on the record, never on the row.
    <View style={styles.line} onStartShouldSetResponder={() => true}>
      <Text
        accessibilityRole="alert"
        style={[typography.caption, { color: colors.onErrorContainer }]}
      >
        {asking ? t("plain.record.forget_confirm") : message}
      </Text>
      <View style={styles.actions}>
        {asking ? (
          <>
            <Button
              label={t("plain.record.forget")}
              variant="danger"
              size="sm"
              onPress={() => {
                setAsking(false);
                onForget(vault, forget);
              }}
            />
            <Button
              label={t("action.cancel")}
              variant="ghost"
              size="sm"
              onPress={() => setAsking(false)}
            />
          </>
        ) : (
          <>
            {record ? (
              <Button label={t("action.retry")} variant="secondary" size="sm" onPress={onRetry} />
            ) : null}
            <Button
              label={t("plain.record.forget")}
              variant="ghost"
              size="sm"
              onPress={() => setAsking(true)}
            />
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  line: { gap: spacing.xs, minWidth: 0 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
});
