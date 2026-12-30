/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { kdfChoiceFromCost, RpcError, VAULT_ERROR_CODES, type VaultStorage } from "@upriv/shared";
import {
  useVaultChangeScreens,
  type StorageChangeOutcome,
  type UseVaultChangeScreensOptions,
} from "@upriv/shared/react";

const ENCRYPTED: VaultStorage = { mode: "encrypted", plain_files: "chosen" };
const PLAIN: VaultStorage = { mode: "plain_text", plain_files: "chosen" };

/** Options for a closed vault `notes` whose window shows `area`. */
function options(over: Partial<UseVaultChangeScreensOptions> = {}): UseVaultChangeScreensOptions {
  return {
    open: true,
    vaultId: "notes",
    area: "storage",
    vaultListStatus: "closed",
    kdf: { memoryMib: 256, passes: 8 },
    storage: ENCRYPTED,
    passwordChangeUnfinished: false,
    passwordChange: {
      job: null,
      outcome: null,
      change: vi.fn(() => true),
      finish: vi.fn(() => true),
      stop: vi.fn(),
    },
    kdfChange: { job: null, outcome: null, change: vi.fn(() => true), stop: vi.fn() },
    storageChange: { job: null, outcome: null, change: vi.fn(() => true), stop: vi.fn() },
    t: (key) => key,
    errorKey: () => "error.settings_save_failed",
    notice: vi.fn(),
    dismissConfirm: vi.fn(),
    ...over,
  };
}

function render(initial: UseVaultChangeScreensOptions) {
  return renderHook((props: UseVaultChangeScreensOptions) => useVaultChangeScreens(props), {
    initialProps: initial,
  });
}

function storageOutcome(over: Partial<StorageChangeOutcome>): StorageChangeOutcome {
  return { vaultId: "notes", storage: PLAIN, seq: 1, error: null, ...over };
}

const WRONG_PASSWORD = new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "wrong");

describe("useVaultChangeScreens", () => {
  it("names no screen for General, and the one the window shows otherwise", () => {
    const { result, rerender } = render(options({ area: "general" }));
    expect(result.current.active).toBeNull();
    rerender(options({ area: "kdf" }));
    expect(result.current.active?.area).toBe("kdf");
    rerender(options({ area: "kdf", open: false }));
    expect(result.current.active).toBeNull();
  });

  it("starts Storage from the copy and submits only a different choice with a password", () => {
    const opts = options();
    const { result, rerender } = render(opts);
    expect(result.current.storage.fields).toEqual({ password: "", storage: ENCRYPTED });
    expect(result.current.storage.dirty).toBe(false);

    act(() => result.current.storage.edit({ password: "pw" }));
    expect(result.current.storage.dirty).toBe(true);
    expect(result.current.storage.canSubmit).toBe(false);

    act(() => result.current.storage.edit({ storage: PLAIN }));
    expect(result.current.storage.canSubmit).toBe(true);
    expect(opts.dismissConfirm).toHaveBeenCalled();

    rerender({ ...opts, vaultListStatus: "open" });
    expect(result.current.storage.canSubmit).toBe(false);
    rerender(opts);
    act(() => result.current.storage.submit());
    expect(opts.storageChange.change).toHaveBeenCalledWith("notes", "pw", PLAIN);
    expect(opts.notice).not.toHaveBeenCalled();
  });

  it("says another change runs when the list refuses to start one", () => {
    const opts = options();
    opts.storageChange.change = vi.fn(() => false);
    const { result } = render(opts);
    act(() => result.current.storage.edit({ password: "pw", storage: PLAIN }));
    act(() => result.current.storage.submit());
    expect(opts.notice).toHaveBeenCalledWith("vault.change_storage.busy");
  });

  it("keeps a refused password on its field until that field is edited", () => {
    const opts = options();
    const { result, rerender } = render(opts);
    act(() => result.current.storage.edit({ password: "pw", storage: PLAIN }));
    rerender({
      ...opts,
      storageChange: {
        ...opts.storageChange,
        outcome: storageOutcome({ error: WRONG_PASSWORD }),
      },
    });
    expect(result.current.storage.passwordFieldError).not.toBeNull();
    expect(result.current.storage.formError).toBeNull();
    expect(result.current.storage.fields?.storage).toEqual(PLAIN);

    act(() => result.current.storage.edit({ storage: ENCRYPTED }));
    expect(result.current.storage.passwordFieldError).not.toBeNull();
    act(() => result.current.storage.edit({ password: "pw2" }));
    expect(result.current.storage.passwordFieldError).toBeNull();
  });

  it("shows any other failure on the form, and clears it with any edit", () => {
    const opts = options();
    const { result, rerender } = render(opts);
    act(() => result.current.storage.edit({ password: "pw", storage: PLAIN }));
    rerender({
      ...opts,
      storageChange: { ...opts.storageChange, outcome: storageOutcome({ error: new Error("x") }) },
    });
    expect(result.current.storage.formError).toBe("error.settings_save_failed");
    act(() => result.current.storage.edit({ storage: ENCRYPTED }));
    expect(result.current.storage.formError).toBeNull();
  });

  it("empties the form once a change ended with no failure", () => {
    const opts = options();
    const { result, rerender } = render(opts);
    act(() => result.current.storage.edit({ password: "pw", storage: PLAIN }));
    rerender({
      ...opts,
      storage: PLAIN,
      storageChange: { ...opts.storageChange, outcome: storageOutcome({}) },
    });
    expect(result.current.storage.fields).toEqual({ password: "", storage: PLAIN });
  });

  it("shows no failure of another vault's change", () => {
    const opts = options({ vaultId: "other" });
    const { result, rerender } = render(opts);
    rerender({
      ...opts,
      storageChange: { ...opts.storageChange, outcome: storageOutcome({ error: new Error("x") }) },
    });
    expect(result.current.storage.formError).toBeNull();
  });

  it("keeps the form of a running change when the window closes, and empties it otherwise", () => {
    const opts = options();
    const { result, rerender } = render(opts);
    act(() => result.current.storage.edit({ password: "pw", storage: PLAIN }));
    const job = {
      vaultId: "notes",
      storage: PLAIN,
      id: "job-1",
      startedAt: 1,
      progress: null,
      stoppingSince: null,
    };
    const running = { ...opts, storageChange: { ...opts.storageChange, job } };
    rerender(running);
    expect(result.current.storage.job).toEqual(job);
    expect(result.current.storage.labelKey).toBe("vault.change_storage.submitting");
    rerender({ ...running, open: false });
    rerender(running);
    expect(result.current.storage.fields?.password).toBe("pw");

    rerender({ ...opts, open: false });
    rerender(opts);
    expect(result.current.storage.fields?.password).toBe("");
  });

  it("starts a password change only once the confirmation matches", () => {
    const opts = options({ area: "password" });
    const { result } = render(opts);
    act(() =>
      result.current.password.edit({
        currentPassword: "old-pass-word",
        newPassword: "new-pass-word-1",
        confirmPassword: "new-pass-word-2",
      }),
    );
    expect(result.current.password.canSubmit).toBe(false);
    act(() => result.current.password.submit());
    expect(opts.passwordChange.change).not.toHaveBeenCalled();

    act(() => result.current.password.edit({ confirmPassword: "new-pass-word-1" }));
    act(() => result.current.password.setBackUpFirst(false));
    act(() => result.current.password.submit());
    expect(opts.passwordChange.change).toHaveBeenCalledWith("notes", {
      currentPassword: "old-pass-word",
      newPassword: "new-pass-word-1",
      backUpFirst: false,
    });
  });

  it("finishes an unfinished change on its recovery row with its password", () => {
    const opts = options({
      area: "password",
      passwordChangeUnfinished: true,
      vaultListStatus: "recovery",
    });
    const { result } = render(opts);
    expect(result.current.password.mode).toBe("finish");
    expect(result.current.password.labelKey).toBe("vault.change_password.finish");
    expect(result.current.password.confirmKey).toBe(
      "modal.vault_settings.area.password_finish_confirm",
    );
    act(() => result.current.password.editFinishPassword("new-pass-word"));
    expect(result.current.password.dirty).toBe(true);
    expect(result.current.password.canSubmit).toBe(true);
    act(() => result.current.password.submit());
    expect(opts.passwordChange.finish).toHaveBeenCalledWith("notes", "new-pass-word");
    expect(opts.dismissConfirm).toHaveBeenCalled();
  });

  it("starts Unlock effort from the header's effort and waits for another one", () => {
    const opts = options({ area: "kdf" });
    const { result } = render(opts);
    expect(result.current.kdf.fields).toEqual({
      password: "",
      ...kdfChoiceFromCost({ memoryMib: 256, passes: 8 }),
    });
    act(() => result.current.kdf.edit({ password: "pw" }));
    expect(result.current.kdf.canSubmit).toBe(false);
    act(() =>
      result.current.kdf.edit({ memory: { radio: 1024, text: "512", last: 512, unit: "auto" } }),
    );
    expect(result.current.kdf.canSubmit).toBe(true);
    act(() => result.current.kdf.submit());
    expect(opts.kdfChange.change).toHaveBeenCalledWith("notes", "pw", {
      memoryMib: 1024,
      passes: 8,
    });
  });

  it("sends what another amount reads once its input is left, held to the limits", () => {
    const opts = options({ area: "kdf" });
    const { result } = render(opts);
    act(() =>
      result.current.kdf.edit({
        password: "pw",
        memory: { radio: null, text: "16", last: 512, unit: "auto" },
        passes: { radio: null, text: "007", last: 12 },
      }),
    );
    act(() => result.current.kdf.submit());
    expect(opts.kdfChange.change).toHaveBeenCalledWith("notes", "pw", {
      memoryMib: 8192,
      passes: 7,
    });
    // The inputs show what was sent.
    expect(result.current.kdf.fields?.memory).toEqual({
      radio: null,
      text: "8192",
      last: 8192,
      unit: "auto",
    });
    expect(result.current.kdf.fields?.passes).toEqual({ radio: null, text: "7", last: 7 });
  });

  it("shows the new effort, emptied, once an Unlock effort change is made", () => {
    const opts = options({ area: "kdf" });
    const MORE = { memoryMib: 1024, passes: 8 };
    const { result, rerender } = render(opts);
    act(() => result.current.kdf.edit({ password: "pw", ...kdfChoiceFromCost(MORE) }));
    // The list row takes the new effort before the outcome reaches the window.
    rerender({ ...opts, kdf: MORE });
    rerender({
      ...opts,
      kdf: MORE,
      kdfChange: {
        ...opts.kdfChange,
        outcome: { vaultId: "notes", kdf: MORE, seq: 1, error: null },
      },
    });
    expect(result.current.kdf.fields).toEqual({ password: "", ...kdfChoiceFromCost(MORE) });
  });

  it("names the sizes of a refusal for lack of RAM, and offers less memory", () => {
    const opts = options({ area: "kdf", t: (key, params) => `${key}${JSON.stringify(params)}` });
    const { result, rerender } = render(opts);
    rerender({
      ...opts,
      kdfChange: {
        ...opts.kdfChange,
        outcome: {
          vaultId: "notes",
          kdf: { memoryMib: 4096, passes: 8 },
          seq: 1,
          error: new RpcError(VAULT_ERROR_CODES.INSUFFICIENT_RAM, "short", {
            needed: 4160 * 1024 * 1024,
            available: null,
          }),
        },
      },
    });
    expect(result.current.kdf.formError).toBe(
      'error.insufficient_ram_unread_lower{"needed":"4.06 GiB"}',
    );
  });

  it.each([
    ["change", "vault.change_password.file_unread"],
    ["finish", "vault.change_password.finish_file_unread"],
  ] as const)("names the file that stopped a %s, away from the password field", (kind, key) => {
    const opts = options({ t: (key, params) => `${key}${JSON.stringify(params)}` });
    const { result, rerender } = render(opts);
    rerender({
      ...opts,
      passwordChange: {
        ...opts.passwordChange,
        outcome: {
          vaultId: "notes",
          kind,
          seq: 1,
          error: new RpcError(VAULT_ERROR_CODES.PASSWORD_CHANGE_FILE_UNREAD, "unread", {
            path: "docs/a.txt",
          }),
        },
      },
    });
    expect(result.current.password.formError).toBe(`${key}{"name":"docs/a.txt"}`);
    expect(result.current.password.passwordFieldError).toBeNull();
  });
});
