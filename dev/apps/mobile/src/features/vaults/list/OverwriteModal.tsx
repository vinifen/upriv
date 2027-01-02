import { StyleSheet, View } from "react-native";
import { OVERWRITE_PROGRESS } from "@upriv/shared";
import type { OverwriteWindow } from "@upriv/shared/react";
import { SwitchRow } from "@/components/settings";
import { Button, JobProgressBar, JobStopButton, Modal, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { useTranslation } from "@/i18n";
import { ChosenItemList, ChosenItemsPicker } from "./ChosenItems";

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
            <ChosenItemsPicker disabled={picking} onPick={(kind) => void state.pick(kind)} />
          </>
        )}
        <ChosenItemList
          items={state.rows}
          disabled={picking}
          onRemove={job ? undefined : state.remove}
        />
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
});
