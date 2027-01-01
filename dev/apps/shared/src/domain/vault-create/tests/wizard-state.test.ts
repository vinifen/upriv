import { describe, expect, it } from "vitest";
import {
  createEmptyCreateVaultDraft,
  createVaultImportNeedsArchivePassword,
  createVaultWizardInitialState,
  createVaultWizardReducer,
  importKeepSettingsApplies,
  ORDINARY_FILES,
  resolveCreateVaultCloseIntent,
  selectCreateVaultWizardView,
  validateCreateVaultStep,
  type CreateVaultDraft,
  type CreateVaultWizardAction,
  type CreateVaultWizardContext,
  type CreateVaultWizardState,
  type CarriedVaultSettings,
  type ImportClassification,
} from "..";
import type { ErrorMessage } from "../../vault/errors/insufficientRam";
import type { TakenVaultName } from "../../vault/vaultName";
import { createVaultDraftFixture, vaultSettingsFixture } from "./fixtures";

const EMPTY_CONTEXT: CreateVaultWizardContext = { takenNames: [], knownGroupIds: [] };

/** Core looked into the chosen file or folder, and this is what it found. */
const classified = (
  found: Partial<ImportClassification> = {},
  takenNames: readonly TakenVaultName[] = [],
): CreateVaultWizardAction => ({
  type: "importClassified",
  found: { ...ORDINARY_FILES, ...found },
  takenNames,
});

/** `password` opens the `.7z`, and this is what it holds. */
const passed = (
  found: Partial<ImportClassification> = {},
  password = "file-pass",
): CreateVaultWizardAction => ({
  type: "importPasswordTestPassed",
  password,
  found: { ...ORDINARY_FILES, ...found },
  takenNames: [],
});

function reduce(
  state: CreateVaultWizardState,
  ...actions: CreateVaultWizardAction[]
): CreateVaultWizardState {
  return actions.reduce(createVaultWizardReducer, state);
}

function openedAt(step: CreateVaultWizardState["currentStep"], draft = createVaultDraftFixture()) {
  return reduce(createVaultWizardInitialState([]), { type: "opened", draft, step });
}

describe("createVaultWizardInitialState", () => {
  it("starts on source with nothing attempted", () => {
    const state = createVaultWizardInitialState([]);
    expect(state.currentStep).toBe("source");
    expect(state.attemptedSteps.size).toBe(0);
    expect(state.submitAttempted).toBe(false);
    expect(state.draft).toEqual(state.baseline);
  });

  it("orders the draft after existing vaults", () => {
    expect(createVaultWizardInitialState([1, 4]).draft.order).toBe(5);
  });
});

describe("createVaultWizardReducer / navigation", () => {
  it("advances only when the current step is valid", () => {
    const invalid = openedAt("name", createVaultDraftFixture([], { displayName: "" }));
    const blocked = reduce(invalid, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(blocked.currentStep).toBe("name");
    expect(blocked.attemptedSteps.has("name")).toBe(true);

    const valid = openedAt("name");
    expect(reduce(valid, { type: "nextRequested", context: EMPTY_CONTEXT }).currentStep).toBe(
      "password",
    );
  });

  it("marks the step attempted even when it blocks", () => {
    const state = openedAt("name", createVaultDraftFixture([], { displayName: "" }));
    const next = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect([...next.attemptedSteps]).toEqual(["name"]);
  });

  it("stays put at the wizard edges", () => {
    expect(reduce(openedAt("source"), { type: "backRequested" }).currentStep).toBe("source");
    const last = openedAt("settings");
    expect(reduce(last, { type: "nextRequested", context: EMPTY_CONTEXT }).currentStep).toBe(
      "settings",
    );
  });

  it("goes back without validating", () => {
    const state = openedAt("password", createVaultDraftFixture([], { password: "" }));
    expect(reduce(state, { type: "backRequested" }).currentStep).toBe("name");
  });
});

describe("createVaultWizardReducer / draft edits", () => {
  it("merges patches and dismisses the discard confirm", () => {
    const state = reduce(openedAt("name"), { type: "discardConfirmRequested" });
    const patched = reduce(state, { type: "draftPatched", patch: { displayName: "Renamed" } });
    expect(patched.draft.displayName).toBe("Renamed");
    expect(patched.draft.password).toBe(state.draft.password);
    expect(patched.discardConfirmOpen).toBe(false);
  });

  it("restores the baseline on discard", () => {
    const state = openedAt("name");
    const edited = reduce(state, { type: "draftPatched", patch: { displayName: "Changed" } });
    expect(reduce(edited, { type: "draftDiscarded" }).draft).toEqual(state.baseline);
  });
});

describe("createVaultWizardReducer / import password test", () => {
  it("records a passing check, with the password that opened the file", () => {
    const state = reduce(openedAt("password"), { type: "importPasswordTestStarted" });
    expect(state.testingPassword).toBe(true);

    const done = reduce(state, passed());
    expect(done.testingPassword).toBe(false);
    expect(done.draft.archivePassword).toBe("file-pass");
    expect(done.draft.archivePasswordValidated).toBe(true);
    expect(done.draft.archivePasswordTestFailed).toBe(false);
  });

  it("records a failing check", () => {
    const done = reduce(
      openedAt("password"),
      { type: "importPasswordTestStarted" },
      { type: "importPasswordTestFailed", error: null },
    );
    expect(done.testingPassword).toBe(false);
    expect(done.draft.archivePasswordValidated).toBe(false);
    expect(done.draft.archivePasswordTestFailed).toBe(true);
    expect(done.draft.archivePasswordTestError).toBeNull();
  });

  it("keeps why a test could not tell, apart from a wrong password", () => {
    const error = { key: "error.import_archive_not_found" } as const;
    const done = reduce(
      openedAt("password"),
      { type: "importPasswordTestStarted" },
      { type: "importPasswordTestFailed", error },
    );
    expect(done.draft.archivePasswordValidated).toBe(false);
    expect(done.draft.archivePasswordTestFailed).toBe(false);
    expect(done.draft.archivePasswordTestError).toEqual(error);

    expect(reduce(done, passed()).draft.archivePasswordTestError).toBeNull();
  });

  it("needs no password for a .7z that opens with none, and says it is no edit", () => {
    const chosen = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
      archivePassword: "",
    });
    const state = reduce(openedAt("source", chosen), passed({ note: "vault_in_7z" }, ""));
    expect(createVaultImportNeedsArchivePassword(state.draft)).toBe(false);
    expect(state.draft.importNote).toBe("vault_in_7z");
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("leaves the step as it was when the test is stopped", () => {
    const before = openedAt("password");
    const done = reduce(
      before,
      { type: "importPasswordTestStarted" },
      { type: "importPasswordTestStopped" },
    );
    expect(done.testingPassword).toBe(false);
    expect(done.draft).toEqual(before.draft);
  });

  it("keeps the discard confirmation open when a probe answers", () => {
    const done = reduce(
      openedAt("password"),
      { type: "importPasswordTestStarted" },
      { type: "discardConfirmRequested" },
      passed(),
    );
    expect(done.discardConfirmOpen).toBe(true);
  });
});

describe("createVaultWizardReducer / submit and close", () => {
  it("marks every step attempted on submit", () => {
    const state = reduce(openedAt("settings"), { type: "submitRequested", context: EMPTY_CONTEXT });
    expect(state.submitAttempted).toBe(true);
    expect(state.attemptedSteps.size).toBe(4);
  });

  it("goes to the first step that still stops the vault, and stays when none does", () => {
    const submit = { type: "submitRequested", context: EMPTY_CONTEXT } as const;
    expect(reduce(openedAt("source"), submit).currentStep).toBe("source");
    const noGroup = createVaultDraftFixture([], { groupMode: "existing", groupId: "gone" });
    expect(reduce(openedAt("source", noGroup), submit).currentStep).toBe("settings");
  });

  it("counts each press that found something to fix, and none that did not", () => {
    const submit = { type: "submitRequested", context: EMPTY_CONTEXT } as const;
    const noGroup = createVaultDraftFixture([], { groupMode: "existing", groupId: "gone" });
    const refused = reduce(openedAt("settings", noGroup), submit, submit);
    expect(refused.refusedCreates).toBe(2);
    const fixed = reduce(
      refused,
      { type: "draftPatched", patch: { groupMode: "none", groupId: "" } },
      submit,
    );
    expect(fixed.refusedCreates).toBe(2);
    expect(reduce(refused, { type: "opened", draft: noGroup, step: "source" }).refusedCreates).toBe(
      0,
    );
  });

  it("clears submit state on close so reopening is quiet", () => {
    const state = reduce(
      openedAt("settings"),
      { type: "submitRequested", context: EMPTY_CONTEXT },
      { type: "closed" },
    );
    expect(state.submitAttempted).toBe(false);
  });

  it("drops the typed passwords on close but keeps the other fields", () => {
    const state = reduce(
      openedAt("password"),
      {
        type: "draftPatched",
        patch: {
          archivePassword: "file-pass",
          password: "hunter2",
          passwordConfirm: "hunter2",
          displayName: "Kept",
        },
      },
      { type: "importPasswordTestStarted" },
      passed(),
      { type: "closed" },
    );
    expect(state.open).toBe(false);
    expect(state.draft.archivePassword).toBe("");
    expect(state.draft.password).toBe("");
    expect(state.draft.passwordConfirm).toBe("");
    expect(state.draft.archivePasswordValidated).toBe(false);
    expect(state.testingPassword).toBe(false);
    expect(state.draft.displayName).toBe("Kept");
  });

  it("resets everything when reopened", () => {
    const dirty = reduce(
      openedAt("name"),
      { type: "draftPatched", patch: { displayName: "Changed" } },
      { type: "submitRequested", context: EMPTY_CONTEXT },
      { type: "discardConfirmRequested" },
    );
    const draft = createEmptyCreateVaultDraft([]);
    const reopened = reduce(dirty, { type: "opened", draft, step: "source" });
    expect(reopened).toEqual({
      open: true,
      baseline: draft,
      draft,
      // Another choice: the last window's look never answers this one.
      choice: dirty.choice + 1,
      chosen: draft,
      carried: null,
      currentStep: "source",
      attemptedSteps: new Set(),
      submitAttempted: false,
      refusedCreates: 0,
      testingPassword: false,
      discardConfirmOpen: false,
      weaknessNoticeOpen: false,
    });
  });
});

describe("createVaultWizardReducer / weakness notice in the footer", () => {
  const shown = () => reduce(openedAt("settings"), { type: "weaknessNoticeRequested" });

  it("shows one footer message at a time", () => {
    expect(shown().weaknessNoticeOpen).toBe(true);
    const discard = reduce(shown(), { type: "discardConfirmRequested" });
    expect(discard).toMatchObject({ discardConfirmOpen: true, weaknessNoticeOpen: false });
  });

  it.each<[string, CreateVaultWizardAction]>([
    ["an edit", { type: "draftPatched", patch: { password: "Other-pass" } }],
    ["choosing a step", { type: "stepSelected", step: "password" }],
    ["going back", { type: "backRequested" }],
    ["a press elsewhere in the window", { type: "footerMessageDismissed" }],
    ["closing", { type: "closed" }],
  ])("goes away on %s", (_name, action) => {
    expect(reduce(shown(), action).weaknessNoticeOpen).toBe(false);
  });

  it("takes a close request itself instead of closing the wizard", () => {
    expect(resolveCreateVaultCloseIntent(shown())).toBe("dismiss-confirm");
  });
});

describe("createVaultWizardReducer / settings a file carries", () => {
  const carried = (): CarriedVaultSettings => {
    const settings = vaultSettingsFixture();
    return {
      settings: {
        ...settings,
        vault: { ...settings.vault, display_name: "Carried", order: 7 },
        backup: { ...settings.backup, keep_last: 9 },
      },
      kdf: { memoryMib: 1024, passes: 4 },
    };
  };
  const picked = (overrides: Partial<CreateVaultDraft> = {}) =>
    createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
      displayName: "Notes",
      ...overrides,
    });
  const pickedZip = (overrides: Partial<CreateVaultDraft> = {}) =>
    picked({ importFileName: "Notes.zip", importFilePath: "/tmp/Notes.zip", ...overrides });
  const withSettings = (draft = picked()) =>
    reduce(openedAt("password", draft), passed({ carried: carried() }));

  it("fills the draft and says the file carries settings, leaving the name", () => {
    const { draft } = withSettings();
    expect(draft.displayName).toBe("Notes");
    expect(draft.order).toBe(7);
    expect(draft.backup.keep_last).toBe(9);
    expect(draft.kdf.memory.radio).toBe(1024);
    expect(draft.kdf.passes.radio).toBe(4);
    expect(draft.archiveKdf).toEqual({ memoryMib: 1024, passes: 4 });
    expect(draft.importCarriesSettings).toBe(true);
  });

  it("names the vault after the vault the file holds, not the file", () => {
    const file = pickedZip({ importFileName: "Notes-upriv_2.zip", displayName: "" });
    const state = reduce(openedAt("source", file), classified({ vaultName: "Notes" }));
    expect(state.draft.displayName).toBe("Notes");
    // Filling the name is not an edit to discard.
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("gives a re-import a free name beside the vault it came from", () => {
    const state = reduce(
      openedAt("source", pickedZip()),
      classified({ vaultName: "Carried" }, [{ id: "carried", reason: "vault", vault: "Carried" }]),
    );
    expect(state.draft.displayName).toBe("Carried 2");
  });

  it("keeps a name typed before the file named its vault", () => {
    const state = reduce(
      openedAt("name", pickedZip({ displayName: "" })),
      { type: "draftPatched", patch: { displayName: "Mine" } },
      classified({ vaultName: "Notes" }),
    );
    expect(state.draft.displayName).toBe("Mine");
    expect(resolveCreateVaultCloseIntent(state)).toBe("ask-confirm");
  });

  it("takes the settings out when the switch goes off and back in when it goes on", () => {
    const filled = reduce(
      openedAt("password", picked()),
      passed({ carried: carried(), vaultName: "Carried" }),
    );
    const off = reduce(filled, { type: "draftPatched", patch: { importKeepSettings: false } });
    // The name is the file's vault folder, not one of the settings.
    expect(off.draft.displayName).toBe("Carried");
    expect(off.draft.order).toBe(1);
    expect(off.draft.archiveKdf).toBeNull();
    expect(off.draft.kdf.memory.radio).toBe(256);
    expect(off.draft.kdf.passes.radio).toBe(8);
    expect(off.draft.importCarriesSettings).toBe(true);

    const on = reduce(off, { type: "draftPatched", patch: { importKeepSettings: true } });
    expect(on.draft.displayName).toBe("Carried");
    expect(on.draft.backup.keep_last).toBe(9);
  });

  it("takes them out when Extract goes off", () => {
    const off = reduce(withSettings(), {
      type: "draftPatched",
      patch: { importExtract: false },
    });
    expect(off.draft.order).toBe(1);
  });

  it("keeps an edit made after they went in", () => {
    const off = reduce(
      withSettings(),
      { type: "draftPatched", patch: { order: 99 } },
      { type: "draftPatched", patch: { importKeepSettings: false } },
    );
    expect(off.draft.order).toBe(99);
  });

  it("does not read them twice when the same file is tested again", () => {
    const edited = reduce(withSettings(), {
      type: "draftPatched",
      patch: { order: 99 },
    });
    const tested = reduce(edited, passed({ carried: carried() }));
    expect(tested.draft).toEqual(edited.draft);
  });

  it("drops a file's settings and switches when another file is chosen", () => {
    const next = reduce(
      withSettings(),
      { type: "draftPatched", patch: { importKeepWorkspace: false } },
      {
        type: "draftPatched",
        patch: {
          importFilePath: "/tmp/Other.7z",
          importFileName: "Other.7z",
          displayName: "Other",
        },
      },
    );
    expect(next.carried).toBeNull();
    expect(next.draft.displayName).toBe("Other");
    expect(next.draft.order).toBe(1);
    expect(next.draft.backup.keep_last).toBe(picked().backup.keep_last);
    expect(next.draft.importCarriesSettings).toBe(false);
    expect(next.draft.importKeepWorkspace).toBe(true);
  });

  it("looks again when the same file is chosen again, since it may have changed", () => {
    const found = reduce(
      openedAt("source", pickedZip()),
      classified({ layout: "store", vaultName: "Carried", otherItems: 2, note: null }),
    );
    const { importFileName, importFilePath } = found.draft;
    const again = reduce(found, {
      type: "draftPatched",
      patch: { importFileName, importFilePath, displayName: "" },
    });
    expect(again.choice).toBe(found.choice + 1);
    expect(again.draft).toMatchObject({
      importLayout: null,
      importVaultName: null,
      importOtherItems: 0,
      displayName: "",
    });
  });

  it("does not apply settings to a file whose switch is already off", () => {
    const draft = picked({ importKeepSettings: false });
    const { draft: next, carried } = withSettings(draft);
    expect(next.order).toBe(1);
    expect(next.importCarriesSettings).toBe(true);
    expect(carried?.applied).toBeNull();
  });

  it("takes what core found into the baseline, so reading it is not an edit", () => {
    const state = reduce(
      openedAt("source", pickedZip()),
      classified({ carriesWorkspace: true, carried: carried() }),
    );
    expect(state.draft).toMatchObject({
      importLayout: "files",
      importCarriesWorkspace: true,
      importCarriesSettings: true,
      order: 7,
    });
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("turns the settings switch off for good when a newer Upriv wrote them", () => {
    const state = reduce(
      openedAt("source", pickedZip()),
      classified({ settingsTooNew: true, vaultName: "Notes" }),
    );
    expect(state.draft.importSettingsTooNew).toBe(true);
    expect(state.draft.importKeepSettings).toBe(false);
    expect(importKeepSettingsApplies(state.draft)).toBe(true);
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("marks a vault a newer Upriv wrote, and a .zip that does not open", () => {
    const failed = (reason: "rejected" | "too_new" | "failed") =>
      reduce(openedAt("source", pickedZip()), { type: "importLookFailed", reason }).draft;
    expect(validateCreateVaultStep("source", failed("too_new"), [])).toEqual([
      "import_file_too_new",
    ]);
    expect(validateCreateVaultStep("source", failed("rejected"), [])).toEqual(["import_rejected"]);
    expect(validateCreateVaultStep("source", failed("failed"), [])).toEqual(["import_unreadable"]);
  });

  it("goes back to the Source step only when it has something to say there", () => {
    const from = (found: Partial<ImportClassification>) =>
      reduce(openedAt("name", pickedZip()), classified(found)).currentStep;
    expect(from({ layout: "store", otherItems: 2 })).toBe("source");
    expect(from({ note: "several_vaults" })).toBe("source");
    expect(from({ layout: "store" })).toBe("name");
    expect(from({})).toBe("name");

    const sevenZip = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
    });
    const tested = (found: Partial<ImportClassification>, password: string) =>
      reduce(openedAt("password", sevenZip), passed(found, password)).currentStep;
    expect(tested({ note: "vault_in_7z" }, "")).toBe("source");
    expect(tested({}, "")).toBe("password");
    // Tested with a password, on the step that says the same itself.
    expect(tested({ note: "vault_in_7z" }, "file-pass")).toBe("password");
  });

  it("puts the vault's settings in only while the vault is copied", () => {
    const found = reduce(
      openedAt("source", pickedZip()),
      classified({ layout: "store", otherItems: 1, carried: carried() }),
    );
    expect(found.draft.order).toBe(7);
    const asFiles = reduce(found, { type: "draftPatched", patch: { importVaultOnly: false } });
    expect(asFiles.draft.order).toBe(1);
    const back = reduce(asFiles, { type: "draftPatched", patch: { importVaultOnly: true } });
    expect(back.draft.order).toBe(7);
  });
});

describe("resolveCreateVaultCloseIntent", () => {
  it("closes straight away when the draft is untouched", () => {
    expect(resolveCreateVaultCloseIntent(openedAt("name"))).toBe("close");
  });

  it("keeps a look that failed when the user discards later edits", () => {
    const opened = openedAt(
      "source",
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "Photos.zip",
        importFilePath: "/tmp/Photos.zip",
        displayName: "Photos",
      }),
    );
    const failed = reduce(
      opened,
      { type: "draftPatched", patch: { displayName: "Renamed" } },
      { type: "importLookFailed", reason: "failed" },
    );
    expect(failed.draft.importProbeFailed).toBe(true);
    const discarded = reduce(failed, { type: "draftDiscarded" });
    expect(discarded.draft.displayName).toBe("Photos");
    expect(discarded.draft.importProbeFailed).toBe(true);
    expect(resolveCreateVaultCloseIntent(discarded)).toBe("close");
  });

  it("asks for confirmation once the draft differs from the baseline", () => {
    const edited = reduce(openedAt("name"), {
      type: "draftPatched",
      patch: { displayName: "Changed" },
    });
    expect(resolveCreateVaultCloseIntent(edited)).toBe("ask-confirm");
  });

  it("dismisses the open confirm instead of closing", () => {
    const asking = reduce(openedAt("name"), { type: "discardConfirmRequested" });
    expect(resolveCreateVaultCloseIntent(asking)).toBe("dismiss-confirm");
  });
});

describe("selectCreateVaultWizardView", () => {
  it("hides inline errors until the step is attempted", () => {
    const state = openedAt("name", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).inlineErrors).toEqual([]);

    const attempted = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(selectCreateVaultWizardView(attempted, EMPTY_CONTEXT).inlineErrors).toContain("empty");
  });

  it("holds the name step while the name is taken", () => {
    const context: CreateVaultWizardContext = {
      ...EMPTY_CONTEXT,
      takenNames: [{ id: "test3", reason: "vault", vault: "test3" }],
    };
    const status = (displayName: string) =>
      selectCreateVaultWizardView(
        reduce(openedAt("name"), { type: "draftPatched", patch: { displayName } }),
        context,
      ).stepStatuses.name;
    expect(status("test")).toBe("ready");
    expect(status("test3")).toBe("incomplete");
    expect(status("test34")).toBe("ready");
  });

  it("says how a .7z password test ended before the step is left", () => {
    const chosen = createVaultDraftFixture([], {
      source: "import",
      importFileName: "Notes.7z",
      importFilePath: "/tmp/Notes.7z",
      archivePassword: "file-pass",
    });
    const shown = (error: ErrorMessage | null) =>
      selectCreateVaultWizardView(
        reduce(
          openedAt("password", chosen),
          { type: "importPasswordTestStarted" },
          { type: "importPasswordTestFailed", error },
        ),
        EMPTY_CONTEXT,
      ).inlineErrors;
    expect(shown(null)).toEqual(["archive_password_wrong"]);
    expect(shown({ key: "error.import_archive_not_found" })).toEqual([
      "archive_password_test_error",
    ]);
  });

  it("reports the wizard edges", () => {
    expect(selectCreateVaultWizardView(openedAt("source"), EMPTY_CONTEXT).isFirstStep).toBe(true);
    expect(selectCreateVaultWizardView(openedAt("settings"), EMPTY_CONTEXT).isLastStep).toBe(true);
  });

  it("tracks dirtiness against the baseline", () => {
    const state = openedAt("name");
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).isDirty).toBe(false);

    const edited = reduce(state, { type: "draftPatched", patch: { order: 42 } });
    expect(selectCreateVaultWizardView(edited, EMPTY_CONTEXT).isDirty).toBe(true);
  });

  it("allows create from any step once source, name, and password are done", () => {
    const invalid = openedAt("settings", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(invalid, EMPTY_CONTEXT).canCreate).toBe(false);
    expect(selectCreateVaultWizardView(openedAt("settings"), EMPTY_CONTEXT).canCreate).toBe(true);
    // A setting that stops the vault keeps Create on: its press shows where the problem is.
    const noGroup = createVaultDraftFixture([], { groupMode: "existing", groupId: "gone" });
    const view = selectCreateVaultWizardView(openedAt("source", noGroup), EMPTY_CONTEXT);
    expect(view.canCreate).toBe(true);
  });

  it("shows a step as incomplete before attempt and error after", () => {
    const state = openedAt("name", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).stepStatuses.name).toBe("incomplete");

    const attempted = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(selectCreateVaultWizardView(attempted, EMPTY_CONTEXT).stepStatuses.name).toBe("error");
  });
});
