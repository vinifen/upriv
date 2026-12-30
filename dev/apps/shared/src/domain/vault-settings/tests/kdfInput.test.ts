import { describe, expect, it } from "vitest";
import en from "../../../../locales/en.json";
import ptBR from "../../../../locales/pt-BR.json";
import { interpolate } from "../../../i18n/interpolate";
import {
  cleanMemoryInput,
  cleanPassesInput,
  fieldFromValue,
  KDF_MEMORY_UNIT_CHOICES,
  KDF_MEMORY_UNIT_LABEL,
  kdfChoiceFromCost,
  kdfCostFromChoice,
  leaveKdfChoice,
  leaveMemoryField,
  leaveMemoryInput,
  leavePassesField,
  leavePassesInput,
  memoryLine,
  memoryOfField,
  memoryOfInput,
  memoryRange,
  memoryUnitShown,
  passesLine,
  passesOfField,
  passesOfInput,
  passesRange,
  readMemoryInput,
  readPassesInput,
  typeMemory,
  typePasses,
  type KdfField,
  type KdfMemoryField,
  type KdfMemoryUnitChoice,
  type KdfText,
} from "../kdfInput";

function say(catalog: Record<string, string>, text: KdfText): string {
  return interpolate(catalog[text.key] ?? text.key, text.params);
}

const enLine = (text: string, last = 512) => say(en, memoryLine(text, last, "en"));
const enLineIn = (text: string, unit: KdfMemoryUnitChoice, last = 512) =>
  say(en, memoryLine(text, last, "en", unit));

/** A memory field with its unit select on Auto. */
const auto = (field: KdfField): KdfMemoryField => ({ ...field, unit: "auto" });

describe("cleaning what is typed", () => {
  it("keeps digits and the first comma or dot in the memory input", () => {
    expect(cleanMemoryInput("1,5")).toBe("1,5");
    expect(cleanMemoryInput("2.402")).toBe("2.402");
    expect(cleanMemoryInput("1,5,3")).toBe("1,53");
    expect(cleanMemoryInput("1.5,3")).toBe("1.53");
    expect(cleanMemoryInput(" 2 GiB")).toBe("2");
    expect(cleanMemoryInput("abc")).toBe("");
    expect(cleanMemoryInput("-4")).toBe("4");
  });

  it("keeps digits only in the passes input", () => {
    expect(cleanPassesInput("12")).toBe("12");
    expect(cleanPassesInput("1.5")).toBe("15");
    expect(cleanPassesInput("-8x")).toBe("8");
    expect(cleanPassesInput("abc")).toBe("");
  });
});

describe("reading the memory input", () => {
  it("reads up to 31 as GiB and 32 and up as MiB, rounded to a whole MiB", () => {
    expect(readMemoryInput("4")).toEqual({
      typed: 4,
      unit: "GiB",
      mib: 4096,
      exact: true,
      limit: null,
    });
    expect(readMemoryInput("1,5")).toMatchObject({ unit: "GiB", mib: 1536, exact: true });
    expect(readMemoryInput("0.5")).toMatchObject({ unit: "GiB", mib: 512, exact: true });
    expect(readMemoryInput("2,3")).toMatchObject({ unit: "GiB", mib: 2355, exact: false });
    expect(readMemoryInput("32")).toMatchObject({ unit: "MiB", mib: 32, exact: true });
    expect(readMemoryInput("34")).toMatchObject({ unit: "MiB", mib: 34, exact: true });
    expect(readMemoryInput("2402")).toMatchObject({ unit: "MiB", mib: 2402, exact: true });
    expect(readMemoryInput("32,5")).toMatchObject({ unit: "MiB", mib: 33, exact: false });
    expect(readMemoryInput(",5")).toMatchObject({ unit: "GiB", mib: 512 });
    expect(readMemoryInput("5,")).toMatchObject({ unit: "GiB", mib: 5120 });
  });

  it("holds a number beyond a limit to that limit", () => {
    expect(readMemoryInput("8")).toMatchObject({ mib: 8192, limit: null });
    expect(readMemoryInput("16")).toMatchObject({ unit: "GiB", mib: 8192, limit: "max" });
    expect(readMemoryInput("31")).toMatchObject({ unit: "GiB", mib: 8192, limit: "max" });
    expect(readMemoryInput("9000")).toMatchObject({ unit: "MiB", mib: 8192, limit: "max" });
    expect(readMemoryInput("0")).toMatchObject({ unit: "GiB", mib: 32, limit: "min" });
    expect(readMemoryInput("0,01")).toMatchObject({ unit: "GiB", mib: 32, limit: "min" });
  });

  it("reads nothing without a digit", () => {
    expect(readMemoryInput("")).toBeNull();
    expect(readMemoryInput(",")).toBeNull();
    expect(readMemoryInput("GiB")).toBeNull();
  });
});

describe("the line under the memory input", () => {
  it("says how the number was read, with = when exact and ≈ when rounded", () => {
    expect(enLine("4")).toBe("Read as 4 GiB = 4096 MiB");
    expect(enLine("1,5")).toBe("Read as 1.5 GiB = 1536 MiB");
    expect(enLine("0,5")).toBe("Read as 0.5 GiB = 512 MiB");
    expect(enLine("2,3")).toBe("Read as 2.3 GiB ≈ 2355 MiB");
    expect(enLine("2.402")).toBe("Read as 2.402 GiB ≈ 2460 MiB");
    expect(enLine("34")).toBe("Read as 34 MiB");
    expect(enLine("32,5")).toBe("Read as 32.5 MiB ≈ 33 MiB");
  });

  it("names the GiB of an amount typed in MiB from 1 GiB on", () => {
    expect(enLine("1024")).toBe("Read as 1024 MiB = 1 GiB");
    expect(enLine("1536")).toBe("Read as 1536 MiB = 1.5 GiB");
    expect(enLine("2402")).toBe("Read as 2402 MiB ≈ 2.3 GiB");
  });

  it("says which limit a number beyond one becomes", () => {
    expect(enLine("16")).toBe("Read as 16 GiB: over the maximum, becomes 8 GiB (8192 MiB)");
    expect(enLine("9000")).toBe("Read as 9000 MiB: over the maximum, becomes 8192 MiB (8 GiB)");
    expect(enLine("0")).toBe("Read as 0 GiB: under the minimum, becomes 32 MiB");
  });

  it("says what an empty input goes back to", () => {
    expect(enLine("", 700)).toBe("Empty: goes back to 700 MiB");
    expect(enLine("abc", 512)).toBe("Empty: goes back to 512 MiB");
  });

  it("writes the decimal separator of the locale", () => {
    expect(say(ptBR, memoryLine("1.5", 512, "pt-BR"))).toBe("Lido como 1,5 GiB = 1536 MiB");
    expect(say(ptBR, memoryLine("2402", 512, "pt-BR"))).toBe("Lido como 2402 MiB ≈ 2,3 GiB");
  });
});

describe("reading the passes input", () => {
  it.each([
    ["1", 1, null],
    ["7", 7, null],
    ["8", 8, null],
    ["12", 12, null],
    ["16", 16, null],
    ["33", 33, null],
    ["64", 64, null],
    ["007", 7, null],
    ["0", 1, "min"],
    ["000", 1, "min"],
    ["100", 64, "max"],
  ] as const)("reads %s as %i passes", (text, passes, limit) => {
    expect(readPassesInput(text)).toMatchObject({ passes, limit });
  });

  it("drops leading zeros from what it shows and reads nothing without a digit", () => {
    expect(readPassesInput("007")?.typed).toBe("7");
    expect(readPassesInput("000")?.typed).toBe("0");
    expect(readPassesInput("")).toBeNull();
    expect(readPassesInput("x")).toBeNull();
  });
});

describe("the line under the passes input", () => {
  const line = (text: string, last = 12) => say(en, passesLine(text, last));

  it("says the count, or the limit a number beyond one becomes", () => {
    expect(line("1")).toBe("1 pass");
    expect(line("12")).toBe("12 passes");
    expect(line("007")).toBe("7 passes");
    expect(line("100")).toBe("Read as 100: over the maximum, becomes 64 passes");
    expect(line("0")).toBe("Read as 0: under the minimum, becomes 1 pass");
  });

  it("says what an empty input goes back to", () => {
    expect(line("", 12)).toBe("Empty: goes back to 12 passes");
    expect(line("", 1)).toBe("Empty: goes back to 1 pass");
  });
});

describe("the range of a memory amount", () => {
  it.each([
    [32, "memory_least", "less-secure"],
    [127, "memory_least", "less-secure"],
    [128, "memory_low", undefined],
    [255, "memory_low", undefined],
    [256, "memory_default", "default"],
    [257, "memory_more", undefined],
    [1023, "memory_more", undefined],
    [1024, "memory_much", "more-secure"],
    [2047, "memory_much", "more-secure"],
    [2048, "memory_large", "more-secure"],
    [4096, "memory_large", "more-secure"],
    [4097, "memory_largest", "more-secure"],
    [8192, "memory_largest", "more-secure"],
  ] as const)("%i MiB reads %s", (mib, key, badge) => {
    const range = memoryRange(mib);
    expect(range.text.key).toBe(`modal.vault_settings.kdf.range.${key}`);
    expect(range.badge).toBe(badge);
  });

  it("wears the less-secure tone only below 128 MiB", () => {
    expect(memoryRange(64).tone).toBe("less-secure");
    expect(memoryRange(128).tone).toBeUndefined();
  });
});

describe("the range of a pass count", () => {
  it.each([
    [1, "passes_one", "less-secure"],
    [2, "passes_few", undefined],
    [7, "passes_few", undefined],
    [8, "passes_default", "default"],
    [9, "passes_more", undefined],
    [15, "passes_more", undefined],
    [16, "passes_many", "more-secure"],
    [32, "passes_many", "more-secure"],
    [33, "passes_most", "more-secure"],
    [64, "passes_most", "more-secure"],
  ] as const)("%i passes read %s", (passes, key, badge) => {
    const range = passesRange(passes, "en");
    expect(range.text.key).toBe(`modal.vault_settings.kdf.range.${key}`);
    expect(range.badge).toBe(badge);
  });

  it("names how many times 8 passes it costs", () => {
    expect(say(en, passesRange(12, "en").text)).toBe(
      "More protection than 8: 1.5 times the protection and the time to unlock.",
    );
    expect(say(en, passesRange(16, "en").text)).toBe(
      "2 times the protection and the time to unlock of 8 passes.",
    );
    expect(say(ptBR, passesRange(64, "pt-BR").text)).toBe(
      "8 vezes a proteção e o tempo para desbloquear de 8 passadas; uma espera longa no celular.",
    );
    expect(passesRange(1, "en").tone).toBe("less-secure");
  });
});

describe("leaving an input", () => {
  it("holds the memory to its limits, keeps what is in range, and fills an empty input", () => {
    expect(leaveMemoryInput("16", 512)).toBe("8192");
    expect(leaveMemoryInput("9000", 512)).toBe("8192");
    expect(leaveMemoryInput("0", 512)).toBe("32");
    expect(leaveMemoryInput("1,5", 512)).toBe("1,5");
    expect(leaveMemoryInput("0,5", 512)).toBe("0,5");
    expect(leaveMemoryInput("007", 512)).toBe("7");
    expect(leaveMemoryInput(" 2.3 GiB", 512)).toBe("2.3");
    expect(leaveMemoryInput("", 700)).toBe("700");
    expect(leaveMemoryInput("abc", 700)).toBe("700");
  });

  it("writes the passes it saves, and fills an empty input", () => {
    expect(leavePassesInput("100", 12)).toBe("64");
    expect(leavePassesInput("0", 12)).toBe("1");
    expect(leavePassesInput("007", 12)).toBe("7");
    expect(leavePassesInput("", 12)).toBe("12");
  });
});

describe("the fields", () => {
  it("show a value as its radio when one has it, otherwise as Another", () => {
    expect(fieldFromValue(256, [128, 256, 1024], 512)).toEqual({
      radio: 256,
      text: "512",
      last: 512,
    });
    expect(fieldFromValue(2048, [128, 256, 1024], 512)).toEqual({
      radio: null,
      text: "2048",
      last: 2048,
    });
    expect(kdfChoiceFromCost({ memoryMib: 256, passes: 8 })).toEqual({
      memory: { radio: 256, text: "512", last: 512, unit: "auto" },
      passes: { radio: 8, text: "12", last: 12 },
    });
    expect(kdfChoiceFromCost({ memoryMib: 1536, passes: 3 })).toEqual({
      memory: { radio: null, text: "1536", last: 1536, unit: "auto" },
      passes: { radio: null, text: "3", last: 3 },
    });
  });

  it("save the radio, or what the input reads, or the last number", () => {
    expect(memoryOfField(auto({ radio: 128, text: "9", last: 512 }))).toBe(128);
    expect(memoryOfField(auto({ radio: null, text: "1,5", last: 512 }))).toBe(1536);
    expect(memoryOfField(auto({ radio: null, text: "16", last: 512 }))).toBe(8192);
    expect(memoryOfField(auto({ radio: null, text: "", last: 700 }))).toBe(700);
    expect(passesOfField({ radio: 16, text: "3", last: 12 })).toBe(16);
    expect(passesOfField({ radio: null, text: "100", last: 12 })).toBe(64);
    expect(passesOfField({ radio: null, text: "", last: 12 })).toBe(12);
    expect(
      kdfCostFromChoice({
        memory: auto({ radio: null, text: "2", last: 512 }),
        passes: { radio: 4, text: "12", last: 12 },
      }),
    ).toEqual({ memoryMib: 2048, passes: 4 });
  });

  it("let Another's lines describe its own input while a radio is chosen", () => {
    expect(memoryOfInput(auto({ radio: 256, text: "512", last: 512 }))).toBe(512);
    expect(memoryOfInput(auto({ radio: 256, text: "", last: 700 }))).toBe(700);
    expect(memoryOfInput({ radio: 256, text: "1,5", last: 512, unit: "GiB" })).toBe(1536);
    expect(passesOfInput({ radio: 16, text: "12", last: 8 })).toBe(12);
    expect(passesOfInput({ radio: 16, text: "", last: 8 })).toBe(8);
    expect(memoryOfField(auto({ radio: 256, text: "512", last: 512 }))).toBe(256);
    expect(passesOfField({ radio: 16, text: "12", last: 8 })).toBe(16);
  });

  it("choose Another once its input is typed in, with the text cleaned", () => {
    expect(typeMemory(auto({ radio: 256, text: "512", last: 512 }), "1,5x")).toEqual({
      radio: null,
      text: "1,5",
      last: 512,
      unit: "auto",
    });
    expect(typePasses({ radio: 8, text: "12", last: 12 }, "2a0")).toEqual({
      radio: null,
      text: "20",
      last: 12,
    });
  });

  it("keep the number an input held once it is left", () => {
    expect(leaveMemoryField(auto({ radio: null, text: "2", last: 700 }))).toEqual({
      radio: null,
      text: "2",
      last: 2048,
      unit: "auto",
    });
    expect(leaveMemoryField(auto({ radio: null, text: "16", last: 700 }))).toEqual({
      radio: null,
      text: "8192",
      last: 8192,
      unit: "auto",
    });
    expect(leaveMemoryField(auto({ radio: null, text: "", last: 700 }))).toEqual({
      radio: null,
      text: "700",
      last: 700,
      unit: "auto",
    });
    expect(leavePassesField({ radio: null, text: "100", last: 12 })).toEqual({
      radio: null,
      text: "64",
      last: 64,
    });
    expect(
      leaveKdfChoice({
        memory: auto({ radio: null, text: "0", last: 512 }),
        passes: { radio: 8, text: "", last: 12 },
      }),
    ).toEqual({
      memory: { radio: null, text: "32", last: 32, unit: "auto" },
      passes: { radio: 8, text: "12", last: 12 },
    });
  });
});

describe("the unit select", () => {
  it("lists Auto, MiB and GiB, each with its label", () => {
    expect(KDF_MEMORY_UNIT_CHOICES).toEqual(["auto", "MiB", "GiB"]);
    for (const unit of KDF_MEMORY_UNIT_CHOICES) {
      expect((en as Record<string, string>)[KDF_MEMORY_UNIT_LABEL[unit]]).toBeTruthy();
    }
  });

  it("shows the unit Auto reads, Auto while the input holds no number, and a fixed unit as it is", () => {
    expect(memoryUnitShown(auto({ radio: null, text: "4", last: 512 }))).toBe("GiB");
    expect(memoryUnitShown(auto({ radio: null, text: "512", last: 512 }))).toBe("MiB");
    expect(memoryUnitShown(auto({ radio: null, text: "", last: 512 }))).toBe("auto");
    expect(memoryUnitShown({ radio: null, text: "4", last: 512, unit: "MiB" })).toBe("MiB");
    expect(memoryUnitShown({ radio: null, text: "", last: 512, unit: "GiB" })).toBe("GiB");
  });

  it("reads the number in MiB, held to the limits and rounded to a whole MiB", () => {
    expect(readMemoryInput("4", "MiB")).toMatchObject({ unit: "MiB", mib: 32, limit: "min" });
    expect(readMemoryInput("31", "MiB")).toMatchObject({ mib: 32, limit: "min" });
    expect(readMemoryInput("32", "MiB")).toMatchObject({ mib: 32, exact: true, limit: null });
    expect(readMemoryInput("512,4", "MiB")).toMatchObject({ mib: 512, exact: false });
    expect(readMemoryInput("512.6", "MiB")).toMatchObject({ mib: 513, exact: false });
    expect(readMemoryInput("8192", "MiB")).toMatchObject({ mib: 8192, limit: null });
    expect(readMemoryInput("8193", "MiB")).toMatchObject({ mib: 8192, limit: "max" });
    expect(readMemoryInput("", "MiB")).toBeNull();
  });

  it("reads the number in GiB, held to the limits and rounded to a whole MiB", () => {
    expect(readMemoryInput("64", "GiB")).toMatchObject({ unit: "GiB", mib: 8192, limit: "max" });
    expect(readMemoryInput("8", "GiB")).toMatchObject({ mib: 8192, exact: true, limit: null });
    expect(readMemoryInput("0,03125", "GiB")).toMatchObject({ mib: 32, exact: true, limit: null });
    expect(readMemoryInput("0.03", "GiB")).toMatchObject({ mib: 32, limit: "min" });
    expect(readMemoryInput("0,5", "GiB")).toMatchObject({ mib: 512, exact: true });
    expect(readMemoryInput("2.3", "GiB")).toMatchObject({ mib: 2355, exact: false });
    expect(readMemoryInput("abc", "GiB")).toBeNull();
  });

  it("writes a limit and an empty input's number exactly in the chosen unit", () => {
    expect(leaveMemoryInput("4", 512, "MiB")).toBe("32");
    expect(leaveMemoryInput("9999", 512, "MiB")).toBe("8192");
    expect(leaveMemoryInput("", 700, "MiB")).toBe("700");
    expect(leaveMemoryInput("0", 512, "GiB")).toBe("0.03125");
    expect(leaveMemoryInput("64", 512, "GiB")).toBe("8");
    expect(leaveMemoryInput("", 512, "GiB")).toBe("0.5");
    expect(leaveMemoryInput("1,5", 512, "GiB")).toBe("1,5");
    expect(leaveMemoryInput("0512", 512, "MiB")).toBe("512");
  });

  it("keeps the number when the unit changes, changing only how it reads", () => {
    const typed = auto({ radio: null, text: "512", last: 256 });
    const inGib: KdfMemoryField = { ...typed, unit: "GiB" };
    expect(inGib.text).toBe("512");
    expect(memoryOfField(inGib)).toBe(8192);
    expect(enLineIn("512", "GiB")).toBe(
      "Read as 512 GiB: over the maximum, becomes 8 GiB (8192 MiB)",
    );
    expect(leaveMemoryField(inGib)).toEqual({ ...inGib, text: "8", last: 8192 });
    expect(memoryOfField({ ...typed, text: "4", unit: "MiB" })).toBe(32);
  });

  it("says what the number reads as in the chosen unit", () => {
    expect(enLineIn("4", "MiB")).toBe("Read as 4 MiB: under the minimum, becomes 32 MiB");
    expect(enLineIn("2048", "MiB")).toBe("Read as 2048 MiB = 2 GiB");
    expect(enLineIn("0.03125", "GiB")).toBe("Read as 0.03125 GiB = 32 MiB");
    expect(enLineIn("40", "GiB")).toBe(
      "Read as 40 GiB: over the maximum, becomes 8 GiB (8192 MiB)",
    );
    expect(enLineIn("", "GiB")).toBe("Empty: goes back to 512 MiB");
  });
});
