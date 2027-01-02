import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getUprivCoreNative } from "upriv-core";
import {
  Pressable,
  Switch,
  StyleSheet,
  findNodeHandle,
  type TextInput,
  View,
  type TextInputProps,
} from "react-native";
import { AppTextInput } from "@/components/ui/AppTextInput";
import { Icon } from "@/components/icons";
import { Text } from "@/components/ui/Text";
import { noteIdleActivity } from "@/lib/idleActivity";
import { copySensitivePassword } from "@/lib/passwordClipboard";
import { useOptionalClipboardService } from "@/platform/services";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { controlFocusRing, radii, spacing } from "@/theme/tokens";
import {
  PASSWORD_SPACE_I18N_KEYS,
  displayNameErrorMessage,
  findPasswordSpace,
  liveDisplayNameError,
  type ErrorMessage,
} from "@upriv/shared";

const COPIED_FEEDBACK_MS = 1600;
/** Vertical touch slop without overlapping the adjacent Copy / Show buttons horizontally. */
const PASSWORD_ACTION_HIT_SLOP = { top: 6, bottom: 6, left: 0, right: 0 } as const;

export function FieldLabel({
  children,
  disabled = false,
}: {
  children: string;
  disabled?: boolean;
}) {
  const { colors, typography } = useTheme();
  return (
    <Text
      style={[
        typography.body,
        { color: colors.onSurface, fontWeight: "500" },
        disabled ? styles.labelDisabled : null,
      ]}
    >
      {children}
    </Text>
  );
}

export function FieldLabelRow({
  label,
  disabled = false,
  action,
}: {
  label: string;
  disabled?: boolean;
  action?: ReactNode;
}) {
  return (
    <View style={styles.labelRow}>
      <View style={styles.labelRowMain}>
        <FieldLabel disabled={disabled}>{label}</FieldLabel>
      </View>
      {action}
    </View>
  );
}

/**
 * Compact action placed on the label row of new-password fields so it stays
 * distinct from the Show/Hide and Copy buttons inside `PasswordInput`.
 */
export function GeneratePasswordButton({
  disabled = false,
  busy = false,
  onPress,
}: {
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
}) {
  const { colors, typography } = useTheme();
  const { t } = useTranslation();
  const isDisabled = disabled || busy;
  return (
    <Pressable
      disabled={isDisabled}
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={t("action.generate_password_label")}
      style={({ pressed }) => [
        styles.generateBtn,
        pressed && !isDisabled ? { backgroundColor: colors.surfaceContainerHighest } : null,
        isDisabled ? styles.labelDisabled : null,
      ]}
    >
      <Icon name="refresh" size={14} color={colors.accent} />
      <Text style={[typography.caption, { color: colors.accent, fontWeight: "500" }]}>
        {t("action.generate_password")}
      </Text>
    </Pressable>
  );
}

export function FieldHint({
  children,
  disabled = false,
}: {
  children: string;
  disabled?: boolean;
}) {
  const { colors, typography } = useTheme();
  return (
    <Text
      style={[
        typography.caption,
        { color: colors.onSurfaceVariant },
        disabled ? styles.labelDisabled : null,
      ]}
    >
      {children}
    </Text>
  );
}

export const ThemedInput = forwardRef<
  TextInput,
  TextInputProps & { mono?: boolean; disabled?: boolean }
>(function ThemedInput(
  { mono, style, editable = true, disabled = false, onFocus, onBlur, onChangeText, ...rest },
  ref,
) {
  const { colors, typography } = useTheme();
  const [focused, setFocused] = useState(false);
  const fill = colors.surfaceContainerHighest;
  const isEditable = editable && !disabled;
  return (
    <AppTextInput
      ref={ref}
      collapsable={false}
      placeholderTextColor={colors.onSurfaceVariant}
      importantForAutofill="no"
      {...rest}
      editable={isEditable}
      blurOnSubmit={rest.blurOnSubmit ?? false}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        onBlur?.(event);
      }}
      onChangeText={(text) => {
        noteIdleActivity();
        onChangeText?.(text);
      }}
      style={[
        mono ? typography.mono : typography.body,
        styles.input,
        {
          backgroundColor: fill,
          color: colors.onSurface,
          opacity: disabled ? 0.6 : 1,
        },
        style,
        controlFocusRing(colors.accent, fill, focused && isEditable),
      ]}
      underlineColorAndroid="transparent"
    />
  );
});

/**
 * Masked field with copy (when filled) and show/hide inside the same chrome as
 * desktop `PasswordInput`. It says where what it holds has a space, since
 * nobody sees it.
 */
export const PasswordInput = forwardRef<
  TextInput,
  Omit<TextInputProps, "secureTextEntry"> & {
    disabled?: boolean;
    invalid?: boolean;
    /** It repeats the password typed above it, whose field already says where its spaces are. */
    confirmation?: boolean;
  }
>(function PasswordInput(
  {
    style,
    editable = true,
    disabled = false,
    invalid = false,
    confirmation = false,
    onFocus,
    onBlur,
    onChangeText,
    ...rest
  },
  ref,
) {
  const { colors, typography } = useTheme();
  const { t } = useTranslation();
  const clipboard = useOptionalClipboardService();
  const [visible, setVisible] = useState(false);
  const [focused, setFocused] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const copyReqRef = useRef(0);
  const inputRef = useRef<TextInput>(null);
  useImperativeHandle<TextInput | null, TextInput | null>(ref, () => inputRef.current, []);
  const fill = colors.surfaceContainerHighest;
  const isEditable = editable && !disabled;
  const textValue = typeof rest.value === "string" ? rest.value : "";
  const hasValue = textValue.length > 0;
  const space = confirmation ? null : findPasswordSpace(textValue);

  useEffect(() => {
    copyReqRef.current += 1;
    setCopied(false);
    setCopyFailed(false);
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, [textValue]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!textValue) return;
    const reqId = ++copyReqRef.current;
    setCopyFailed(false);
    void copySensitivePassword(clipboard, textValue).then(
      () => {
        if (!mountedRef.current || copyReqRef.current !== reqId) return;
        setCopied(true);
        if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          if (!mountedRef.current) return;
          setCopied(false);
          copiedTimerRef.current = null;
        }, COPIED_FEEDBACK_MS);
      },
      () => {
        if (!mountedRef.current || copyReqRef.current !== reqId) return;
        setCopied(false);
        setCopyFailed(true);
      },
    );
  }, [clipboard, textValue]);

  const toggleVisible = () => {
    const shown = !visible;
    const native = getUprivCoreNative();
    const tag = findNodeHandle(inputRef.current);
    if (native === null || tag === null) {
      setVisible(shown);
      return;
    }
    // The button follows the field, so a call that fails leaves both as they were.
    void native.setPasswordShown(tag, shown).then(
      () => {
        if (mountedRef.current) setVisible(shown);
      },
      () => undefined,
    );
  };

  return (
    <View style={styles.passwordWrap}>
      <View
        collapsable={false}
        style={[
          styles.passwordField,
          {
            backgroundColor: fill,
            opacity: isEditable ? 1 : 0.6,
            ...(invalid
              ? { borderWidth: 2 as const, borderColor: colors.onErrorContainer }
              : controlFocusRing(colors.accent, fill, focused && isEditable)),
          },
        ]}
      >
        <AppTextInput
          ref={inputRef}
          collapsable={false}
          {...rest}
          aria-invalid={invalid || undefined}
          editable={isEditable}
          // With the native module the field stays a password's for the keyboard while it shows.
          secureTextEntry={getUprivCoreNative() !== null || !visible}
          autoCapitalize={rest.autoCapitalize ?? "none"}
          autoCorrect={rest.autoCorrect ?? false}
          spellCheck={rest.spellCheck ?? false}
          blurOnSubmit={rest.blurOnSubmit ?? false}
          underlineColorAndroid="transparent"
          placeholderTextColor={colors.onSurfaceVariant}
          onFocus={(event) => {
            setFocused(true);
            onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            onBlur?.(event);
          }}
          onChangeText={(text) => {
            noteIdleActivity();
            onChangeText?.(text);
          }}
          style={[typography.body, styles.passwordText, { color: colors.onSurface }, style]}
        />
        {hasValue ? (
          <Pressable
            onPress={handleCopy}
            // Copy stays available while `editable={false}`; only `disabled` blocks it.
            disabled={disabled}
            hitSlop={PASSWORD_ACTION_HIT_SLOP}
            accessibilityRole="button"
            accessibilityLabel={copied ? t("action.password_copied") : t("action.copy_password")}
            style={styles.eyeBtn}
          >
            <Icon
              name={copied ? "check" : "copy"}
              size={16}
              color={copied ? colors.vaultStatusOpen : colors.onSurfaceVariant}
            />
          </Pressable>
        ) : null}
        <Pressable
          onPress={toggleVisible}
          // Reveal stays available while `editable={false}`.
          disabled={disabled}
          hitSlop={PASSWORD_ACTION_HIT_SLOP}
          accessibilityRole="button"
          accessibilityLabel={visible ? t("action.hide_password") : t("action.show_password")}
          style={styles.eyeBtn}
        >
          <Icon name={visible ? "eye-off" : "eye"} size={18} color={colors.onSurfaceVariant} />
        </Pressable>
      </View>
      {space ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[typography.caption, { color: colors.onSurfaceVariant }]}
        >
          {t(PASSWORD_SPACE_I18N_KEYS[space])}
        </Text>
      ) : null}
      {copyFailed ? <Warning>{t("action.copy_password_failed")}</Warning> : null}
    </View>
  );
});

export function SwitchRow({
  label,
  hint,
  value,
  onValueChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      accessibilityLabel={label}
      accessibilityHint={hint}
      style={styles.switchRow}
    >
      <View style={styles.switchText} accessible={false}>
        <FieldLabel disabled={disabled}>{label}</FieldLabel>
        {hint ? <FieldHint disabled={disabled}>{hint}</FieldHint> : null}
      </View>
      <View style={styles.switchControl} pointerEvents="none">
        <Switch
          value={value}
          disabled={disabled}
          importantForAccessibility="no"
          trackColor={{ false: colors.outlineVariant, true: colors.accent }}
        />
      </View>
    </Pressable>
  );
}

export function RadioGroup({ children }: { children: ReactNode }) {
  return (
    <View accessibilityRole="radiogroup" style={styles.radioGroup}>
      {children}
    </View>
  );
}

export function Warning({ children }: { children: string }) {
  const { colors, typography } = useTheme();
  return <Text style={[typography.caption, { color: colors.onErrorContainer }]}>{children}</Text>;
}

/** What is wrong with a field, as its message says it. */
export function FieldProblem({ problem }: { problem: ErrorMessage | null }) {
  const { t } = useTranslation();
  return problem && <Warning>{t(problem.key, problem.params)}</Warning>;
}

/** What the name of a group breaks while it is typed. */
export function DisplayNameFieldError({
  name,
  allowEmpty = false,
}: {
  name: string;
  allowEmpty?: boolean;
}) {
  const code = liveDisplayNameError(name, { allowEmpty });
  return <FieldProblem problem={code && displayNameErrorMessage(code)} />;
}

const styles = StyleSheet.create({
  radioGroup: { gap: spacing.sm },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.sm,
  },
  labelRowMain: { flex: 1, minWidth: 0 },
  generateBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radii.sm,
    flexShrink: 0,
  },
  input: {
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    minHeight: 44,
  },
  passwordWrap: { gap: spacing.xs },
  passwordField: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radii.sm,
    minHeight: 44,
    paddingLeft: spacing.md,
    paddingRight: 2,
    overflow: "hidden",
  },
  passwordText: {
    flex: 1,
    minWidth: 0,
    paddingVertical: spacing.md,
    paddingRight: spacing.sm,
    margin: 0,
    includeFontPadding: false,
  },
  eyeBtn: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: spacing.md,
  },
  switchText: {
    flex: 1,
    gap: 4,
  },
  switchControl: {
    marginTop: 2,
    flexShrink: 0,
  },
  labelDisabled: {
    opacity: 0.6,
  },
});
