import { type ReactNode, useEffect } from "react";
import { Keyboard, StyleSheet, View } from "react-native";
import type { CloseQuestion } from "@upriv/shared/react";
import { spacing } from "@/theme/tokens";
import { useTapNotPan } from "./ScrimDismiss";

interface SavingFieldsProps {
  /** What the fields hold is being saved: none of them changes until it ends. */
  saving: boolean;
  /** The save has run long enough to show, so a quick one never flashes. */
  slow: boolean;
  /** A touch on the fields takes an open question back. */
  question: CloseQuestion;
  children: ReactNode;
}

/** The fields of a window with a Save. */
export function SavingFields({ saving, slow, question, children }: SavingFieldsProps) {
  const touch = useTapNotPan(question.keepEditing, question.asking);
  useEffect(() => {
    if (saving) Keyboard.dismiss();
  }, [saving]);
  return (
    <View
      style={[styles.fields, saving && slow ? styles.waiting : null]}
      pointerEvents={saving ? "none" : "auto"}
      importantForAccessibility={saving ? "no-hide-descendants" : "auto"}
      {...touch}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  fields: { gap: spacing.sm, paddingBottom: spacing.sm },
  waiting: { opacity: 0.6 },
});
