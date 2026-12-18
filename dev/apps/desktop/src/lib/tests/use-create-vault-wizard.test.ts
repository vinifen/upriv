/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyCreateVaultDraft,
  formatBytes,
  formatMemoryBytes,
  NO_IMPORT_PACKAGE_PROBE,
  ROW_ROLE_GUARD_MS,
  RpcError,
  VAULT_ERROR_CODES,
  type CreateVaultDraft,
  type ImportPackageProbe,
} from "@upriv/shared";
import { useCreateVaultWizard } from "@upriv/shared/react";
import type { I18nKey } from "@/i18n";
import { BRIDGE_ERROR_CODES } from "@/lib/errors";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

afterEach(() => {
  vi.restoreAllMocks();
});

function scratchDraft(password: string, overrides: Partial<CreateVaultDraft> = {}) {
  return {
    ...createEmptyCreateVaultDraft([]),
    source: "scratch" as const,
    displayName: "Lighthouse Ledger",
    password,
    passwordConfirm: password,
    ...overrides,
  };
}

function wizard(initialDraft: CreateVaultDraft) {
  const onCreate = vi.fn();
  const onClose = vi.fn();
  const rendered = renderHook(() =>
    useCreateVaultWizard({
      open: true,
      existingVaultIds: [],
      existingOrders: [],
      initialDraft,
      initialStep: "advanced",
      onCreate,
      onClose,
      testImportPassword: vi.fn(),
      errorKey: () => "error.unexpected",
      stopJob: vi.fn(async () => undefined),
    }),
  );
  return { ...rendered, onCreate, onClose };
}

describe("useCreateVaultWizard / password weakness", () => {
  it("checks the new password against the vault's own name", () => {
    const { result } = wizard(scratchDraft("Lighthouse Ledger 7"));
    expect(result.current.passwordWeakness).toBe("public");
  });

  it("goes away once the password is fixed", () => {
    const { result } = wizard(scratchDraft("abc"));
    expect(result.current.passwordWeakness).toBe("too_short");
    const password = "the quiet river behind us";
    act(() => result.current.patchDraft({ password, passwordConfirm: password }));
    expect(result.current.passwordWeakness).toBeNull();
  });

  it("shows the notice in the footer on the first press and creates on the next", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const { result, onCreate, onClose } = wizard(scratchDraft("password1"));
    expect(result.current.passwordWeakness).toBe("common");
    expect(result.current.footerPasswordWeakness).toBeNull();

    act(() => result.current.handleCreate());
    expect(result.current.footerPasswordWeakness).toBe("common");
    expect(onCreate).not.toHaveBeenCalled();

    now.mockReturnValue(10_000 + ROW_ROLE_GUARD_MS);
    act(() => result.current.handleCreate());
    expect(onCreate).toHaveBeenCalledWith(expect.anything(), { vault: "password1" });
    expect(onClose).toHaveBeenCalled();
  });

  it("ignores the second half of a double click on Create", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const { result, onCreate } = wizard(scratchDraft("password1"));
    act(() => result.current.handleCreate());
    now.mockReturnValue(10_000 + ROW_ROLE_GUARD_MS - 1);
    act(() => result.current.handleCreate());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("creates at once when nothing is wrong with the password", () => {
    const { result, onCreate } = wizard(scratchDraft("the quiet river behind us"));
    act(() => result.current.handleCreate());
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("takes the footer notice down on an edit, and shows it again on the next press", () => {
    const { result, onCreate } = wizard(scratchDraft("password1"));
    act(() => result.current.handleCreate());
    act(() => result.current.patchDraft({ password: "password2", passwordConfirm: "password2" }));
    expect(result.current.footerPasswordWeakness).toBeNull();
    act(() => result.current.handleCreate());
    expect(result.current.footerPasswordWeakness).toBe("common");
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("does not judge a password the import keeps", () => {
    const backup = scratchDraft("", {
      source: "import",
      importKind: "backup",
      importFileName: "2026-01-01-ledger.zip",
      importFilePath: "/backups/2026-01-01-ledger.zip",
    });
    const { result } = wizard(backup);
    expect(result.current.passwordWeakness).toBeNull();
  });
});

describe("useCreateVaultWizard / the vault password of a .7z", () => {
  const RIVER = "the quiet river behind us";

  function sevenZipDraft(overrides: Partial<CreateVaultDraft> = {}) {
    return scratchDraft("", {
      source: "import",
      importFileName: "Ledger-sevenzip.7z",
      importFilePath: "/home/me/Ledger-sevenzip.7z",
      archivePassword: RIVER,
      archivePasswordValidated: true,
      ...overrides,
    });
  }

  it("seals the vault with the .7z's password by default", () => {
    const { result, onCreate } = wizard(sevenZipDraft());
    act(() => result.current.handleCreate());
    expect(onCreate).toHaveBeenCalledWith(expect.anything(), { vault: RIVER, archive: RIVER });
  });

  it("seals it with a new password when the person types one", () => {
    const own = "a lantern on the far shore";
    const { result, onCreate } = wizard(
      sevenZipDraft({ vaultPasswordChoice: "own", password: own, passwordConfirm: own }),
    );
    act(() => result.current.handleCreate());
    expect(onCreate).toHaveBeenCalledWith(expect.anything(), { vault: own, archive: RIVER });
  });

  it("judges the password the vault takes", () => {
    const { result } = wizard(sevenZipDraft({ archivePassword: "password1" }));
    expect(result.current.passwordWeakness).toBe("common");
    act(() =>
      result.current.patchDraft({
        vaultPasswordChoice: "own",
        password: RIVER,
        passwordConfirm: RIVER,
      }),
    );
    expect(result.current.passwordWeakness).toBeNull();
  });

  it("waits for a new password once the person chose one", () => {
    const { result, onCreate } = wizard(sevenZipDraft({ vaultPasswordChoice: "own" }));
    act(() => result.current.handleCreate());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("drops a test's answer when the .7z's password changed while it ran", async () => {
    let answer: (probe: ImportPackageProbe) => void = () => {};
    const testImportPassword = vi.fn(
      () =>
        new Promise<ImportPackageProbe>((resolve) => {
          answer = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useCreateVaultWizard({
        open: true,
        existingVaultIds: [],
        existingOrders: [],
        initialDraft: sevenZipDraft({ archivePassword: "first", archivePasswordValidated: false }),
        initialStep: "password",
        onCreate: vi.fn(),
        onClose: vi.fn(),
        testImportPassword,
        errorKey: () => "error.unexpected",
        stopJob: vi.fn(async () => undefined),
      }),
    );
    act(() => result.current.handleTestImportPassword());
    expect(testImportPassword).toHaveBeenCalledWith("first", expect.anything(), expect.anything());
    act(() => result.current.patchDraft({ archivePassword: "second" }));
    await act(async () => answer({ ok: true, ...NO_IMPORT_PACKAGE_PROBE }));
    expect(result.current.testingPassword).toBe(false);
    expect(result.current.draft.archivePasswordValidated).toBe(false);
  });
});

describe("useCreateVaultWizard / a .7z test that cannot tell", () => {
  /** The wizard on the Password step of a `.7z` whose test throws `error`. */
  async function testThrowing(error: unknown, errorKey: (error: unknown) => I18nKey) {
    const onDataFolderFailure = vi.fn();
    const rendered = renderHook(() =>
      useCreateVaultWizard({
        open: true,
        existingVaultIds: [],
        existingOrders: [],
        initialDraft: scratchDraft("", {
          source: "import",
          importFileName: "Ledger-sevenzip.7z",
          importFilePath: "/home/me/Ledger-sevenzip.7z",
          archivePassword: "the quiet river behind us",
        }),
        initialStep: "password",
        onCreate: vi.fn(),
        onClose: vi.fn(),
        testImportPassword: vi.fn(async () => {
          throw error;
        }),
        errorKey,
        stopJob: vi.fn(async () => undefined),
        onDataFolderFailure,
      }),
    );
    act(() => rendered.result.current.handleTestImportPassword());
    await waitFor(() => expect(rendered.result.current.testingPassword).toBe(false));
    return { ...rendered, onDataFolderFailure };
  }

  const appMap = (error: unknown): I18nKey =>
    desktopErrorI18nKey(error, "vault.create.error.archive_password_test_error");

  it("says under the password how much memory the import needs", async () => {
    const ram = new RpcError(VAULT_ERROR_CODES.INSUFFICIENT_RAM_IMPORT, "ram", {
      needed: 64_000_000,
      available: 1_000_000,
    });
    const { result } = await testThrowing(ram, appMap);
    expect(result.current.draft.archivePasswordTestFailed).toBe(false);
    expect(result.current.draft.archivePasswordValidated).toBe(false);
    expect(result.current.draft.archivePasswordTestError).toEqual({
      key: "error.insufficient_ram_import_free",
      params: { needed: formatMemoryBytes(64_000_000), available: formatMemoryBytes(1_000_000) },
    });
    act(() => result.current.handleNext());
    expect(result.current.currentStep).toBe("password");
    expect(result.current.inlineErrors).toContain("archive_password_test_error");
  });

  it("says the drive has no room for the files", async () => {
    const short = new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short", {
      needed: 9_000_000,
      available: 4_000,
    });
    const { result } = await testThrowing(short, appMap);
    expect(result.current.draft.archivePasswordTestError).toEqual({
      key: "toast.import_space_short",
      params: { needed: formatBytes(9_000_000), available: formatBytes(4_000) },
    });
  });

  it("says a damaged .7z cannot be imported, and a read that fails cannot read it", async () => {
    const damaged = await testThrowing(
      new RpcError(VAULT_ERROR_CODES.IMPORT_ARCHIVE_INVALID, "checksum"),
      appMap,
    );
    expect(damaged.result.current.draft.archivePasswordTestError).toEqual({
      key: "vault.create.error.import_7z_rejected",
    });
    const unread = await testThrowing(new RpcError("io_error", "read"), appMap);
    expect(unread.result.current.draft.archivePasswordTestError).toEqual({
      key: "error.import_archive_not_found",
    });
  });

  it("reads any other failure through the app's error map", async () => {
    const { result } = await testThrowing(
      new RpcError(BRIDGE_ERROR_CODES.DAEMON_UNAVAILABLE, "gone"),
      appMap,
    );
    expect(result.current.draft.archivePasswordTestError).toEqual({
      key: "error.service_unavailable",
    });
    const unknown = await testThrowing(new Error("unknown"), appMap);
    expect(unknown.result.current.draft.archivePasswordTestError).toEqual({
      key: "vault.create.error.archive_password_test_error",
    });
  });

  it("hands a lost data folder to the Gate and marks nothing", async () => {
    const lost = new RpcError("data_folder_not_found", "gone");
    const { result, onDataFolderFailure } = await testThrowing(lost, appMap);
    expect(onDataFolderFailure).toHaveBeenCalledWith(lost);
    expect(result.current.draft.archivePasswordTestError).toBeNull();
    expect(result.current.draft.archivePasswordTestFailed).toBe(false);
  });

  it("marks nothing when the person stopped the test", async () => {
    const { result, onDataFolderFailure } = await testThrowing(
      new RpcError("job_stopped", "stopped"),
      appMap,
    );
    expect(onDataFolderFailure).not.toHaveBeenCalled();
    expect(result.current.draft.archivePasswordTestError).toBeNull();
    expect(result.current.draft.archivePasswordTestFailed).toBe(false);
  });
});
