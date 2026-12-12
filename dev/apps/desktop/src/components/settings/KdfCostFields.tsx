import { useId } from "react";
import {
  fieldFromValue,
  KDF_MEMORY_OTHER_START,
  KDF_MEMORY_RADIO_META,
  KDF_MEMORY_RADIOS,
  KDF_PASSES_OTHER_START,
  KDF_PASSES_RADIO_META,
  KDF_PASSES_RADIOS,
  kdfChoiceFromCost,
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
  type I18nKey,
  type KdfChoice,
  type KdfCost,
  type KdfField,
  type KdfRadioMeta,
  type KdfRange,
  type KdfText,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import {
  PolicyRadioOption,
  settingsControlClass,
  SettingsField,
  SettingsFormGrid,
} from "./vaultSettingsForm";

/** What sets one effort field apart: its radios, its texts, and how its input reads. */
interface EffortSpec {
  radios: readonly number[];
  meta: Record<number, KdfRadioMeta>;
  /** What Another's input holds while nothing is known. */
  otherStart: number;
  label: I18nKey;
  hint?: I18nKey;
  otherTitle: I18nKey;
  otherDesc: I18nKey;
  inputMode: "decimal" | "numeric";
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
  inputMode: "decimal",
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
  inputMode: "numeric",
  type: typePasses,
  leave: leavePassesField,
  line: (field) => passesLine(field.text, field.last),
  range: (field, locale) => passesRange(passesOfField(field), locale),
  unit: () => null,
};

interface EffortChoiceProps {
  spec: EffortSpec;
  /** `null` checks no option: a file whose effort is not known. */
  field: KdfField | null;
  disabled: boolean;
  onChange: (field: KdfField) => void;
}

/**
 * One effort field: three radios, then Another, whose input always shows,
 * with the line saying how its number is read and what that number means.
 */
function EffortChoice({ spec, field, disabled, onChange }: EffortChoiceProps) {
  const { t, locale } = useTranslation();
  const groupName = useId();
  const lineId = useId();
  const shown = field ?? fieldFromValue(spec.otherStart, [], spec.otherStart);
  const otherChosen = field !== null && field.radio === null;
  const line = spec.line(shown, locale);
  const range = spec.range(shown, locale);
  const unit = spec.unit(shown);
  const label = t(spec.label);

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
          description={t(spec.otherDesc)}
          badge={otherChosen ? range.badge : undefined}
          tone={otherChosen ? range.tone : undefined}
          onSelect={() => {
            if (field) onChange({ ...field, radio: null });
          }}
          footer={
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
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
                  onBlur={() => {
                    if (!field) return;
                    const left = spec.leave(field);
                    if (left.text !== field.text || left.last !== field.last) onChange(left);
                  }}
                  className={[settingsControlClass, "min-w-0 flex-1 font-mono tabular-nums"].join(
                    " ",
                  )}
                />
                {unit ? (
                  <span className="shrink-0 text-sm text-on-surface-variant">{t(unit)}</span>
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
  /** The effort the new store is sealed with: `vault.header`, not `config.toml`. */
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
        {t("modal.settings.section.kdf_intro")}
      </p>
      <KdfCostFields value={shown} disabled={!choosesEffort} onChange={onChange} />
      {!choosesEffort ? (
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("modal.settings.field.kdf.import_package")}
        </p>
      ) : null}
    </SettingsFormGrid>
  );
}
