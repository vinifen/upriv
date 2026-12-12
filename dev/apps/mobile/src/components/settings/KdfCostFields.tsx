import { useRef } from "react";
import { StyleSheet, Text, type TextInput, View } from "react-native";
import {
  fieldFromValue,
  KDF_MEMORY_OTHER_START,
  KDF_MEMORY_RADIO_META,
  KDF_MEMORY_RADIOS,
  KDF_PASSES_OTHER_START,
  KDF_PASSES_RADIO_META,
  KDF_PASSES_RADIOS,
  leaveMemoryField,
  leavePassesField,
  memoryLine,
  memoryOfField,
  memoryRange,
  passesLine,
  passesOfField,
  passesRange,
  readMemoryInput,
  typeMemory,
  typePasses,
  type KdfChoice,
  type KdfField,
  type KdfRadioMeta,
  type KdfRange,
  type KdfText,
} from "@upriv/shared";
import { useTranslation, type I18nKey } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { PolicyRadioOption } from "./PolicyRadioOption";
import { FieldHint, FieldLabel, RadioGroup, ThemedInput } from "./settingsFields";

/** What sets one effort field apart (desktop `KdfCostFields` parity). */
interface EffortSpec {
  radios: readonly number[];
  meta: Record<number, KdfRadioMeta>;
  /** What Another's input holds while nothing is known. */
  otherStart: number;
  label: I18nKey;
  hint?: I18nKey;
  otherTitle: I18nKey;
  otherDesc: I18nKey;
  keyboardType: "decimal-pad" | "number-pad";
  type: (field: KdfField, text: string) => KdfField;
  leave: (field: KdfField) => KdfField;
  line: (field: KdfField, locale: string) => KdfText;
  range: (field: KdfField, locale: string) => KdfRange;
  /** The unit beside the input, read from its number; `null` for none. */
  unit: (field: KdfField) => I18nKey | null;
}

const MEMORY: EffortSpec = {
  radios: KDF_MEMORY_RADIOS,
  meta: KDF_MEMORY_RADIO_META,
  otherStart: KDF_MEMORY_OTHER_START,
  label: "modal.settings.field.kdf.memory",
  otherTitle: "modal.settings.option.kdf.memory_other",
  otherDesc: "modal.settings.option.kdf.memory_other_desc",
  keyboardType: "decimal-pad",
  type: typeMemory,
  leave: leaveMemoryField,
  line: (field, locale) => memoryLine(field.text, field.last, locale),
  range: (field) => memoryRange(memoryOfField(field)),
  unit: (field) =>
    readMemoryInput(field.text)?.unit === "GiB"
      ? "modal.settings.kdf.unit_gib"
      : "modal.settings.kdf.unit_mib",
};

const PASSES: EffortSpec = {
  radios: KDF_PASSES_RADIOS,
  meta: KDF_PASSES_RADIO_META,
  otherStart: KDF_PASSES_OTHER_START,
  label: "modal.settings.field.kdf.passes",
  hint: "modal.settings.field.kdf.passes_intro",
  otherTitle: "modal.settings.option.kdf_passes.other",
  otherDesc: "modal.settings.option.kdf_passes.other_desc",
  keyboardType: "number-pad",
  type: typePasses,
  leave: leavePassesField,
  line: (field) => passesLine(field.text, field.last),
  range: (field, locale) => passesRange(passesOfField(field), locale),
  unit: () => null,
};

/**
 * One effort field: three radios, then Another, whose input always shows,
 * with the line saying how its number is read and what that number means.
 */
function EffortChoice({
  spec,
  field,
  disabled,
  onChange,
}: {
  spec: EffortSpec;
  /** `null` checks no option: a file whose effort is not known. */
  field: KdfField | null;
  disabled: boolean;
  onChange: (field: KdfField) => void;
}) {
  const { t, locale } = useTranslation();
  const { colors, typography } = useTheme();
  const inputRef = useRef<TextInput>(null);
  const shown = field ?? fieldFromValue(spec.otherStart, [], spec.otherStart);
  const otherChosen = field !== null && field.radio === null;
  const line = spec.line(shown, locale);
  const range = spec.range(shown, locale);
  const unit = spec.unit(shown);

  return (
    <View style={styles.field}>
      <FieldLabel disabled={disabled}>{t(spec.label)}</FieldLabel>
      {spec.hint ? <FieldHint disabled={disabled}>{t(spec.hint)}</FieldHint> : null}
      <RadioGroup>
        {spec.radios.map((count) => {
          const meta = spec.meta[count];
          return (
            <PolicyRadioOption
              key={count}
              value={String(count)}
              checked={field !== null && field.radio === count}
              disabled={disabled}
              title={t(meta.titleKey)}
              description={t(meta.descKey)}
              badge={meta.badge}
              onSelect={() => {
                if (field) onChange({ ...field, radio: count });
              }}
            />
          );
        })}
        <PolicyRadioOption
          value="other"
          checked={otherChosen}
          disabled={disabled}
          title={t(spec.otherTitle)}
          description={t(spec.otherDesc)}
          badge={otherChosen ? range.badge : undefined}
          tone={otherChosen ? range.tone : undefined}
          onSelect={() => {
            if (field) onChange({ ...field, radio: null });
          }}
          primaryInputRef={inputRef}
          footer={
            <View style={styles.footer}>
              <View style={styles.inputRow}>
                <ThemedInput
                  ref={inputRef}
                  value={shown.text}
                  disabled={disabled}
                  keyboardType={spec.keyboardType}
                  autoCorrect={false}
                  autoCapitalize="none"
                  accessibilityLabel={t(spec.otherTitle)}
                  onChangeText={(text) => {
                    if (field) onChange(spec.type(field, text));
                  }}
                  onBlur={() => {
                    if (!field) return;
                    const left = spec.leave(field);
                    if (left.text !== field.text || left.last !== field.last) onChange(left);
                  }}
                  mono
                  style={styles.input}
                />
                {unit ? (
                  <Text style={[typography.body, styles.unit, { color: colors.onSurfaceVariant }]}>
                    {t(unit)}
                  </Text>
                ) : null}
              </View>
              <FieldHint>{t(line.key, line.params)}</FieldHint>
              <FieldHint>{t(range.text.key, range.text.params)}</FieldHint>
            </View>
          }
        />
      </RadioGroup>
    </View>
  );
}

/** Memory to unlock and Passes: the create wizard and the Unlock effort screen. */
export function KdfCostFields({
  value,
  disabled = false,
  onChange,
}: {
  /** Both fields; `null` checks no option, for a file whose effort is not known. */
  value: KdfChoice | null;
  disabled?: boolean;
  onChange: (next: KdfChoice) => void;
}) {
  return (
    <>
      <EffortChoice
        spec={MEMORY}
        field={value?.memory ?? null}
        disabled={disabled}
        onChange={(memory) => {
          if (value) onChange({ ...value, memory });
        }}
      />
      <EffortChoice
        spec={PASSES}
        field={value?.passes ?? null}
        disabled={disabled}
        onChange={(passes) => {
          if (value) onChange({ ...value, passes });
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  field: { gap: spacing.sm },
  footer: { gap: spacing.xs },
  inputRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  input: { flex: 1, minWidth: 0 },
  unit: { flexShrink: 0 },
});
