import { useRef } from "react";
import { StyleSheet, type TextInput, View } from "react-native";
import {
  fieldFromValue,
  KDF_MEMORY_OTHER_START,
  KDF_MEMORY_RADIO_META,
  KDF_MEMORY_RADIOS,
  KDF_MEMORY_UNIT_CHOICES,
  KDF_MEMORY_UNIT_LABEL,
  KDF_PASSES_OTHER_START,
  KDF_PASSES_RADIO_META,
  KDF_PASSES_RADIOS,
  leaveMemoryField,
  leavePassesField,
  memoryLine,
  memoryOfInput,
  memoryRange,
  memoryUnitShown,
  passesLine,
  passesOfInput,
  passesRange,
  typeMemory,
  typePasses,
  type KdfChoice,
  type KdfField,
  type KdfMemoryField,
  type KdfMemoryUnitChoice,
  type KdfRadioMeta,
  type KdfRange,
  type KdfText,
} from "@upriv/shared";
import { useTranslation, type I18nKey } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { Select } from "../ui/Select";
import { PolicyRadioOption } from "./PolicyRadioOption";
import { FieldHint, FieldLabel, RadioGroup, ThemedInput } from "./settingsFields";

/** What sets one effort field apart (desktop `KdfCostFields` parity). */
interface EffortSpec<F extends KdfField> {
  radios: readonly number[];
  meta: Record<number, KdfRadioMeta>;
  /** What the field shows while nothing is known: Another holding its start. */
  blank: F;
  label: I18nKey;
  hint?: I18nKey;
  otherTitle: I18nKey;
  /** Another's description, which says how its input reads; none when the field says it. */
  otherDesc: (field: F) => I18nKey | undefined;
  keyboardType: "decimal-pad" | "number-pad";
  type: (field: F, text: string) => F;
  leave: (field: F) => F;
  line: (field: F, locale: string) => KdfText;
  range: (field: F, locale: string) => KdfRange;
  /** The unit select beside Another's input, for a field that has one. */
  unit?: {
    shown: (field: F) => KdfMemoryUnitChoice;
    chosen: (field: F) => KdfMemoryUnitChoice;
    choose: (field: F, unit: KdfMemoryUnitChoice) => F;
  };
}

const MEMORY: EffortSpec<KdfMemoryField> = {
  radios: KDF_MEMORY_RADIOS,
  meta: KDF_MEMORY_RADIO_META,
  blank: { ...fieldFromValue(KDF_MEMORY_OTHER_START, [], KDF_MEMORY_OTHER_START), unit: "auto" },
  label: "modal.vault_settings.field.kdf.memory",
  otherTitle: "modal.vault_settings.option.kdf.memory_other",
  otherDesc: (field) =>
    field.unit === "auto" ? "modal.vault_settings.option.kdf.memory_other_desc" : undefined,
  keyboardType: "decimal-pad",
  type: typeMemory,
  leave: leaveMemoryField,
  line: (field, locale) => memoryLine(field.text, field.last, locale, field.unit),
  range: (field) => memoryRange(memoryOfInput(field)),
  unit: {
    shown: memoryUnitShown,
    chosen: (field) => field.unit,
    choose: (field, unit) => ({ ...field, unit }),
  },
};

const PASSES: EffortSpec<KdfField> = {
  radios: KDF_PASSES_RADIOS,
  meta: KDF_PASSES_RADIO_META,
  blank: fieldFromValue(KDF_PASSES_OTHER_START, [], KDF_PASSES_OTHER_START),
  label: "modal.vault_settings.field.kdf.passes",
  hint: "modal.vault_settings.field.kdf.passes_intro",
  otherTitle: "modal.vault_settings.option.kdf_passes.other",
  otherDesc: () => "modal.vault_settings.option.kdf_passes.other_desc",
  keyboardType: "number-pad",
  type: typePasses,
  leave: leavePassesField,
  line: (field) => passesLine(field.text, field.last),
  range: (field, locale) => passesRange(passesOfInput(field), locale),
};

/**
 * One effort field: three radios, then Another, whose input always shows,
 * with the line saying how its number is read and what that number means.
 * A tap on the unit select keeps the input focused, so a unit chosen right
 * after typing reads the number as typed; the limits apply when it is left.
 */
function EffortChoice<F extends KdfField>({
  spec,
  field,
  disabled,
  onChange,
}: {
  spec: EffortSpec<F>;
  /** `null` checks no option: a file whose effort is not known. */
  field: F | null;
  disabled: boolean;
  onChange: (field: F) => void;
}) {
  const { t, locale } = useTranslation();
  const inputRef = useRef<TextInput>(null);
  const shown = field ?? spec.blank;
  const otherChosen = field !== null && field.radio === null;
  const line = spec.line(shown, locale);
  const range = spec.range(shown, locale);
  const otherDesc = spec.otherDesc(shown);
  const unitSpec = spec.unit;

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
          description={otherDesc ? t(otherDesc) : undefined}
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
                {unitSpec ? (
                  <Select<KdfMemoryUnitChoice>
                    size="sm"
                    disabled={disabled}
                    accessibilityLabel={t("modal.vault_settings.kdf.unit_select")}
                    value={unitSpec.chosen(shown)}
                    triggerLabel={t(KDF_MEMORY_UNIT_LABEL[unitSpec.shown(shown)])}
                    options={KDF_MEMORY_UNIT_CHOICES.map((unit) => ({
                      value: unit,
                      label: t(KDF_MEMORY_UNIT_LABEL[unit]),
                    }))}
                    onChange={(unit) => {
                      if (field) onChange(unitSpec.choose(field, unit));
                    }}
                  />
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
});
