/**
 * The unlock effort fields, Memory to unlock and Passes: three radios each, then
 * Another amount or Another number with its own input. How Upriv reads what
 * is typed, what it saves, and what it says about it. Pure, with no React,
 * shared by desktop and mobile.
 *
 * Another amount has a unit select beside its input: Auto, MiB, or GiB. It
 * starts on Auto each time its window opens and is never saved. Auto reads
 * the unit from the number: the memory goes from 32 MiB to 8 GiB, so up to 31
 * is GiB (as MiB it would be under the minimum) and 32 and up is MiB (as GiB
 * it would be over the maximum). MiB or GiB reads the number in that unit, and
 * a change of unit keeps the number, changing only how it is read. Either
 * separator, comma or dot, is the decimal one, and the result is rounded to a
 * whole MiB. A number beyond a limit becomes that limit when the input is
 * left, written in GiB when GiB is chosen and in MiB otherwise, and an empty
 * input goes back to the number it held; what the line under the input says
 * always matches what is saved.
 */

import type { I18nKey } from "../../i18n/catalog";
import { decimalFormat } from "../format/intl";
import {
  KDF_MEMORY_OTHER_START,
  KDF_MEMORY_RADIOS,
  KDF_PASSES_OTHER_START,
  KDF_PASSES_RADIOS,
  MAX_KDF_MEMORY_MIB,
  MAX_KDF_PASSES,
  MIN_KDF_MEMORY_MIB,
  MIN_KDF_PASSES,
  type KdfCost,
} from "./kdf";
import type { PolicyRadioBadge } from "./policyRadioBadge";

/** A typed number below this is GiB; from it, MiB. */
const GIB_BELOW = 32;
const MIB_PER_GIB = 1024;

export type KdfMemoryUnit = "GiB" | "MiB";
/** What the unit select beside Another amount's input holds: Auto reads the unit from the number. */
export type KdfMemoryUnitChoice = KdfMemoryUnit | "auto";

/** The unit select's options, in the order it lists them. */
export const KDF_MEMORY_UNIT_CHOICES: readonly KdfMemoryUnitChoice[] = ["auto", "MiB", "GiB"];

/** The label of each unit, in the select's list and on its button. */
export const KDF_MEMORY_UNIT_LABEL: Record<KdfMemoryUnitChoice, I18nKey> = {
  auto: "modal.vault_settings.kdf.unit_auto",
  MiB: "modal.vault_settings.kdf.unit_mib",
  GiB: "modal.vault_settings.kdf.unit_gib",
};

/** The limit a number beyond the range becomes, when it was beyond one. */
export type KdfLimit = "max" | "min" | null;

/** How Upriv reads the memory input. */
export interface KdfMemoryReading {
  /** The number as typed, either separator read as the decimal one. */
  typed: number;
  unit: KdfMemoryUnit;
  /** What is saved: whole MiB, held to the limits. */
  mib: number;
  /** True when the typed amount is a whole MiB, with nothing rounded. */
  exact: boolean;
  limit: KdfLimit;
}

/** How Upriv reads the passes input. */
export interface KdfPassesReading {
  /** The digits as typed, without leading zeros. */
  typed: string;
  /** What is saved, held to the limits. */
  passes: number;
  limit: KdfLimit;
}

/** The line under an input, or the text of a range: an i18n key and its values. */
export interface KdfText {
  key: I18nKey;
  params?: Record<string, string>;
}

/** What the last option shows for the number it reads: its badge, its tone, and its text. */
export interface KdfRange {
  badge?: PolicyRadioBadge;
  tone?: "less-secure";
  text: KdfText;
}

/**
 * One effort field. A radio's number, or Another, whose input keeps its text
 * while a radio is chosen, since that input always shows.
 */
export interface KdfField {
  /** The chosen radio's number; `null` while Another is chosen. */
  radio: number | null;
  /** What Another's input holds. */
  text: string;
  /** The number Another's input goes back to when it is left empty. */
  last: number;
}

/** Memory to unlock: an effort field whose Another amount has a unit select. */
export interface KdfMemoryField extends KdfField {
  /** How Another's input is read; held by its window, never saved. */
  unit: KdfMemoryUnitChoice;
}

/** Both effort fields, as the create wizard and the Unlock effort screen hold them. */
export interface KdfChoice {
  memory: KdfMemoryField;
  passes: KdfField;
}

/** Digits and the first comma or dot: a letter, a space, or a second separator is dropped. */
export function cleanMemoryInput(text: string): string {
  let separator = false;
  let cleaned = "";
  for (const char of text) {
    if (char >= "0" && char <= "9") {
      cleaned += char;
    } else if ((char === "," || char === ".") && !separator) {
      separator = true;
      cleaned += char;
    }
  }
  return cleaned;
}

/** Digits only. */
export function cleanPassesInput(text: string): string {
  return text.replace(/\D/g, "");
}

/** How Upriv reads the memory input in `choice`'s unit; `null` when it holds no number. */
export function readMemoryInput(
  text: string,
  choice: KdfMemoryUnitChoice = "auto",
): KdfMemoryReading | null {
  const cleaned = cleanMemoryInput(text);
  if (!/\d/.test(cleaned)) return null;
  const typed = Number(cleaned.replace(",", "."));
  if (!Number.isFinite(typed)) return null;
  const unit: KdfMemoryUnit = choice === "auto" ? (typed < GIB_BELOW ? "GiB" : "MiB") : choice;
  const amount = unit === "GiB" ? typed * MIB_PER_GIB : typed;
  const mib = Math.round(amount);
  const exact = Math.abs(amount - mib) < 1e-9;
  if (mib > MAX_KDF_MEMORY_MIB) {
    return { typed, unit, mib: MAX_KDF_MEMORY_MIB, exact, limit: "max" };
  }
  if (mib < MIN_KDF_MEMORY_MIB) {
    return { typed, unit, mib: MIN_KDF_MEMORY_MIB, exact, limit: "min" };
  }
  return { typed, unit, mib, exact, limit: null };
}

/** How Upriv reads the passes input; `null` when it holds no digit. */
export function readPassesInput(text: string): KdfPassesReading | null {
  const cleaned = cleanPassesInput(text);
  if (cleaned === "") return null;
  const typed = cleaned.replace(/^0+(?=\d)/, "");
  const value = Number(typed);
  if (value > MAX_KDF_PASSES) return { typed, passes: MAX_KDF_PASSES, limit: "max" };
  if (value < MIN_KDF_PASSES) return { typed, passes: MIN_KDF_PASSES, limit: "min" };
  return { typed, passes: value, limit: null };
}

function decimals(value: number, digits: number, locale: string): string {
  return decimalFormat(locale, digits).format(value);
}

/**
 * The line under the memory input: how the number was read and what will be
 * saved, with both units from 1 GiB, "=" when exact and "≈" when rounded.
 * `last` is the number an empty input goes back to. GiB chosen shows every
 * decimal a limit is written with (32 MiB is 0.03125 GiB).
 */
export function memoryLine(
  text: string,
  last: number,
  locale: string,
  choice: KdfMemoryUnitChoice = "auto",
): KdfText {
  const read = readMemoryInput(text, choice);
  if (!read)
    return { key: "modal.vault_settings.kdf.read.memory_empty", params: { last: String(last) } };
  const value = decimals(read.typed, choice === "GiB" ? 10 : 3, locale);
  const gib = read.unit === "GiB";
  if (read.limit === "max") {
    return {
      key: gib
        ? "modal.vault_settings.kdf.read.memory_over_gib"
        : "modal.vault_settings.kdf.read.memory_over_mib",
      params: {
        value,
        mib: String(MAX_KDF_MEMORY_MIB),
        gib: decimals(MAX_KDF_MEMORY_MIB / MIB_PER_GIB, 2, locale),
      },
    };
  }
  if (read.limit === "min") {
    return {
      key: gib
        ? "modal.vault_settings.kdf.read.memory_under_gib"
        : "modal.vault_settings.kdf.read.memory_under_mib",
      params: { value, mib: String(MIN_KDF_MEMORY_MIB) },
    };
  }
  const mib = String(read.mib);
  if (gib) {
    return {
      key: read.exact
        ? "modal.vault_settings.kdf.read.memory_gib_exact"
        : "modal.vault_settings.kdf.read.memory_gib_rounded",
      params: { value, mib },
    };
  }
  if (!read.exact) {
    return { key: "modal.vault_settings.kdf.read.memory_mib_rounded", params: { value, mib } };
  }
  if (read.mib < MIB_PER_GIB)
    return { key: "modal.vault_settings.kdf.read.memory_mib", params: { mib } };
  const inGib = read.mib / MIB_PER_GIB;
  const whole = Number.isInteger(inGib * 100);
  return {
    key: whole
      ? "modal.vault_settings.kdf.read.memory_mib_gib_exact"
      : "modal.vault_settings.kdf.read.memory_mib_gib_rounded",
    params: { mib, gib: decimals(inGib, whole ? 2 : 1, locale) },
  };
}

/** The line under the passes input: the count it reads, or the limit it becomes. */
export function passesLine(text: string, last: number): KdfText {
  const read = readPassesInput(text);
  if (!read) {
    return last === 1
      ? { key: "modal.vault_settings.kdf.read.passes_empty_one" }
      : { key: "modal.vault_settings.kdf.read.passes_empty", params: { n: String(last) } };
  }
  if (read.limit === "max") {
    return {
      key: "modal.vault_settings.kdf.read.passes_over",
      params: { n: read.typed, max: String(MAX_KDF_PASSES) },
    };
  }
  if (read.limit === "min") {
    return { key: "modal.vault_settings.kdf.read.passes_under", params: { n: read.typed } };
  }
  return read.passes === 1
    ? { key: "modal.vault_settings.kdf.read.passes_one" }
    : { key: "modal.vault_settings.kdf.read.passes", params: { n: String(read.passes) } };
}

/** What a memory amount means, for the last option: its badge and its text. */
export function memoryRange(mib: number): KdfRange {
  if (mib < 128) {
    return {
      badge: "less-secure",
      tone: "less-secure",
      text: { key: "modal.vault_settings.kdf.range.memory_least" },
    };
  }
  if (mib < 256) return { text: { key: "modal.vault_settings.kdf.range.memory_low" } };
  if (mib === 256) {
    return { badge: "default", text: { key: "modal.vault_settings.kdf.range.memory_default" } };
  }
  if (mib < 1024) return { text: { key: "modal.vault_settings.kdf.range.memory_more" } };
  if (mib < 2048) {
    return { badge: "more-secure", text: { key: "modal.vault_settings.kdf.range.memory_much" } };
  }
  if (mib <= 4096) {
    return { badge: "more-secure", text: { key: "modal.vault_settings.kdf.range.memory_large" } };
  }
  return { badge: "more-secure", text: { key: "modal.vault_settings.kdf.range.memory_largest" } };
}

/**
 * What a pass count means, for the last option: its badge and its text, which
 * names how many times 8 passes it costs.
 */
export function passesRange(passes: number, locale: string): KdfRange {
  const times = { times: decimals(passes / 8, 1, locale) };
  if (passes === 1) {
    return {
      badge: "less-secure",
      tone: "less-secure",
      text: { key: "modal.vault_settings.kdf.range.passes_one" },
    };
  }
  if (passes < 8) return { text: { key: "modal.vault_settings.kdf.range.passes_few" } };
  if (passes === 8) {
    return { badge: "default", text: { key: "modal.vault_settings.kdf.range.passes_default" } };
  }
  if (passes < 16)
    return { text: { key: "modal.vault_settings.kdf.range.passes_more", params: times } };
  if (passes <= 32) {
    return {
      badge: "more-secure",
      text: { key: "modal.vault_settings.kdf.range.passes_many", params: times },
    };
  }
  return {
    badge: "more-secure",
    text: { key: "modal.vault_settings.kdf.range.passes_most", params: times },
  };
}

/**
 * The memory input once it is left: a number beyond a limit becomes that
 * limit, an empty input its last number, both written exactly in GiB when GiB
 * is chosen and in MiB otherwise, and a number in range stays as typed, with
 * its separator, without leading zeros.
 */
export function leaveMemoryInput(
  text: string,
  last: number,
  choice: KdfMemoryUnitChoice = "auto",
): string {
  const read = readMemoryInput(text, choice);
  if (!read || read.limit) {
    const mib = read?.mib ?? last;
    return String(choice === "GiB" ? mib / MIB_PER_GIB : mib);
  }
  return cleanMemoryInput(text).replace(/^0+(?=\d)/, "");
}

/** The passes input once it is left: the count it saves, or its last number when empty. */
export function leavePassesInput(text: string, last: number): string {
  return String(readPassesInput(text)?.passes ?? last);
}

/**
 * The field showing `value`: the radio with that number when one has it,
 * otherwise Another holding it. Another's input starts at `otherStart` when a
 * radio is chosen.
 */
export function fieldFromValue(
  value: number,
  radios: readonly number[],
  otherStart: number,
): KdfField {
  return radios.includes(value)
    ? { radio: value, text: String(otherStart), last: otherStart }
    : { radio: null, text: String(value), last: value };
}

/**
 * Both fields showing `cost`, each as its radio when one has the number, the
 * memory's unit select on Auto.
 */
export function kdfChoiceFromCost(cost: KdfCost): KdfChoice {
  return {
    memory: {
      ...fieldFromValue(cost.memoryMib, KDF_MEMORY_RADIOS, KDF_MEMORY_OTHER_START),
      unit: "auto",
    },
    passes: fieldFromValue(cost.passes, KDF_PASSES_RADIOS, KDF_PASSES_OTHER_START),
  };
}

/**
 * What the unit select's button shows: the chosen unit, or on Auto the unit
 * the input's number reads as, and Auto itself while the input holds none.
 */
export function memoryUnitShown(field: KdfMemoryField): KdfMemoryUnitChoice {
  if (field.unit !== "auto") return field.unit;
  return readMemoryInput(field.text, "auto")?.unit ?? "auto";
}

/** The memory a field saves: its radio's, or what its input reads, or its last number. */
export function memoryOfField(field: KdfMemoryField): number {
  return field.radio ?? memoryOfInput(field);
}

/**
 * The memory Another's input stands for, whichever option is chosen: what it
 * reads in its unit, or its last number while it is empty. Another's lines
 * describe this, never the chosen radio.
 */
export function memoryOfInput(field: KdfMemoryField): number {
  return readMemoryInput(field.text, field.unit)?.mib ?? field.last;
}

/** The passes a field saves: its radio's, or what its input reads, or its last number. */
export function passesOfField(field: KdfField): number {
  return field.radio ?? passesOfInput(field);
}

/** The passes Another's input stands for, whichever option is chosen, as `memoryOfInput`. */
export function passesOfInput(field: KdfField): number {
  return readPassesInput(field.text)?.passes ?? field.last;
}

/** The cost a choice saves, always within the limits. */
export function kdfCostFromChoice(choice: KdfChoice): KdfCost {
  return { memoryMib: memoryOfField(choice.memory), passes: passesOfField(choice.passes) };
}

/** The memory field after its input was typed in: Another chosen, the text cleaned. */
export function typeMemory(field: KdfMemoryField, text: string): KdfMemoryField {
  return { ...field, radio: null, text: cleanMemoryInput(text) };
}

/** The passes field after its input was typed in: Another chosen, the text cleaned. */
export function typePasses(field: KdfField, text: string): KdfField {
  return { ...field, radio: null, text: cleanPassesInput(text) };
}

/** The memory field once its input is left: the limits applied, and the number it holds kept as its last. */
export function leaveMemoryField(field: KdfMemoryField): KdfMemoryField {
  const text = leaveMemoryInput(field.text, field.last, field.unit);
  return { ...field, text, last: readMemoryInput(text, field.unit)?.mib ?? field.last };
}

/** The passes field once its input is left, as `leaveMemoryField` does. */
export function leavePassesField(field: KdfField): KdfField {
  const text = leavePassesInput(field.text, field.last);
  return { ...field, text, last: readPassesInput(text)?.passes ?? field.last };
}

/** Both inputs left, as Save and Create do before they send. */
export function leaveKdfChoice(choice: KdfChoice): KdfChoice {
  return { memory: leaveMemoryField(choice.memory), passes: leavePassesField(choice.passes) };
}
