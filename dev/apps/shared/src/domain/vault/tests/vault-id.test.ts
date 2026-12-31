import { describe, expect, it } from "vitest";
import cases from "../vault-id-cases.json";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../constants";
import {
  confirmsVaultId,
  isUprivFolderName,
  sameVaultId,
  textForFileName,
  vaultIdIsValid,
  vaultIdOf,
} from "../vaultId";

/** Every character of the case list's hexadecimal ranges. */
function charactersOf(ranges: readonly string[]): Set<number> {
  const all = new Set<number>();
  for (const range of ranges) {
    const [first, last = first] = range.split("-").map((end) => Number.parseInt(end, 16));
    for (let code = first; code <= last; code += 1) all.add(code);
  }
  return all;
}

/** The characters that `test` holds for, outside the surrogates, which are half a character. */
function charactersWhere(test: (char: string) => boolean): Set<number> {
  const all = new Set<number>();
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    if (test(String.fromCodePoint(code))) all.add(code);
  }
  return all;
}

describe("vaultIdOf", () => {
  it.each(cases.ids)("makes $id of $name", ({ name, id }) => {
    expect(vaultIdOf(name)).toBe(id);
  });

  it.each(cases.ids)("keeps $id as it is", ({ id }) => {
    expect(vaultIdOf(id)).toBe(id);
  });

  it("gives a composed and a decomposed name the same id", () => {
    for (const { name, id } of cases.ids) {
      expect(vaultIdOf(name.normalize("NFD"))).toBe(id);
    }
  });

  it("draws the emoji of the shared table as _", () => {
    const emoji = charactersOf(cases.emoji);
    // Beside a letter, so a mark that joins it is told apart from a character of its own.
    expect(charactersWhere((char) => char !== "_" && vaultIdOf(`写${char}`) === "写_")).toEqual(
      emoji,
    );
  });

  it("leaves out the characters of the shared table that nobody sees", () => {
    const invisible = charactersOf(cases.invisible);
    // The box around a number goes with its number.
    invisible.add(0x20e3);
    expect(charactersWhere((char) => vaultIdOf(`写${char}`) === "写")).toEqual(invisible);
  });
});

describe("textForFileName", () => {
  it.each(cases.fileNames)("writes $name as $text", ({ name, text }) => {
    expect(textForFileName(name)).toBe(text);
    expect(textForFileName(text)).toBe(text);
  });
});

describe("sameVaultId", () => {
  it.each(cases.keys)("$a and $b: $same", ({ a, b, same }) => {
    expect(sameVaultId(a, b)).toBe(same);
    expect(sameVaultId(b, a)).toBe(same);
  });
});

describe("vaultIdIsValid", () => {
  it("takes the id of a name a vault may have", () => {
    for (const id of ["notes", "my_notes", "写真-2026", "joao´s", "_", "constructor"]) {
      expect(vaultIdIsValid(id)).toBe(true);
    }
    expect(vaultIdIsValid("a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH))).toBe(true);
  });

  it("refuses any other text", () => {
    const refused = ["", "Notes", "são", "a b", ".a", "..", "a.", "a/b", "a:b", "con", "com¹.x"];
    for (const id of [...refused, "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH + 1)]) {
      expect(vaultIdIsValid(id)).toBe(false);
    }
  });

  it("refuses the names of Upriv's own folders", () => {
    for (const id of ["upriv-backups", "upriv-unlocked"]) {
      expect(isUprivFolderName(id)).toBe(true);
      expect(vaultIdIsValid(id)).toBe(false);
    }
    expect(isUprivFolderName("upriv")).toBe(false);
  });
});

describe("confirmsVaultId", () => {
  it("takes the id in capitals, with its accents apart, or with spaces around it", () => {
    expect(confirmsVaultId("notes", "notes")).toBe(true);
    expect(confirmsVaultId(" Notes ", "notes")).toBe(true);
    expect(confirmsVaultId("ガ".normalize("NFD"), "ガ")).toBe(true);
  });

  it("takes no other text", () => {
    expect(confirmsVaultId("", "notes")).toBe(false);
    expect(confirmsVaultId("note", "notes")).toBe(false);
    expect(confirmsVaultId("my notes", "my-notes")).toBe(false);
  });
});
