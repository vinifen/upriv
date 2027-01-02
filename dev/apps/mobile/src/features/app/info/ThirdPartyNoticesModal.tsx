import { useCallback, useEffect, useRef, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { useOperationLimit } from "@upriv/shared/react";
import { getUprivCoreNative } from "upriv-core";
import { Button, ContentSkeleton, Modal } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

/** Lines in each item of the list: the notices are too long for one text view. */
const LINES_PER_ITEM = 40;

type Notices =
  | { kind: "loading" }
  | { kind: "ready"; items: string[] }
  | { kind: "failed" }
  /** Expo Go: no native module, so no assets of Upriv's build. */
  | { kind: "unavailable" };

function noticeItems(text: string): string[] {
  const lines = text.split("\n");
  const items: string[] = [];
  for (let start = 0; start < lines.length; start += LINES_PER_ITEM) {
    items.push(lines.slice(start, start + LINES_PER_ITEM).join("\n"));
  }
  return items;
}

/** The third-party notices the APK carries, read from its assets. */
export function ThirdPartyNoticesModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const [notices, setNotices] = useState<Notices>({ kind: "loading" });
  const generation = useRef(0);

  const load = useCallback(() => {
    const gen = ++generation.current;
    const native = getUprivCoreNative();
    if (!native) {
      setNotices({ kind: "unavailable" });
      return;
    }
    setNotices({ kind: "loading" });
    native.thirdPartyNotices().then(
      (text) => {
        if (generation.current === gen) setNotices({ kind: "ready", items: noticeItems(text) });
      },
      () => {
        if (generation.current === gen) setNotices({ kind: "failed" });
      },
    );
  }, []);

  useEffect(() => {
    if (open) load();
    else generation.current += 1;
  }, [open, load]);

  const limit = useOperationLimit(open && notices.kind === "loading");
  useEffect(() => {
    if (!limit.timedOut) return;
    generation.current += 1;
    setNotices({ kind: "failed" });
  }, [limit.timedOut]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("modal.third_party_notices.title")}
      titleIcon="info"
      size="page"
      bodyScroll={notices.kind !== "ready"}
    >
      {notices.kind === "ready" ? (
        <FlatList
          data={notices.items}
          keyExtractor={(_, index) => String(index)}
          renderItem={({ item }) => (
            <Text selectable style={[typography.mono, { color: colors.onSurface }]}>
              {item}
            </Text>
          )}
          initialNumToRender={4}
          nestedScrollEnabled
        />
      ) : notices.kind === "unavailable" ? (
        <Text style={[typography.bodyMuted, { color: colors.onSurfaceVariant }]}>
          {t("modal.third_party_notices.unavailable")}
        </Text>
      ) : notices.kind === "failed" ? (
        <View style={styles.errorWrap}>
          <Text style={[typography.bodyMuted, { color: colors.onSurfaceVariant }]}>
            {t("modal.info.load_error")}
          </Text>
          <Button variant="ghost" size="sm" label={t("modal.info.action.retry")} onPress={load} />
        </View>
      ) : (
        <ContentSkeleton label={t("modal.info.loading")} />
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  errorWrap: {
    gap: spacing.md,
  },
});
