import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import type { DataFolderPrimaryAction, I18nKey } from "@upriv/shared";
import { Button } from "@/components/ui";
import { ModalFooterActions } from "@/components/ui/ModalFooterActions";
import { Text } from "@/components/ui/Text";
import { useOperationLimit } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface DataFolderConfirmFooterProps {
  busy: boolean;
  /** The first folder still misses its step (a check, a path, …), or nothing changed. */
  blocked: boolean;
  confirmOpen: boolean;
  /** What the primary action does, said above it before the press. */
  notes?: readonly string[];
  /** What confirming does, said while the second press is asked for. */
  confirmNotes?: readonly string[];
  /**
   * The Gate's Setup uses Continue; the Data folder window uses Apply.
   * @default "continue"
   */
  primaryAction?: DataFolderPrimaryAction;
  /** Shown above the primary when not confirming (e.g. folder inspect in progress). */
  idleStatusKey?: I18nKey;
  /** The tap on the primary: it runs, or asks for a second tap (`confirmOpen`). */
  onRequestPrimary: () => void;
  /** The second tap. */
  onConfirmPrimary: () => void;
  onCancelConfirm: () => void;
  /** `OPERATION_LIMIT_MS` passed while `busy` — parent must clear busy and surface retry/error. */
  onBusyTimeout?: () => void;
}

/**
 * The primary action of a data folder window, with what it does above it and,
 * while `confirmOpen`, the second tap that runs it.
 */
export function DataFolderConfirmFooter({
  busy,
  blocked,
  confirmOpen,
  notes = [],
  confirmNotes = [],
  primaryAction = "continue",
  idleStatusKey,
  onRequestPrimary,
  onConfirmPrimary,
  onCancelConfirm,
  onBusyTimeout,
}: DataFolderConfirmFooterProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const primaryDisabled = busy || blocked;
  const isApply = primaryAction === "apply";
  const showIdleStatus = !confirmOpen && idleStatusKey != null;
  const limit = useOperationLimit(busy);
  const timedOutNotified = useRef(false);

  useEffect(() => {
    if (!busy) {
      timedOutNotified.current = false;
      return;
    }
    if (!limit.timedOut || timedOutNotified.current) return;
    timedOutNotified.current = true;
    onBusyTimeout?.();
  }, [limit.timedOut, busy, onBusyTimeout]);

  return (
    <View style={styles.wrap}>
      <View accessibilityLiveRegion="polite">
        {confirmOpen ? (
          <View style={styles.notes}>
            <Text style={typography.bodyMuted}>
              {t(
                isApply
                  ? "modal.data_folder.apply_confirm"
                  : "modal.data_folder_gate.continue_confirm",
              )}
            </Text>
            {confirmNotes.map((note) => (
              <Text key={note} style={[typography.caption, { color: colors.onErrorContainer }]}>
                {note}
              </Text>
            ))}
          </View>
        ) : showIdleStatus ? (
          <Text style={typography.bodyMuted} accessibilityRole="text">
            {t(idleStatusKey!)}
          </Text>
        ) : busy && limit.visible ? (
          <Text style={typography.bodyMuted}>{t("modal.data_folder_setup.busy")}</Text>
        ) : notes.length > 0 ? (
          <View style={styles.notes}>
            {notes.map((note) => (
              <Text key={note} style={typography.bodyMuted}>
                {note}
              </Text>
            ))}
          </View>
        ) : null}
      </View>

      <ModalFooterActions layout="confirm">
        <Button
          variant="primary"
          label={
            confirmOpen
              ? t(
                  isApply
                    ? "modal.data_folder.apply_confirm_action"
                    : "modal.data_folder_gate.continue_confirm_action",
                )
              : t(isApply ? "action.apply" : "action.continue")
          }
          busy={busy}
          disabled={primaryDisabled}
          onPress={confirmOpen ? onConfirmPrimary : onRequestPrimary}
        />
        {confirmOpen ? (
          <Button
            variant="ghost"
            label={t("action.cancel")}
            disabled={busy}
            onPress={onCancelConfirm}
          />
        ) : null}
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.md },
  notes: { gap: spacing.xs },
});
