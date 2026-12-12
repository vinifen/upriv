import { describe, expect, it } from "vitest";
import en from "../../../../locales/en.json";
import ptBR from "../../../../locales/pt-BR.json";
import type { I18nKey } from "../../../i18n/catalog";
import { interpolate } from "../../../i18n/interpolate";
import type { I18nParams } from "../../../i18n/types";
import {
  createVaultChoosesStoreSettings,
  DEFAULT_KDF_COST,
  formatKdfMemory,
  KDF_MEMORY_OTHER_START,
  KDF_MEMORY_RADIO_META,
  KDF_MEMORY_RADIOS,
  KDF_PASSES_OTHER_START,
  KDF_PASSES_RADIOS,
  kdfCostIsWeaker,
  kdfCostLabel,
  kdfCostsEqual,
  kdfMemoryInRange,
  kdfPassesInRange,
  MAX_KDF_MEMORY_MIB,
  MAX_KDF_PASSES,
  MIN_KDF_MEMORY_MIB,
  MIN_KDF_PASSES,
  parseKdfCost,
} from "../kdf";
import { memoryRange } from "../kdfInput";

function translator(catalog: Record<string, string>) {
  return (key: I18nKey, params?: I18nParams) => interpolate(catalog[key] ?? key, params);
}

const tEn = translator(en);
const tPt = translator(ptBR);

describe("the limits", () => {
  it("hold memory from 32 MiB to 8 GiB and passes from 1 to 64, whole numbers only", () => {
    expect([MIN_KDF_MEMORY_MIB, MAX_KDF_MEMORY_MIB]).toEqual([32, 8192]);
    expect([MIN_KDF_PASSES, MAX_KDF_PASSES]).toEqual([1, 64]);
    expect(kdfMemoryInRange(32)).toBe(true);
    expect(kdfMemoryInRange(8192)).toBe(true);
    expect(kdfMemoryInRange(31)).toBe(false);
    expect(kdfMemoryInRange(8193)).toBe(false);
    expect(kdfMemoryInRange(256.5)).toBe(false);
    expect(kdfPassesInRange(1)).toBe(true);
    expect(kdfPassesInRange(64)).toBe(true);
    expect(kdfPassesInRange(0)).toBe(false);
    expect(kdfPassesInRange(65)).toBe(false);
    expect(kdfPassesInRange(2.5)).toBe(false);
  });

  it("start at 256 MiB and 8 passes, both among the radios", () => {
    expect(DEFAULT_KDF_COST).toEqual({ memoryMib: 256, passes: 8 });
    expect(KDF_MEMORY_RADIOS).toContain(DEFAULT_KDF_COST.memoryMib);
    expect(KDF_PASSES_RADIOS).toContain(DEFAULT_KDF_COST.passes);
  });

  it("start the other inputs on a number no radio has, within the limits", () => {
    expect(KDF_MEMORY_RADIOS).not.toContain(KDF_MEMORY_OTHER_START);
    expect(KDF_PASSES_RADIOS).not.toContain(KDF_PASSES_OTHER_START);
    expect(kdfMemoryInRange(KDF_MEMORY_OTHER_START)).toBe(true);
    expect(kdfPassesInRange(KDF_PASSES_OTHER_START)).toBe(true);
  });
});

describe("parseKdfCost", () => {
  it("reads the wire's memory and passes", () => {
    expect(parseKdfCost({ memoryMib: 256, passes: 8 })).toEqual({ memoryMib: 256, passes: 8 });
    expect(parseKdfCost({ memoryMib: 8192, passes: 64 })).toEqual({
      memoryMib: 8192,
      passes: 64,
    });
  });

  it("reads nothing out of range, fractional, or of another type", () => {
    for (const wire of [
      { memoryMib: 31, passes: 8 },
      { memoryMib: 8193, passes: 8 },
      { memoryMib: 256, passes: 0 },
      { memoryMib: 256, passes: 65 },
      { memoryMib: 256.5, passes: 8 },
      { memoryMib: "256", passes: 8 },
      { memoryMib: 256 },
      null,
      "256mib",
      undefined,
    ]) {
      expect(parseKdfCost(wire)).toBeNull();
    }
  });
});

describe("comparing costs", () => {
  const current = { memoryMib: 256, passes: 8 };

  it("is equal only when both numbers are", () => {
    expect(kdfCostsEqual(current, { memoryMib: 256, passes: 8 })).toBe(true);
    expect(kdfCostsEqual(current, { memoryMib: 256, passes: 9 })).toBe(false);
    expect(kdfCostsEqual(current, { memoryMib: 512, passes: 8 })).toBe(false);
  });

  it("is weaker with less of either number, even with more of the other", () => {
    expect(kdfCostIsWeaker({ memoryMib: 128, passes: 8 }, current)).toBe(true);
    expect(kdfCostIsWeaker({ memoryMib: 256, passes: 4 }, current)).toBe(true);
    expect(kdfCostIsWeaker({ memoryMib: 4096, passes: 1 }, current)).toBe(true);
    expect(kdfCostIsWeaker({ memoryMib: 256, passes: 8 }, current)).toBe(false);
    expect(kdfCostIsWeaker({ memoryMib: 512, passes: 8 }, current)).toBe(false);
    expect(kdfCostIsWeaker({ memoryMib: 256, passes: 16 }, current)).toBe(false);
  });
});

describe("formatKdfMemory", () => {
  it("names MiB below 1 GiB, and GiB from it while the GiB has at most two decimals", () => {
    expect(formatKdfMemory(32, "en", tEn)).toBe("32 MiB");
    expect(formatKdfMemory(256, "en", tEn)).toBe("256 MiB");
    expect(formatKdfMemory(1023, "en", tEn)).toBe("1023 MiB");
    expect(formatKdfMemory(1024, "en", tEn)).toBe("1 GiB");
    expect(formatKdfMemory(1280, "en", tEn)).toBe("1.25 GiB");
    expect(formatKdfMemory(1536, "en", tEn)).toBe("1.5 GiB");
    expect(formatKdfMemory(8192, "en", tEn)).toBe("8 GiB");
    expect(formatKdfMemory(1100, "en", tEn)).toBe("1100 MiB");
    expect(formatKdfMemory(2402, "en", tEn)).toBe("2402 MiB");
  });

  it("writes the decimal separator of the locale", () => {
    expect(formatKdfMemory(1536, "pt-BR", tPt)).toBe("1,5 GiB");
    expect(formatKdfMemory(1280, "pt-BR", tPt)).toBe("1,25 GiB");
  });
});

describe("kdfCostLabel", () => {
  it("names the memory and the passes, one pass in the singular", () => {
    expect(kdfCostLabel({ memoryMib: 256, passes: 8 }, "en", tEn)).toBe("256 MiB, 8 passes");
    expect(kdfCostLabel({ memoryMib: 1024, passes: 1 }, "en", tEn)).toBe("1 GiB, 1 pass");
    expect(kdfCostLabel({ memoryMib: 1536, passes: 4 }, "pt-BR", tPt)).toBe("1,5 GiB, 4 passadas");
  });
});

describe("the Memory to unlock radios", () => {
  it("say what the range of their amount says, with its badge", () => {
    for (const mib of KDF_MEMORY_RADIOS) {
      const range = memoryRange(mib);
      expect(KDF_MEMORY_RADIO_META[mib].descKey).toBe(range.text.key);
      expect(KDF_MEMORY_RADIO_META[mib].badge).toBe(range.badge);
    }
  });
});

describe("createVaultChoosesStoreSettings", () => {
  it("lets scratch, a documents .zip, and .7z import choose what a new store is sealed with", () => {
    expect(createVaultChoosesStoreSettings({ source: "scratch", importFileName: "" })).toBe(true);
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importFileName: "Notes.zip",
        zipLayout: "files",
      }),
    ).toBe(true);
    expect(createVaultChoosesStoreSettings({ source: "import", importFileName: "Notes.7z" })).toBe(
      true,
    );
    expect(createVaultChoosesStoreSettings({ source: "import", importFileName: "" })).toBe(true);
  });

  it("keeps what a Upriv .zip's store already holds, and waits while a .zip is read", () => {
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importFileName: "Notes.upriv.zip",
        zipLayout: "store",
      }),
    ).toBe(false);
    expect(createVaultChoosesStoreSettings({ source: "import", importFileName: "Notes.zip" })).toBe(
      false,
    );
  });

  it("keeps a backup's store as it is, not a file that merely lives under backups/", () => {
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importKind: "backup",
        importFileName: "20260528120000-cold-storage.zip",
        importFilePath: "vaults/cold-storage/backups/20260528120000-cold-storage.zip",
      }),
    ).toBe(false);
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importFileName: "Notes.7z",
        importFilePath: "vaults/cold-storage/backups/Notes.7z",
      }),
    ).toBe(true);
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importFileName: "Notes.7z",
        importFilePath: "vaults/notes/backups/Notes.7z",
      }),
    ).toBe(true);
    expect(
      createVaultChoosesStoreSettings({
        source: "import",
        importFileName: "Notes.zip",
        importFilePath: "vaults/notes/backups/Notes.zip",
        zipLayout: "files",
      }),
    ).toBe(true);
  });
});
