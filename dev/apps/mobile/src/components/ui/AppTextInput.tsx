import { forwardRef } from "react";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- the one place that makes it
import { TextInput, type TextInputProps } from "react-native";
import { getUprivCoreNative } from "upriv-core";

/**
 * Every text field of the app. What is typed in Upriv, a password or a file's
 * text, is asked to stay out of what the keyboard learns; React Native has no
 * prop for it, so the native module sets it once the field has the focus.
 */
export const AppTextInput = forwardRef<TextInput, TextInputProps>(function AppTextInput(
  { onFocus, ...props },
  ref,
) {
  return (
    <TextInput
      ref={ref}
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
