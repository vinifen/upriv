import { describe, expect, it } from "vitest";
import {
  firstInvalidCreateVaultField,
  getCreateVaultStepStatus,
  resolveCreateVaultFocusTarget,
  resolveCreateVaultKeyboardTarget,
  resolveCreateVaultNextKeyField,
  resolveCreateVaultOpenStep,
  shouldSelectCreateVaultFocusText,
  shouldShowCreateVaultInlineErrors,
} from "..";
import type { CreateVaultDraft } from "..";
import { createVaultDraftFixture } from "./fixtures";

describe("resolveCreateVaultOpenStep", () => {
  it("opens at source for an empty draft", () => {
    expect(resolveCreateVaultOpenStep(null, null)).toBe("source");
  });

  it("opens at the name when a prefilled draft has no explicit step", () => {
    expect(resolveCreateVaultOpenStep(createVaultDraftFixture(), null)).toBe("name");
  });

  it("honors an explicit initial step", () => {
    expect(resolveCreateVaultOpenStep(null, "password")).toBe("password");
  });
});

describe("resolveCreateVaultFocusTarget", () => {
  const draft = createVaultDraftFixture();
  /** A `.7z` whose settings switch is on: its test locks the fields it may fill. */
  const sevenZip = (overrides: Partial<CreateVaultDraft> = {}) =>
    createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes-sevenzip.7z",
      importFilePath: "/home/me/Notes-sevenzip.7z",
      ...overrides,
    });

  it("focuses the step default on first visit", () => {
    expect(resolveCreateVaultFocusTarget("name", undefined, false, draft)).toBe("displayName");
    expect(resolveCreateVaultFocusTarget("password", undefined, false, draft)).toBe("password");
  });

  it("starts a .7z's password step on the .7z's own password", () => {
    expect(resolveCreateVaultFocusTarget("password", undefined, false, sevenZip())).toBe(
      "archivePassword",
    );
  });

  it("does not steal focus when returning to a step untouched", () => {
    expect(resolveCreateVaultFocusTarget("name", undefined, true, draft)).toBeNull();
  });

  it("restores where the user left off", () => {
    expect(resolveCreateVaultFocusTarget("password", "passwordConfirm", true, draft)).toBe(
      "passwordConfirm",
    );
  });

  it("restores the vault's own password only while a new one is chosen", () => {
    const same = sevenZip({ vaultPasswordChoice: "archive" });
    expect(resolveCreateVaultFocusTarget("password", "password", true, same)).toBeNull();
    expect(resolveCreateVaultFocusTarget("password", "passwordConfirm", true, same)).toBeNull();
    const own = sevenZip({ vaultPasswordChoice: "own" });
    expect(resolveCreateVaultFocusTarget("password", "password", true, own)).toBe("password");
    expect(resolveCreateVaultFocusTarget("password", "passwordConfirm", true, own)).toBe(
      "passwordConfirm",
    );
  });

  it("restores the .7z's password only while the file asks for it", () => {
    expect(resolveCreateVaultFocusTarget("password", "archivePassword", true, draft)).toBeNull();
    expect(resolveCreateVaultFocusTarget("password", "archivePassword", true, sevenZip())).toBe(
      "archivePassword",
    );
  });

  it("leaves the display name locked until the .7z's test passes", () => {
    const untested = sevenZip();
    expect(resolveCreateVaultFocusTarget("name", undefined, false, untested)).toBeNull();
    expect(resolveCreateVaultFocusTarget("name", "displayName", true, untested)).toBeNull();
    const tested = sevenZip({ archivePasswordValidated: true });
    expect(resolveCreateVaultFocusTarget("name", undefined, false, tested)).toBe("displayName");
    expect(resolveCreateVaultFocusTarget("name", "displayName", true, tested)).toBe("displayName");
  });

  it("returns null for steps without a text field", () => {
    expect(resolveCreateVaultFocusTarget("source", undefined, false, draft)).toBeNull();
    expect(resolveCreateVaultFocusTarget("settings", undefined, false, draft)).toBeNull();
    const storeZip = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes-upriv.zip",
      importFilePath: "/home/me/Notes-upriv.zip",
      importLayout: "store",
    });
    expect(resolveCreateVaultFocusTarget("password", undefined, false, storeZip)).toBeNull();
  });

  it("starts the password step of a .7z with no password on the vault's own", () => {
    const open = sevenZip({ archivePassword: "", archivePasswordValidated: true });
    expect(resolveCreateVaultFocusTarget("password", undefined, false, open)).toBe("password");
    expect(resolveCreateVaultFocusTarget("password", "passwordConfirm", true, open)).toBe(
      "passwordConfirm",
    );
    expect(resolveCreateVaultFocusTarget("password", "archivePassword", true, open)).toBeNull();
  });
});

describe("resolveCreateVaultKeyboardTarget", () => {
  const empty = createVaultDraftFixture([], { displayName: "", password: "" });

  it("opens the keyboard for a step's empty field", () => {
    expect(resolveCreateVaultKeyboardTarget("name", false, empty)).toBe("displayName");
    expect(resolveCreateVaultKeyboardTarget("password", false, empty)).toBe("password");
  });

  it("keeps it closed for a field the import or a backup filled", () => {
    const filled = createVaultDraftFixture([], { displayName: "Notes 2", password: "typed" });
    expect(resolveCreateVaultKeyboardTarget("name", false, filled)).toBeNull();
    expect(resolveCreateVaultKeyboardTarget("password", false, filled)).toBeNull();
  });

  it("keeps it closed when the person comes back to a step", () => {
    expect(resolveCreateVaultKeyboardTarget("name", true, empty)).toBeNull();
    expect(resolveCreateVaultKeyboardTarget("password", true, empty)).toBeNull();
  });

  it("keeps it closed on a step with nothing to type", () => {
    expect(resolveCreateVaultKeyboardTarget("source", false, empty)).toBeNull();
    expect(resolveCreateVaultKeyboardTarget("settings", false, empty)).toBeNull();
  });
});

describe("resolveCreateVaultNextKeyField", () => {
  it("jumps to the next field that still has an error", () => {
    expect(resolveCreateVaultNextKeyField("password", "password", ["password_mismatch"])).toBe(
      "passwordConfirm",
    );
  });

  it("skips valid fields, then runs Next", () => {
    expect(resolveCreateVaultNextKeyField("password", "password", [])).toBeNull();
    expect(resolveCreateVaultNextKeyField("name", "displayName", [])).toBeNull();
  });

  it("stays on an invalid field so Next shows its error", () => {
    expect(resolveCreateVaultNextKeyField("name", "displayName", ["empty"])).toBeNull();
    expect(
      resolveCreateVaultNextKeyField("password", "password", [
        "password_empty",
        "password_mismatch",
      ]),
    ).toBeNull();
  });

  it("goes back to an earlier invalid field", () => {
    expect(resolveCreateVaultNextKeyField("password", "passwordConfirm", ["password_empty"])).toBe(
      "password",
    );
  });

  it("moves from a tested .7z password to the vault's own password", () => {
    expect(resolveCreateVaultNextKeyField("password", "archivePassword", ["password_empty"])).toBe(
      "password",
    );
    expect(
      resolveCreateVaultNextKeyField("password", "archivePassword", ["archive_password_untested"]),
    ).toBeNull();
  });
});

describe("firstInvalidCreateVaultField", () => {
  it("picks the first field with an error, or null when the step is valid", () => {
    expect(
      firstInvalidCreateVaultField("password", ["archive_password_empty", "password_empty"]),
    ).toBe("archivePassword");
    expect(firstInvalidCreateVaultField("password", ["password_mismatch"])).toBe("passwordConfirm");
    expect(firstInvalidCreateVaultField("password", [])).toBeNull();
    expect(firstInvalidCreateVaultField("settings", ["group_missing"])).toBeNull();
  });
});

describe("shouldSelectCreateVaultFocusText", () => {
  it("selects the vault name so typing replaces a prefilled value", () => {
    expect(shouldSelectCreateVaultFocusText("displayName")).toBe(true);
    expect(shouldSelectCreateVaultFocusText("password")).toBe(false);
  });
});

describe("shouldShowCreateVaultInlineErrors", () => {
  it("hides inline errors until the step is attempted", () => {
    expect(shouldShowCreateVaultInlineErrors("name", new Set(), false)).toBe(false);
    expect(shouldShowCreateVaultInlineErrors("name", new Set(["name"]), false)).toBe(true);
  });
});

describe("getCreateVaultStepStatus", () => {
  it("shows incomplete before attempt even when invalid", () => {
    expect(
      getCreateVaultStepStatus(
        "name",
        createVaultDraftFixture([], { displayName: "" }),
        [],
        new Set(),
        false,
      ),
    ).toBe("incomplete");
  });

  it("shows error after the step was attempted", () => {
    expect(
      getCreateVaultStepStatus(
        "name",
        createVaultDraftFixture([], { displayName: "" }),
        [],
        new Set(["name"]),
        false,
      ),
    ).toBe("error");
  });
});
