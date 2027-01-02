import { FlatList, StyleSheet, View } from "react-native";
import {
  IMPORT_BLOCK_REASON_I18N,
  importBlockedCopy,
  importBlockedUnnamed,
  type ImportBlockedItem,
  type ImportBlockedReport,
} from "@upriv/shared";
import { Button, Modal, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface ImportBlockedModalProps {
  /** `null` while no import has a question or items to name. */
  report: ImportBlockedReport | null;
  /** Import again, with the answer of the window's button (`importAnswer`). A question needs it. */
  onProceed?: () => void;
  /** Closed: an import that asked stays cancelled. */
  onClose: () => void;
}

/**
 * What an import asks before it imports anything, or the items it left out
 * (desktop `ImportBlockedModal` parity). Items are named with why, from the
 * chosen file or folder; a folder none of whose files got in is one line with
 * its count. The list is virtualized, so its 1,000 lines stay smooth on a
 * slow phone, and a line counts the items no line covers. Refused, nothing was
 * imported: the person cancels or imports without them, and when the chosen
 * item itself is one, only Close is left. An archive that unpacks to a lot of
 * data lists nothing: the person cancels or imports it anyway. Left out, the
 * rest is in the vault, and the window only reports them. Stopped, it says the
 * import stopped and counts the files the stop kept out (`importBlockedCopy`).
 */
export function ImportBlockedModal({ report, onProceed, onClose }: ImportBlockedModalProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const blocked = report && report.stage !== "large" ? report.blocked : null;
  const more = blocked ? importBlockedUnnamed(blocked) : 0;
  const copy = report ? importBlockedCopy(report) : null;
  const title = copy ? t(copy.title) : "";
  const renderLine = ({ item, index }: { item: ImportBlockedItem; index: number }) => (
    <View
      style={[
        styles.item,
        { backgroundColor: colors.surfaceContainer },
        index === 0
          ? styles.firstItem
          : { borderTopColor: colors.outlineVariant, borderTopWidth: 1 },
        index + 1 === blocked?.items.length ? styles.lastItem : null,
      ]}
    >
      <Text style={[typography.mono, { color: colors.onSurface }]}>{item.path}</Text>
      {item.files !== undefined ? (
        <Text style={[typography.caption, { color: colors.onSurface }]}>
          {item.files === 1
            ? t("modal.import_blocked.folder_nothing_one")
            : t("modal.import_blocked.folder_nothing", { count: String(item.files) })}
        </Text>
      ) : null}
      <Text style={typography.caption}>{t(IMPORT_BLOCK_REASON_I18N[item.reason])}</Text>
    </View>
  );
  const intro = copy ? (
    <View style={styles.header}>
      <Text style={typography.bodyMuted}>{t(copy.body.key, copy.body.params)}</Text>
      {copy.count ? (
        <Text style={[typography.body, { color: colors.onSurface }]}>
          {t(copy.count.key, copy.count.params)}
        </Text>
      ) : null}
    </View>
  ) : null;
  return (
    <Modal
      open={report !== null}
      title={title}
      titleIcon="warning"
      size="form"
      contextTitle={report?.vaultName}
      onClose={onClose}
      bodyScroll={false}
      footer={
        <ModalFooterActions layout="dialog">
          {copy?.proceed && onProceed ? (
            <>
              <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
              <Button label={t(copy.proceed)} variant="primary" size="sm" onPress={onProceed} />
            </>
          ) : (
            <Button label={t("action.close")} variant="primary" size="sm" onPress={onClose} />
          )}
        </ModalFooterActions>
      }
    >
      {blocked && copy ? (
        <FlatList
          accessibilityLabel={title}
          style={styles.list}
          data={blocked.items}
          keyExtractor={(item, index) => `${index}:${item.path}`}
          renderItem={renderLine}
          initialNumToRender={30}
          ListHeaderComponent={intro}
          ListFooterComponent={
            more > 0 || copy.notReached ? (
              <View style={styles.footer}>
                {more > 0 ? (
                  <Text style={typography.caption}>
                    {more === 1
                      ? t("modal.import_blocked.more_one")
                      : t("modal.import_blocked.more", { count: String(more) })}
                  </Text>
                ) : null}
                {copy.notReached ? (
                  <Text style={[typography.body, { color: colors.onSurface }]}>
                    {t(copy.notReached.key, copy.notReached.params)}
                  </Text>
                ) : null}
              </View>
            ) : null
          }
        />
      ) : (
        intro
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  list: { flexShrink: 1 },
  header: { gap: spacing.md, paddingBottom: spacing.md },
  item: { gap: spacing.xs, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  firstItem: { borderTopLeftRadius: radii.md, borderTopRightRadius: radii.md },
  lastItem: { borderBottomLeftRadius: radii.md, borderBottomRightRadius: radii.md },
  footer: { gap: spacing.sm, paddingTop: spacing.md },
});
