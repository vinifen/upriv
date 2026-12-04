/**
 * Argon2id unlock effort (SECURITY-CRYPTO): the memory to open a vault and the
 * passes over that memory, chosen at create and stored in
 * `store/header/vault.header`. Every vault computes its key on exactly
 * `ARGON2_LANES` lanes. Each choice is explained by what a guess costs and
 * what it takes to open — never by device class.
 */

import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { decimalFormat } from "../format/intl";
import type { PolicyRadioBadge } from "./policyRadioBadge";

type Translate = (key: I18nKey, params?: I18nParams) => string;

/** A vault's unlock effort: whole MiB of memory, and passes over it (core `KdfCost`). */
export interface KdfCost {
  memoryMib: number;
  passes: number;
}

/** Lanes of every vault (core `ARGON2_LANES`). Never on the wire: Info and Help name it. */
export const ARGON2_LANES = 4;
export const MIN_KDF_MEMORY_MIB = 32;
/** 8 GiB. */
export const MAX_KDF_MEMORY_MIB = 8192;
export const MIN_KDF_PASSES = 1;
export const MAX_KDF_PASSES = 64;

/** 256 MiB and 8 passes. */
export const DEFAULT_KDF_COST: KdfCost = { memoryMib: 256, passes: 8 };

/** The amounts Memory to open shows as radios, before Another amount. */
export const KDF_MEMORY_RADIOS = [128, 256, 1024] as const;
/** The counts Passes shows as radios, before Another number. */
export const KDF_PASSES_RADIOS = [4, 8, 16] as const;
/** What Another amount holds before anything is typed. */
export const KDF_MEMORY_OTHER_START = 512;
/** What Another number holds before anything is typed. */
export const KDF_PASSES_OTHER_START = 12;

export type KdfMemoryRadio = (typeof KDF_MEMORY_RADIOS)[number];
export type KdfPassesRadio = (typeof KDF_PASSES_RADIOS)[number];

export function kdfMemoryInRange(mib: number): boolean {
  return Number.isInteger(mib) && mib >= MIN_KDF_MEMORY_MIB && mib <= MAX_KDF_MEMORY_MIB;
}

export function kdfPassesInRange(passes: number): boolean {
  return Number.isInteger(passes) && passes >= MIN_KDF_PASSES && passes <= MAX_KDF_PASSES;
}

/** A cost from the wire (`{ memoryMib, passes }`), or `null` unless both are whole and in range. */
export function parseKdfCost(wire: unknown): KdfCost | null {
  if (typeof wire !== "object" || wire === null) return null;
  const { memoryMib, passes } = wire as { memoryMib?: unknown; passes?: unknown };
  if (typeof memoryMib !== "number" || typeof passes !== "number") return null;
  if (!kdfMemoryInRange(memoryMib) || !kdfPassesInRange(passes)) return null;
  return { memoryMib, passes };
}

export function kdfCostsEqual(a: KdfCost, b: KdfCost): boolean {
  return a.memoryMib === b.memoryMib && a.passes === b.passes;
}

/**
 * True when a guess costs less against `next` than against `current` in
 * either number: less memory or fewer passes (core `KdfCost::weaker_than`).
 */
export function kdfCostIsWeaker(next: KdfCost, current: KdfCost): boolean {
  return next.memoryMib < current.memoryMib || next.passes < current.passes;
}

/**
 * The memory as the screens name it: MiB below 1 GiB, and from 1 GiB the GiB
 * value when it has at most two decimals (1 GiB, 1.5 GiB), MiB otherwise.
 */
export function formatKdfMemory(mib: number, locale: string, t: Translate): string {
  const gib = mib / 1024;
  if (mib >= 1024 && Number.isInteger(gib * 100)) {
    return t("vault.kdf.memory_gib", { n: decimalFormat(locale, 2).format(gib) });
  }
  return t("vault.kdf.memory_mib", { n: String(mib) });
}

/** "256 MiB, 8 passes": the README of a new vault, the unlock window, and Info. */
export function kdfCostLabel(cost: KdfCost, locale: string, t: Translate): string {
  const memory = formatKdfMemory(cost.memoryMib, locale, t);
  return cost.passes === 1
    ? t("vault.kdf.cost_one_pass", { memory })
    : t("vault.kdf.cost", { memory, passes: String(cost.passes) });
}

/** A radio of one effort field: its title, its text, and its badge. */
export interface KdfRadioMeta {
  titleKey: I18nKey;
  descKey: I18nKey;
  badge?: PolicyRadioBadge;
}

/** The Memory to open radios. Their texts are the texts of their ranges. */
export const KDF_MEMORY_RADIO_META: Record<KdfMemoryRadio, KdfRadioMeta> = {
  128: {
    titleKey: "modal.settings.option.kdf.128mib",
    descKey: "modal.settings.kdf.range.memory_low",
  },
  256: {
    titleKey: "modal.settings.option.kdf.256mib",
    descKey: "modal.settings.kdf.range.memory_default",
    badge: "recommended",
  },
  1024: {
    titleKey: "modal.settings.option.kdf.1gib",
    descKey: "modal.settings.kdf.range.memory_much",
    badge: "more-secure",
  },
};

/** The Passes radios: each text carries at most a recommendation tied to the memory. */
export const KDF_PASSES_RADIO_META: Record<KdfPassesRadio, KdfRadioMeta> = {
  4: {
    titleKey: "modal.settings.option.kdf_passes.4",
    descKey: "modal.settings.option.kdf_passes.4_desc",
  },
  8: {
    titleKey: "modal.settings.option.kdf_passes.8",
    descKey: "modal.settings.option.kdf_passes.8_desc",
    badge: "default",
  },
  16: {
    titleKey: "modal.settings.option.kdf_passes.16",
    descKey: "modal.settings.option.kdf_passes.16_desc",
    badge: "more-secure",
  },
};

/**
 * True when the create makes a **new** `store/`, so the person chooses what
 * it is sealed with: the unlock effort and the storage value. Scratch, a
 * documents `.zip`, and a `.7z` import make one. A Upriv `.zip` and
 * create-from-backup (`importKind: "backup"`) copy a store as it is, which
 * keeps the unlock effort of its header and the storage value of its index,
 * so both show locked. A folder named `backups` is not that copy. A `.zip`
 * whose layout is still unknown stays locked, so a default is not shown as
 * chosen. Extract off stores that `.zip` as one file, in a new store.
 */
export function createVaultChoosesStoreSettings(draft: {
  source: "import" | "scratch" | null;
  importFileName: string;
  /** Present on drafts. A directory named `backups` does not hide the picker. */
  importFilePath?: string;
  importKind?: "file" | "backup";
  importShape?: "file" | "directory";
  importExtract?: boolean;
  zipLayout?: "store" | "files" | null;
}): boolean {
  if (draft.source !== "import") return true;
  if (draft.importKind === "backup") return false;
  if (draft.importShape === "directory") return true;
  const name = draft.importFileName.trim().toLowerCase();
  if (name.endsWith(".zip")) {
    if (draft.zipLayout === "store") return false;
    if (draft.importExtract === false) return true;
    return draft.zipLayout === "files";
  }
  return true;
}
