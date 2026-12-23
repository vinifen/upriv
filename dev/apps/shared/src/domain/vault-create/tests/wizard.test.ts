import { describe, expect, it } from "vitest";
import {
  firstInvalidCreateVaultField,
  getCreateVaultStepStatus,
  resolveCreateVaultFocusTarget,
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

  it("opens at identity when a prefilled draft has no explicit step", () => {
    expect(resolveCreateVaultOpenStep(createVaultDraftFixture(), null)).toBe("identity");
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
    expect(resolveCreateVaultFocusTarget("identity", undefined, false, draft)).toBe("displayName");
    expect(resolveCreateVaultFocusTarget("password", undefined, false, draft)).toBe("password");
  });

  it("starts a .7z's password step on the .7z's own password", () => {
    expect(resolveCreateVaultFocusTarget("password", undefined, false, sevenZip())).toBe(
      "archivePassword",
    );
  });

  it("does not steal focus when returning to a step untouched", () => {
    expect(resolveCreateVaultFocusTarget("identity", undefined, true, draft)).toBeNull();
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
    expect(resolveCreateVaultFocusTarget("identity", undefined, false, untested)).toBeNull();
    expect(resolveCreateVaultFocusTarget("identity", "displayName", true, untested)).toBeNull();
    const tested = sevenZip({ archivePasswordValidated: true });
    expect(resolveCreateVaultFocusTarget("identity", undefined, false, tested)).toBe("displayName");
    expect(resolveCreateVaultFocusTarget("identity", "displayName", true, tested)).toBe(
      "displayName",
    );
  });

  it("returns null for steps without a text field", () => {
    expect(resolveCreateVaultFocusTarget("source", undefined, false, draft)).toBeNull();
    expect(resolveCreateVaultFocusTarget("advanced", undefined, false, draft)).toBeNull();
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

describe("resolveCreateVaultNextKeyField", () => {
  it("jumps to the next field that still has an error", () => {
    expect(resolveCreateVaultNextKeyField("password", "password", ["password_mismatch"])).toBe(
      "passwordConfirm",
    );
  });

  it("skips valid fields, then runs Next", () => {
    expect(resolveCreateVaultNextKeyField("password", "password", [])).toBeNull();
    expect(resolveCreateVaultNextKeyField("identity", "displayName", [])).toBeNull();
  });

  it("stays on an invalid field so Next shows its error", () => {
    expect(resolveCreateVaultNextKeyField("identity", "displayName", ["empty"])).toBeNull();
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
    expect(firstInvalidCreateVaultField("general", ["group_missing"])).toBeNull();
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
    expect(shouldShowCreateVaultInlineErrors("identity", new Set(), false)).toBe(false);
    expect(shouldShowCreateVaultInlineErrors("identity", new Set(["identity"]), false)).toBe(true);
  });
});

describe("getCreateVaultStepStatus", () => {
  it("shows incomplete before attempt even when invalid", () => {
    expect(
      getCreateVaultStepStatus(
        "identity",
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
        "identity",
        createVaultDraftFixture([], { displayName: "" }),
        [],
        new Set(["identity"]),
        false,
      ),
    ).toBe("error");
  });
});
