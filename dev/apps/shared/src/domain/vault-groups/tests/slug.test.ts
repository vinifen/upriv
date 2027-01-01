import { describe, expect, it } from "vitest";
import { displayNameToGroupId } from "../slug";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../../vault/constants";
import { slugIdIsValid } from "../slugId";
import { normalizeVaultGroup } from "../normalize";

describe("slugIdIsValid", () => {
  it("accepts a lowercase hyphenated id", () => {
    expect(slugIdIsValid("my-notes")).toBe(true);
  });

  it("rejects reserved, padded, and oversized ids", () => {
    expect(slugIdIsValid("con")).toBe(false);
    expect(slugIdIsValid("-notes")).toBe(false);
    expect(slugIdIsValid("notes-")).toBe(false);
    expect(slugIdIsValid("Notes")).toBe(false);
    expect(slugIdIsValid("a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH))).toBe(true);
    expect(slugIdIsValid("a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH + 1))).toBe(false);
  });
});

describe("displayNameToGroupId", () => {
  it("keeps plain letters and numbers, with a hyphen for the rest", () => {
    expect(displayNameToGroupId("Work Notes", [])).toBe("work-notes");
    expect(displayNameToGroupId("São Paulo", [])).toBe("sao-paulo");
    expect(displayNameToGroupId("Work_Notes!", [])).toBe("work-notes");
    expect(displayNameToGroupId("Straße", [])).toBe("stra-e");
    expect(displayNameToGroupId("Łódź", [])).toBe("odz");
  });

  it("numbers a taken id, and one a system refuses", () => {
    expect(displayNameToGroupId("Work Notes", ["work-notes"])).toBe("work-notes-2");
    expect(displayNameToGroupId("Work Notes", ["work-notes", "work-notes-2"])).toBe("work-notes-3");
    expect(displayNameToGroupId("CON", [])).toBe("con-2");
  });

  it("is vault when nothing of the name is left", () => {
    expect(displayNameToGroupId("写真", [])).toBe("vault");
    expect(displayNameToGroupId("!!!", ["vault"])).toBe("vault-2");
  });

  it("stops at the limit, its number included, and never ends in a hyphen", () => {
    const stem = "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH - 1);
    expect(displayNameToGroupId(`${stem} b`, [])).toBe(stem);
    expect(displayNameToGroupId(`${stem} b`, [stem])).toBe(`${stem.slice(1)}-2`);
  });
});

describe("normalizeVaultGroup", () => {
  it("trims ids, drops empty vault ids, and defaults an unknown sort", () => {
    const group = normalizeVaultGroup({
      id: "  work  ",
      displayName: "  Work  ",
      vaults: [" notes ", ""],
      vaultSort: "nope",
      vaultSortDirection: "desc",
    });
    expect(group.id).toBe("work");
    expect(group.vaults).toEqual(["notes"]);
    expect(group.vaultSort).toBe("order");
    expect(group.vaultSortDirection).toBe("desc");
  });
});
