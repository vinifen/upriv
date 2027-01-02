import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { CloseQuestion } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Button } from "./Button";
import { ModalFooterActions } from "./ModalFooterActions";
import { Text } from "./Text";

interface WindowFooterProps {
  question: Pick<CloseQuestion, "asking" | "keepEditing" | "discard">;
  /** What the window says above its buttons. */
  line: ReactNode;
  /** Its buttons, the main one first. */
  children: ReactNode;
}

/** The footer of a window with edits: leaving them unsaved asks here, in the place of its buttons. */
export function WindowFooter({ question, line, children }: WindowFooterProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const shown = question.asking ? (
    <Text style={typography.bodyMuted}>{t("modal.unsaved.question")}</Text>
  ) : (
    line
  );
  return (
    <View style={styles.footer}>
      {shown ? (
        <View accessibilityLiveRegion="polite" style={styles.line}>
          {shown}
        </View>
      ) : null}
      <ModalFooterActions layout="confirm">
        {question.asking ? (
          <>
            <Button
              variant="danger"
              label={t("modal.unsaved.discard")}
              onPress={question.discard}
            />
            <Button
              variant="ghost"
              label={t("modal.unsaved.keep_editing")}
              onPress={question.keepEditing}
            />
          </>
        ) : (
          children
        )}
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  footer: { gap: spacing.sm },
  line: { gap: spacing.xs },
});
