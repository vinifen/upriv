import { StyleSheet, Text, View } from "react-native";
import { formatBytes, OVERWRITE_PROGRESS } from "@upriv/shared";
import type { OverwriteWindow } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { SwitchRow } from "@/components/settings";
import {
  Button,
  IconButton,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
} from "@/components/ui";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { useTranslation } from "@/i18n";

export function OverwriteModal({ state }: { state: OverwriteWindow }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { job, preview, picking } = state;
  if (!state.open) return null;
  const detail = [typography.caption, { color: colors.onSurfaceVariant }];
  return (
    <Modal
      open
      title={t("overwrite.title")}
      titleIcon="trash"
      size="form"
      onClose={state.close}
      footer={
        <ModalFooterActions layout="dialog">
          {job ? (
            <JobStopButton
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={state.stop}
            />
          ) : (
            <Button
              variant="danger"
              disabled={!state.ready}
              onPress={state.submit}
              label={t("overwrite.submit")}
            />
          )}
        </ModalFooterActions>
      }
    >
      <View style={styles.body}>
        {job ? (
          <>
            <JobProgressBar
              progress={job.progress}
              startedAt={job.startedAt}
              label={t("overwrite.title")}
              copy={OVERWRITE_PROGRESS}
            />
            {!!state.progress && <Text style={detail}>{state.progress}</Text>}
          </>
        ) : (
          <>
            <Text style={detail}>{t("overwrite.local")}</Text>
            <View style={styles.choices}>
              <Button
                variant="secondary"
                disabled={picking}
                onPress={() => void state.pick(false)}
                label={t("overwrite.files")}
              />
              <Button
                variant="secondary"
                disabled={picking}
                onPress={() => void state.pick(true)}
                label={t("overwrite.folder")}
              />
            </View>
          </>
        )}
        {state.items.map(({ path, label }, i) => {
          const item = preview?.items[i];
          return (
            <View key={path} style={styles.row}>
              {item && (
                <Icon
                  name={item.folder ? "folder" : "file"}
                  size={18}
                  color={colors.onSurfaceVariant}
                />
              )}
              <Text style={[typography.body, styles.name, { color: colors.onSurface }]}>
                {label}
              </Text>
              {item && <Text style={detail}>{formatBytes(item.bytes)}</Text>}
              {!job && (
                <IconButton
                  icon="remove"
                  label={t("overwrite.remove", { name: label })}
                  disabled={picking}
                  onPress={() => state.remove(i)}
                />
              )}
            </View>
          );
        })}
        {preview && (
          <Text style={[typography.body, { color: colors.onSurface }]}>{state.summary}</Text>
        )}
        <Text style={[typography.body, { color: colors.onErrorContainer }]}>{state.warning}</Text>
        {state.places.map((place) => (
          <Text key={place} selectable style={[typography.body, { color: colors.onSurface }]}>
            {place}
          </Text>
        ))}
        {state.notes.map((note) => (
          <Text key={note} style={[typography.body, { color: colors.onSurface }]}>
            {note}
          </Text>
        ))}
        <Text style={detail}>
          {t("overwrite.limits")} {t("overwrite.android_folders")}
        </Text>
        {!!state.error && (
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {state.error}
          </Text>
        )}
        {state.failures.map((name) => (
          <Text key={name} selectable style={detail}>
            {name}
          </Text>
        ))}
        {state.moreFailures && (
          <Button
            variant="secondary"
            onPress={state.showMoreFailures}
            label={t("overwrite.more_failures")}
          />
        )}
        {state.canRetry && (
          <Button
            variant="secondary"
            disabled={picking}
            onPress={state.retry}
            label={t("action.retry")}
          />
        )}
        {state.confirmable && (
          <SwitchRow
            label={t("overwrite.confirm")}
            value={state.confirmed}
            disabled={picking}
            onValueChange={state.setConfirmed}
          />
        )}
      </View>
    </Modal>
  );
}
const styles = StyleSheet.create({
  body: { gap: spacing.md },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  name: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
});
