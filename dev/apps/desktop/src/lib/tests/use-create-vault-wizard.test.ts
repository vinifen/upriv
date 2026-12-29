/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyCreateVaultDraft,
  createVaultImportNeedsArchivePassword,
  createVaultImportSelectionPatch,
  createVaultSourcePatch,
  formatBytes,
  formatMemoryBytes,
  ORDINARY_FILES,
  ROW_ROLE_GUARD_MS,
  RpcError,
  VAULT_ERROR_CODES,
  type CreateVaultDraft,
  type CreateVaultStepId,
  type ImportClassification,
  type ImportPackageFile,
} from "@upriv/shared";
import { useCreateVaultWizard, type UseCreateVaultWizardOptions } from "@upriv/shared/react";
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

/** An open wizard's options: no vault listed, and nothing chosen holds a vault. */
function options(overrides: Partial<UseCreateVaultWizardOptions> = {}) {
  return {
    open: true,
    existingVaultIds: [],
    existingOrders: [],
    onCreate: vi.fn(),
    onClose: vi.fn(),
    testImportPassword: vi.fn(async () => null),
    readImportPackageSettings: vi.fn(async () => ORDINARY_FILES),
    errorKey: (): I18nKey => "error.unexpected",
    stopJob: vi.fn(async () => undefined),
    ...overrides,
  } satisfies UseCreateVaultWizardOptions;
}

function wizard(initialDraft: CreateVaultDraft, initialStep: CreateVaultStepId = "settings") {
  const given = options({ initialDraft, initialStep });
  const rendered = renderHook(() => useCreateVaultWizard(given));
  return { ...rendered, onCreate: given.onCreate, onClose: given.onClose };
}

describe("useCreateVaultWizard / password weakness", () => {
  it("checks the new password against the vault's own name", () => {
    const { result } = wizard(scratchDraft("Lighthouse Ledger 7"));
    expect(result.current.passwordWeakness).toBe("public");
  });

  it("goes away once the password is fixed", () => {
    const { result } = wizard(scratchDraft("abc "));
    expect(result.current.passwordWeakness).toBe("too_short");
    const password = "the quiet river behind us";
    act(() => result.current.patchDraft({ password, passwordConfirm: password }));
    expect(result.current.passwordWeakness).toBeNull();
  });

  it("shows the notice in the footer on the first press and creates on the next", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const { result, onCreate, onClose } = wizard(scratchDraft("password1"));
    expect(result.current.passwordWeakness).toBe("common");
    expect(result.current.footerWeaknessOpen).toBe(false);

    act(() => result.current.handleCreate());
    expect(result.current.footerWeaknessOpen).toBe(true);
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

  it("ignores the second half of a double click on Next, where Create now stands", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const { result, onCreate } = wizard(scratchDraft("the quiet river behind us"), "password");
    act(() => result.current.handleNext());
    expect(result.current.currentStep).toBe("settings");
    now.mockReturnValue(10_000 + ROW_ROLE_GUARD_MS - 1);
    act(() => result.current.handleCreate());
    expect(onCreate).not.toHaveBeenCalled();
    now.mockReturnValue(10_000 + ROW_ROLE_GUARD_MS);
    act(() => result.current.handleCreate());
    expect(onCreate).toHaveBeenCalledTimes(1);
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
    expect(result.current.footerWeaknessOpen).toBe(false);
    act(() => result.current.handleCreate());
    expect(result.current.footerWeaknessOpen).toBe(true);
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

describe("useCreateVaultWizard / the field a step focuses", () => {
  /** The wizard on its first step, with a name field that records its focus. */
  function nameField(displayName: string, focusOpensKeyboard: boolean) {
    const given = options({
      initialDraft: scratchDraft("", { displayName }),
      initialStep: "source",
      focusOpensKeyboard,
    });
    const { result } = renderHook(() => useCreateVaultWizard(given));
    const focus = vi.fn();
    act(() => result.current.stepFocus.bindFieldRef("displayName")({ focus }));
    return { focus, goTo: (step: CreateVaultStepId) => act(() => result.current.goToStep(step)) };
  }

  /** Past the frame a step's focus waits for. */
  const nextFrames = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

  it("focuses a filled name where focus opens no keyboard", async () => {
    const { focus, goTo } = nameField("Lighthouse Ledger", false);
    goTo("name");
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
  });

  it("leaves a filled name alone on a phone", async () => {
    const { focus, goTo } = nameField("Lighthouse Ledger", true);
    goTo("name");
    await nextFrames();
    expect(focus).not.toHaveBeenCalled();
  });

  it("opens a phone's keyboard once for an empty name, not on the way back", async () => {
    const { focus, goTo } = nameField("", true);
    goTo("name");
    await waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
    goTo("source");
    goTo("name");
    await nextFrames();
    expect(focus).toHaveBeenCalledTimes(1);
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
    // Same as the .7z still says why it is not the one to go back to.
    expect(result.current.archivePasswordWeakness).toBe("common");
  });

  it("judges the .7z's password only once its test passed", () => {
    const { result } = wizard(
      sevenZipDraft({ archivePassword: "password1 ", archivePasswordValidated: false }),
    );
    expect(result.current.passwordWeakness).toBeNull();
    expect(result.current.archivePasswordWeakness).toBeNull();
    act(() => result.current.patchDraft({ archivePasswordValidated: true }));
    expect(result.current.passwordWeakness).toBe("common");
    act(() =>
      result.current.patchDraft({ archivePassword: "password1", archivePasswordValidated: false }),
    );
    expect(result.current.passwordWeakness).toBeNull();
  });

  it("waits for a new password once the person chose one", () => {
    const { result, onCreate } = wizard(sevenZipDraft({ vaultPasswordChoice: "own" }));
    act(() => result.current.handleCreate());
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("drops a test's answer when the .7z's password changed while it ran", async () => {
    let answer: (found: ImportClassification) => void = () => {};
    const testImportPassword = vi.fn(
      () =>
        new Promise<ImportClassification>((resolve) => {
          answer = resolve;
        }),
    );
    const given = options({
      initialDraft: sevenZipDraft({ archivePassword: "first", archivePasswordValidated: false }),
      initialStep: "password",
      testImportPassword,
    });
    const { result } = renderHook(() => useCreateVaultWizard(given));
    act(() => result.current.handleTestImportPassword());
    expect(testImportPassword).toHaveBeenLastCalledWith(
      "first",
      "/home/me/Ledger-sevenzip.7z",
      expect.any(String),
    );
    act(() => result.current.patchDraft({ archivePassword: "second" }));
    await act(async () => answer(ORDINARY_FILES));
    expect(result.current.testingPassword).toBe(false);
    expect(result.current.draft.archivePasswordValidated).toBe(false);
  });

  /** The Password step of a `.7z` whose password was not tested, and each test's answer. */
  function untested(archivePassword: string) {
    const answers: ((found: ImportClassification | null) => void)[] = [];
    // The try with no password only answers that the file has one.
    const testImportPassword = vi.fn((password: string) =>
      password
        ? new Promise<ImportClassification | null>((resolve) => answers.push(resolve))
        : Promise.resolve(null),
    );
    const given = options({
      initialDraft: sevenZipDraft({ archivePassword, archivePasswordValidated: false }),
      initialStep: "password",
      testImportPassword,
    });
    const { result } = renderHook(() => useCreateVaultWizard(given));
    const enter = () => act(() => result.current.stepFocus.onFieldSubmit("archivePassword"));
    return { result, answers, enter };
  }

  it("tests the .7z's password on Enter, and goes on with the next one", async () => {
    const { result, answers, enter } = untested(RIVER);
    enter();
    expect(result.current.testingPassword).toBe(true);
    // A second Enter leaves the test that runs alone.
    enter();
    expect(answers).toHaveLength(1);
    expect(result.current.currentStep).toBe("password");

    await act(async () => answers[0]!(ORDINARY_FILES));
    expect(result.current.draft.archivePasswordValidated).toBe(true);
    expect(result.current.currentStep).toBe("password");
    enter();
    expect(answers).toHaveLength(1);
    expect(result.current.currentStep).toBe("settings");
  });

  it("stays on a wrong .7z password, and tests it again on Enter", async () => {
    const { result, answers, enter } = untested(RIVER);
    enter();
    await act(async () => answers[0]!(null));
    expect(result.current.draft.archivePasswordTestFailed).toBe(true);
    expect(result.current.currentStep).toBe("password");
    enter();
    expect(answers).toHaveLength(2);
  });

  it("asks for the .7z's password on Enter while the field is empty", () => {
    const { result, answers, enter } = untested("");
    enter();
    expect(answers).toHaveLength(0);
    expect(result.current.currentStep).toBe("password");
    expect(result.current.inlineErrors).toContain("archive_password_empty");
  });
});

describe("useCreateVaultWizard / what was chosen", () => {
  const FOLDER = createVaultImportSelectionPatch({
    path: "/home/me/Work-upriv",
    fileName: "Work-upriv",
    shape: "directory",
  });
  const SEVEN_ZIP = createVaultImportSelectionPatch({
    path: "/home/me/Ledger.7z",
    fileName: "Ledger.7z",
    shape: "file",
  });
  const VAULT: ImportClassification = { ...ORDINARY_FILES, layout: "store", vaultName: "Work" };
  const never = () => new Promise<never>(() => {});

  function opened(overrides: Partial<UseCreateVaultWizardOptions>) {
    const given = options(overrides);
    const rendered = renderHook(({ open }) => useCreateVaultWizard({ ...given, open }), {
      initialProps: { open: true },
    });
    return { ...rendered, stopJob: given.stopJob };
  }

  it("looks into a chosen folder, and takes the vault it holds", async () => {
    const readImportPackageSettings = vi.fn(async () => VAULT);
    const { result, stopJob } = opened({ readImportPackageSettings });
    await act(async () => result.current.patchDraft(FOLDER));
    expect(readImportPackageSettings).toHaveBeenCalledExactlyOnceWith(
      { path: "/home/me/Work-upriv", fileName: "Work-upriv", kind: "file", shape: "directory" },
      expect.any(String),
    );
    expect(result.current.draft).toMatchObject({ importLayout: "store", displayName: "Work" });
    act(() => result.current.patchDraft(createVaultSourcePatch("scratch")));
    expect(stopJob).not.toHaveBeenCalled();
  });

  it("stops the look into a folder on another choice, and when the window closes", () => {
    const jobs: string[] = [];
    const readImportPackageSettings = vi.fn((_file: ImportPackageFile, job: string) => {
      jobs.push(job);
      return never();
    });
    const { result, rerender, stopJob } = opened({ readImportPackageSettings });
    act(() => result.current.patchDraft(FOLDER));
    act(() => result.current.patchDraft(FOLDER));
    expect(stopJob).toHaveBeenCalledExactlyOnceWith(jobs[0]);
    rerender({ open: false });
    expect(stopJob).toHaveBeenLastCalledWith(jobs[1]);
    expect(stopJob).toHaveBeenCalledTimes(2);
  });

  it("takes a folder core cannot look into as ordinary files", async () => {
    const readImportPackageSettings = vi.fn(async () => {
      throw new RpcError("io_error", "read");
    });
    const { result } = opened({ readImportPackageSettings });
    await act(async () => result.current.patchDraft(FOLDER));
    expect(result.current.draft).toMatchObject({ importLayout: "files", importProbeFailed: false });
  });

  it("tries a .7z with no password as soon as it is chosen, and asks for none when it opens", async () => {
    const testImportPassword = vi.fn(async () => ORDINARY_FILES);
    const { result } = opened({ testImportPassword });
    await act(async () => result.current.patchDraft(SEVEN_ZIP));
    expect(testImportPassword).toHaveBeenCalledExactlyOnceWith(
      "",
      "/home/me/Ledger.7z",
      expect.any(String),
    );
    expect(createVaultImportNeedsArchivePassword(result.current.draft)).toBe(false);
  });

  it("says nothing about that try when the .7z asks for a password", async () => {
    const { result } = opened({});
    act(() => result.current.patchDraft(SEVEN_ZIP));
    expect(result.current.testingPassword).toBe(false);
    await act(async () => undefined);
    expect(createVaultImportNeedsArchivePassword(result.current.draft)).toBe(true);
    expect(result.current.draft).toMatchObject({
      archivePasswordValidated: false,
      archivePasswordTestFailed: false,
      archivePasswordTestError: null,
    });
  });

  /** A `.7z` was chosen, and each test of its password waits for `answer`. */
  function choseSevenZip() {
    const tests: {
      password: string;
      job: string;
      answer: (found: ImportClassification | null) => void;
    }[] = [];
    const testImportPassword = (password: string, _path: string, job: string) =>
      new Promise<ImportClassification | null>((answer) => {
        tests.push({ password, job, answer });
      });
    const rendered = opened({ testImportPassword });
    act(() => rendered.result.current.patchDraft(SEVEN_ZIP));
    return { ...rendered, tests };
  }

  it("stops that try on another choice, with Extract off, and when the window closes", () => {
    const { result, rerender, stopJob, tests } = choseSevenZip();
    act(() => result.current.patchDraft(SEVEN_ZIP));
    expect(stopJob).toHaveBeenLastCalledWith(tests[0]!.job);
    act(() => result.current.patchDraft({ importExtract: false }));
    expect(stopJob).toHaveBeenLastCalledWith(tests[1]!.job);
    act(() => result.current.patchDraft({ importExtract: true }));
    rerender({ open: false });
    expect(stopJob).toHaveBeenLastCalledWith(tests[2]!.job);
    expect(stopJob).toHaveBeenCalledTimes(3);
    expect(tests).toHaveLength(3);
  });

  it("stops that try for the person's own test, and drops its answer", async () => {
    const password = "the quiet river behind us";
    const { result, stopJob, tests } = choseSevenZip();
    act(() => result.current.patchDraft({ archivePassword: password }));
    act(() => result.current.handleTestImportPassword());
    expect(tests.map((test) => test.password)).toEqual(["", password]);
    expect(stopJob).toHaveBeenCalledExactlyOnceWith(tests[0]!.job);

    await act(async () => tests[0]!.answer(ORDINARY_FILES));
    expect(result.current.testingPassword).toBe(true);
    expect(result.current.draft).toMatchObject({
      archivePassword: password,
      archivePasswordValidated: false,
    });
    await act(async () => tests[1]!.answer(ORDINARY_FILES));
    expect(result.current.testingPassword).toBe(false);
    expect(result.current.draft).toMatchObject({
      archivePassword: password,
      archivePasswordValidated: true,
    });
  });
});

describe("useCreateVaultWizard / a .7z test that cannot tell", () => {
  /** The wizard on the Password step of a `.7z` whose test throws `error`. */
  async function testThrowing(error: unknown, errorKey: (error: unknown) => I18nKey) {
    const onDataFolderFailure = vi.fn();
    const given = options({
      initialDraft: scratchDraft("", {
        source: "import",
        importFileName: "Ledger-sevenzip.7z",
        importFilePath: "/home/me/Ledger-sevenzip.7z",
        archivePassword: "the quiet river behind us",
      }),
      initialStep: "password",
      testImportPassword: vi.fn(async (password: string) => {
        // With no password, the file only answers that it has one.
        if (!password) return null;
        throw error;
      }),
      errorKey,
      onDataFolderFailure,
    });
    const rendered = renderHook(() => useCreateVaultWizard(given));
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
