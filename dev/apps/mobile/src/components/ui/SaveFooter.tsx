import { useEffect } from "react";
import { AccessibilityInfo } from "react-native";
import type { CloseQuestion } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { Button } from "./Button";
import { FooterFailure } from "./FooterFailure";
import { Text } from "./Text";
import { WindowFooter } from "./WindowFooter";

interface SaveFooterProps {
  save: {
    busy: boolean;
    /** The save has run long enough to show. */
    slow: boolean;
    /** Why the last one failed. */
    failure: string | null;
    /** False while the one that runs is of something else than what the window shows. */
    saving?: boolean;
    /** The last one went through, and nothing was edited since. */
    saved?: boolean;
    /** What it has to say. */
    notice?: string | null;
  };
  question: CloseQuestion;
  canSave: boolean;
  onSave: () => void;
}

/** The footer of a window with a Save, which one press runs, and how that save goes. */
export function SaveFooter({ save, question, canSave, onSave }: SaveFooterProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { saved = false } = save;
  useEffect(() => {
    if (saved) AccessibilityInfo.announceForAccessibility(t("action.saved"));
  }, [saved, t]);

  const line = save.busy ? (
    save.slow ? (
      <Text style={typography.bodyMuted}>
        {t(save.saving === false ? "action.saving_other" : "action.saving")}
      </Text>
    ) : null
  ) : save.failure ? (
    <FooterFailure>{save.failure}</FooterFailure>
  ) : save.notice ? (
    <Text style={[typography.caption, { color: colors.onSurface }]}>{save.notice}</Text>
  ) : null;

  return (
    <WindowFooter question={question} line={line}>
      <Button
        variant="primary"
        label={t(saved ? "action.saved" : "action.save")}
        disabled={!canSave || save.busy}
        onPress={onSave}
      />
    </WindowFooter>
  );
}
