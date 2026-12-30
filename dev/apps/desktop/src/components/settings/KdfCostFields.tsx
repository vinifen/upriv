import { useId, type FocusEvent } from "react";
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
  kdfChoiceFromCost,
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
  type I18nKey,
  type KdfChoice,
  type KdfCost,
  type KdfField,
  type KdfMemoryField,
  type KdfMemoryUnitChoice,
  type KdfRadioMeta,
  type KdfRange,
  type KdfText,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { Select } from "../ui/Select";
import {
  PolicyRadioOption,
  settingsControlClass,
  SettingsField,
  SettingsFormGrid,
} from "./vaultSettingsForm";

/** What sets one effort field apart: its radios, its texts, and how its input reads. */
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
  inputMode: "decimal" | "numeric";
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
  inputMode: "decimal",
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
  inputMode: "numeric",
  type: typePasses,
  leave: leavePassesField,
  line: (field) => passesLine(field.text, field.last),
  range: (field, locale) => passesRange(passesOfInput(field), locale),
};

interface EffortChoiceProps<F extends KdfField> {
  spec: EffortSpec<F>;
  /** `null` checks no option: a file whose effort is not known. */
  field: F | null;
  disabled: boolean;
  onChange: (field: F) => void;
}

/**
 * One effort field: three radios, then Another, whose input always shows,
 * with the line saying how its number is read and what that number means.
 * The limits apply once focus leaves the input and its unit select together,
 * so a unit chosen right after typing reads the number as typed.
 */
function EffortChoice<F extends KdfField>({
  spec,
  field,
  disabled,
  onChange,
}: EffortChoiceProps<F>) {
  const { t, locale } = useTranslation();
  const groupName = useId();
  const lineId = useId();
  const shown = field ?? spec.blank;
  const otherChosen = field !== null && field.radio === null;
  const line = spec.line(shown, locale);
  const range = spec.range(shown, locale);
  const otherDesc = spec.otherDesc(shown);
  const label = t(spec.label);
  const unitSpec = spec.unit;

  const leave = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    if (!field) return;
    const left = spec.leave(field);
    if (left.text !== field.text || left.last !== field.last) onChange(left);
  };

  return (
    <SettingsField label={label} hint={spec.hint ? t(spec.hint) : undefined} disabled={disabled}>
      <div role="radiogroup" aria-label={label} className="grid gap-2">
        {spec.radios.map((count) => {
          const meta = spec.meta[count];
          return (
            <PolicyRadioOption
              key={count}
              groupName={groupName}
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
          groupName={groupName}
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
          footer={
            <div className="space-y-1.5">
              <div className="flex items-center gap-2" onBlur={leave}>
                <input
                  type="text"
                  inputMode={spec.inputMode}
                  autoComplete="off"
                  spellCheck={false}
                  value={shown.text}
                  disabled={disabled}
                  aria-label={t(spec.otherTitle)}
                  aria-describedby={lineId}
                  onChange={(event) => {
                    if (field) onChange(spec.type(field, event.target.value));
                  }}
                  className={[settingsControlClass, "min-w-0 flex-1 font-mono tabular-nums"].join(
                    " ",
                  )}
                />
                {unitSpec ? (
                  <Select<KdfMemoryUnitChoice>
                    size="sm"
                    disabled={disabled}
                    aria-label={t("modal.vault_settings.kdf.unit_select")}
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
              </div>
              <p
                id={lineId}
                aria-live="polite"
                className="text-xs leading-relaxed text-on-surface-variant"
              >
                {t(line.key, line.params)}
              </p>
              <p className="text-xs leading-relaxed text-on-surface-variant">
                {t(range.text.key, range.text.params)}
              </p>
            </div>
          }
        />
      </div>
    </SettingsField>
  );
}

interface KdfCostFieldsProps {
  /** Both fields; `null` checks no option, for a file whose effort is not known. */
  value: KdfChoice | null;
  disabled?: boolean;
  onChange: (next: KdfChoice) => void;
}

/** Memory to unlock and Passes: the create wizard and the Unlock effort screen. */
export function KdfCostFields({ value, disabled = false, onChange }: KdfCostFieldsProps) {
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

interface VaultSettingsKdfSectionProps {
  /** The effort the new store is sealed with: `vault.header`, not `vault_settings.toml`. */
  value: KdfChoice;
  onChange: (next: KdfChoice) => void;
  /** False for a store `.zip` or a backup, whose header already holds the effort. */
  choosesEffort?: boolean;
  /** The effort that header holds, shown locked; `null` checks no option. */
  archiveKdf?: KdfCost | null;
}

/** The create wizard's Unlock effort section. */
export function VaultSettingsKdfSection({
  value,
  onChange,
  choosesEffort = true,
  archiveKdf = null,
}: VaultSettingsKdfSectionProps) {
  const { t } = useTranslation();
  const shown = choosesEffort ? value : archiveKdf ? kdfChoiceFromCost(archiveKdf) : null;

  return (
    <SettingsFormGrid>
      <p
        className={[
          "text-xs leading-relaxed text-on-surface-variant",
          choosesEffort ? "" : "opacity-60",
        ].join(" ")}
      >
        {t("modal.vault_settings.section.kdf_intro")}
      </p>
      <KdfCostFields value={shown} disabled={!choosesEffort} onChange={onChange} />
      {!choosesEffort ? (
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("modal.vault_settings.field.kdf.import_package")}
        </p>
      ) : null}
    </SettingsFormGrid>
  );
}
