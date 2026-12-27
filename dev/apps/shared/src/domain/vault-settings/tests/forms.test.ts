import { describe, expect, it } from "vitest";
import {
  changeKdfFormCanSubmit,
  changeKdfFormCost,
  changeKdfFormIsDirty,
  changeKdfFormIsDowngrade,
  changePasswordFormCanSubmit,
  changePasswordFormIsDirty,
  changeStorageFormCanSubmit,
  changeStorageFormIsDirty,
  EMPTY_CHANGE_PASSWORD_FIELDS,
} from "../forms";
import { kdfChoiceFromCost } from "../kdfInput";

const ENCRYPTED = { mode: "encrypted", plain_files: "chosen" } as const;
const PLAIN = { mode: "plain_text", plain_files: "chosen" } as const;

describe("the Storage form", () => {
  it("is dirty once the password is typed or the choice differs from the copy", () => {
    expect(changeStorageFormIsDirty({ password: "", storage: ENCRYPTED, current: ENCRYPTED })).toBe(
      false,
    );
    expect(
      changeStorageFormIsDirty({ password: "x", storage: ENCRYPTED, current: ENCRYPTED }),
    ).toBe(true);
    expect(changeStorageFormIsDirty({ password: "", storage: PLAIN, current: ENCRYPTED })).toBe(
      true,
    );
  });

  it("submits a different choice with the password, on a closed vault, once", () => {
    const form = { password: "secret", storage: PLAIN, current: ENCRYPTED };
    expect(changeStorageFormCanSubmit({ ...form, vaultListStatus: "closed" })).toBe(true);
    expect(changeStorageFormCanSubmit({ ...form, password: "", vaultListStatus: "closed" })).toBe(
      false,
    );
    expect(
      changeStorageFormCanSubmit({ ...form, storage: ENCRYPTED, vaultListStatus: "closed" }),
    ).toBe(false);
    expect(
      changeStorageFormCanSubmit({
        ...form,
        storage: { ...PLAIN, plain_files: "whole" },
        current: PLAIN,
        vaultListStatus: "closed",
      }),
    ).toBe(true);
    for (const vaultListStatus of ["open", "recovery", "closing"] as const) {
      expect(changeStorageFormCanSubmit({ ...form, vaultListStatus })).toBe(false);
    }
    expect(
      changeStorageFormCanSubmit({ ...form, vaultListStatus: "closed", submitting: true }),
    ).toBe(false);
  });
});

describe("the Unlock effort form", () => {
  const current = { memoryMib: 256, passes: 8 };
  const same = kdfChoiceFromCost(current);
  const more = kdfChoiceFromCost({ memoryMib: 1024, passes: 8 });

  it("saves what its fields read, the radios and the inputs alike", () => {
    expect(changeKdfFormCost(same)).toEqual(current);
    expect(
      changeKdfFormCost({
        memory: { radio: null, text: "1,5", last: 512, unit: "auto" },
        passes: { radio: null, text: "100", last: 12 },
      }),
    ).toEqual({ memoryMib: 1536, passes: 64 });
  });

  it("is dirty once the password is typed or the effort differs from the vault's", () => {
    expect(changeKdfFormIsDirty({ password: "", ...same, current })).toBe(false);
    expect(changeKdfFormIsDirty({ password: "x", ...same, current })).toBe(true);
    expect(changeKdfFormIsDirty({ password: "", ...more, current })).toBe(true);
    expect(
      changeKdfFormIsDirty({
        password: "",
        memory: same.memory,
        passes: { radio: null, text: "9", last: 12 },
        current,
      }),
    ).toBe(true);
  });

  it("submits a different effort with the password, on a closed vault, once", () => {
    const form = { password: "secret", ...more, current };
    expect(changeKdfFormCanSubmit({ ...form, vaultListStatus: "closed" })).toBe(true);
    expect(changeKdfFormCanSubmit({ ...form, ...same, vaultListStatus: "closed" })).toBe(false);
    expect(changeKdfFormCanSubmit({ ...form, password: "", vaultListStatus: "closed" })).toBe(
      false,
    );
    for (const vaultListStatus of ["open", "recovery", "closing"] as const) {
      expect(changeKdfFormCanSubmit({ ...form, vaultListStatus })).toBe(false);
    }
    expect(changeKdfFormCanSubmit({ ...form, vaultListStatus: "closed", submitting: true })).toBe(
      false,
    );
  });

  it("warns on less memory, and on fewer passes that more memory does not make up for", () => {
    const from = { memoryMib: 256, passes: 8 };
    expect(changeKdfFormIsDowngrade(from, { memoryMib: 128, passes: 8 })).toBe(true);
    expect(changeKdfFormIsDowngrade(from, { memoryMib: 128, passes: 16 })).toBe(true);
    expect(changeKdfFormIsDowngrade(from, { memoryMib: 256, passes: 4 })).toBe(true);
    expect(changeKdfFormIsDowngrade(from, { memoryMib: 512, passes: 3 })).toBe(true);
    expect(changeKdfFormIsDowngrade(from, { memoryMib: 1024, passes: 4 })).toBe(false);
    expect(changeKdfFormIsDowngrade(current, { memoryMib: 1024, passes: 8 })).toBe(false);
    expect(changeKdfFormIsDowngrade(current, { memoryMib: 256, passes: 16 })).toBe(false);
    expect(changeKdfFormIsDowngrade(current, current)).toBe(false);
  });
});

describe("changePasswordFormIsDirty", () => {
  it("is dirty when any password field is filled", () => {
    expect(changePasswordFormIsDirty(EMPTY_CHANGE_PASSWORD_FIELDS)).toBe(false);
    for (const patch of [
      { currentPassword: "x" },
      { newPassword: "y" },
      { confirmPassword: "z" },
    ]) {
      expect(changePasswordFormIsDirty({ ...EMPTY_CHANGE_PASSWORD_FIELDS, ...patch })).toBe(true);
    }
  });
});

describe("changePasswordFormCanSubmit", () => {
  it("requires current, matching new, and a different password", () => {
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "old",
        newPassword: "new-secret",
        confirmPassword: "new-secret",
        vaultListStatus: "closed",
      }),
    ).toBe(true);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "",
        newPassword: "new-secret",
        confirmPassword: "new-secret",
        vaultListStatus: "closed",
      }),
    ).toBe(false);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "old",
        newPassword: "new-secret",
        confirmPassword: "other",
        vaultListStatus: "closed",
      }),
    ).toBe(false);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "same",
        newPassword: "same",
        confirmPassword: "same",
        vaultListStatus: "closed",
      }),
    ).toBe(false);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "old",
        newPassword: "new-secret",
        confirmPassword: "new-secret",
        vaultListStatus: "closed",
        submitting: true,
      }),
    ).toBe(false);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "old",
        newPassword: "new-secret",
        confirmPassword: "new-secret",
        vaultListStatus: "open",
      }),
    ).toBe(false);
    expect(
      changePasswordFormCanSubmit({
        currentPassword: "old",
        newPassword: "new-secret",
        confirmPassword: "new-secret",
        vaultListStatus: "recovery",
      }),
    ).toBe(false);
  });
});
