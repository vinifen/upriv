import { forwardRef } from "react";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- the one place that makes it
import { TextInput, type TextInputProps } from "react-native";
import { getUprivCoreNative } from "upriv-core";
import { useTextMetricsMark } from "@/lib/textMetrics";

/** Far above any letter size a phone offers, so as a limit it never holds. */
const NO_LETTER_SIZE_LIMIT = 100;

/**
 * Every text field of the app. What is typed in Upriv, a password or a file's
 * text, is asked to stay out of what the keyboard learns; React Native has no
 * prop for it, so the native module sets it once the field has the focus. Its
 * letters follow the phone's letter size: Android works them out again when
 * the limit of their size changes, and only then. That also gives the field
 * the text of its props again, so one that keeps its own text starts over.
 */
export const AppTextInput = forwardRef<TextInput, TextInputProps>(function AppTextInput(
  { onFocus, ...props },
  ref,
) {
  const mark = useTextMetricsMark();
  return (
    <TextInput
      ref={ref}
      maxFontSizeMultiplier={mark === null ? undefined : NO_LETTER_SIZE_LIMIT + mark}
      {...props}
      onFocus={(event) => {
        void getUprivCoreNative()
          ?.keepOutOfKeyboardLearning(event.nativeEvent.target)
          .catch(() => undefined);
        onFocus?.(event);
      }}
    />
  );
});
