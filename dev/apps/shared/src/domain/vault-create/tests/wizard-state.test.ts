import { describe, expect, it } from "vitest";
import {
  createEmptyCreateVaultDraft,
  createVaultWizardInitialState,
  createVaultWizardReducer,
  importKeepFolderListsApplies,
  importKeepSettingsApplies,
  resolveCreateVaultCloseIntent,
  selectCreateVaultWizardView,
  validateCreateVaultStep,
  type CreateVaultDraft,
  type CreateVaultWizardAction,
  type CreateVaultWizardContext,
  type CreateVaultWizardState,
  type EmbeddedVaultSettings,
} from "..";
import { createVaultDraftFixture, vaultSettingsFixture } from "./fixtures";

const EMPTY_CONTEXT: CreateVaultWizardContext = { existingDisplayNames: [], knownGroupIds: [] };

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
    const invalid = openedAt("identity", createVaultDraftFixture([], { displayName: "" }));
    const blocked = reduce(invalid, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(blocked.currentStep).toBe("identity");
    expect(blocked.attemptedSteps.has("identity")).toBe(true);

    const valid = openedAt("identity");
    expect(reduce(valid, { type: "nextRequested", context: EMPTY_CONTEXT }).currentStep).toBe(
      "password",
    );
  });

  it("marks the step attempted even when it blocks", () => {
    const state = openedAt("identity", createVaultDraftFixture([], { displayName: "" }));
    const next = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect([...next.attemptedSteps]).toEqual(["identity"]);
  });

  it("stays put at the wizard edges", () => {
    expect(reduce(openedAt("source"), { type: "backRequested" }).currentStep).toBe("source");
    const last = openedAt("advanced");
    expect(reduce(last, { type: "nextRequested", context: EMPTY_CONTEXT }).currentStep).toBe(
      "advanced",
    );
  });

  it("goes back without validating", () => {
    const state = openedAt("password", createVaultDraftFixture([], { password: "" }));
    expect(reduce(state, { type: "backRequested" }).currentStep).toBe("identity");
  });
});

describe("createVaultWizardReducer / draft edits", () => {
  it("merges patches and dismisses the discard confirm", () => {
    const state = reduce(openedAt("identity"), { type: "discardConfirmRequested" });
    const patched = reduce(state, { type: "draftPatched", patch: { displayName: "Renamed" } });
    expect(patched.draft.displayName).toBe("Renamed");
    expect(patched.draft.password).toBe(state.draft.password);
    expect(patched.discardConfirmOpen).toBe(false);
  });

  it("restores the baseline on discard", () => {
    const state = openedAt("identity");
    const edited = reduce(state, { type: "draftPatched", patch: { displayName: "Changed" } });
    expect(reduce(edited, { type: "draftDiscarded" }).draft).toEqual(state.baseline);
  });
});

describe("createVaultWizardReducer / import password test", () => {
  it("records a passing check", () => {
    const state = reduce(openedAt("password"), { type: "importPasswordTestStarted" });
    expect(state.testingPassword).toBe(true);

    const done = reduce(state, { type: "importPasswordTestFinished", ok: true });
    expect(done.testingPassword).toBe(false);
    expect(done.draft.archivePasswordValidated).toBe(true);
    expect(done.draft.archivePasswordTestFailed).toBe(false);
  });

  it("records a failing check", () => {
    const done = reduce(
      openedAt("password"),
      { type: "importPasswordTestStarted" },
      { type: "importPasswordTestFinished", ok: false },
    );
    expect(done.draft.archivePasswordValidated).toBe(false);
    expect(done.draft.archivePasswordTestFailed).toBe(true);
    expect(done.draft.archivePasswordTestError).toBeNull();
  });

  it("keeps why a test could not tell, apart from a wrong password", () => {
    const error = { key: "error.import_archive_not_found" } as const;
    const done = reduce(
      openedAt("password"),
      { type: "importPasswordTestStarted" },
      { type: "importPasswordTestFinished", ok: false, error },
    );
    expect(done.draft.archivePasswordValidated).toBe(false);
    expect(done.draft.archivePasswordTestFailed).toBe(false);
    expect(done.draft.archivePasswordTestError).toEqual(error);

    const passed = reduce(done, { type: "importPasswordTestFinished", ok: true });
    expect(passed.draft.archivePasswordTestError).toBeNull();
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
      { type: "importPasswordTestFinished", ok: true },
    );
    expect(done.discardConfirmOpen).toBe(true);
  });
});

describe("createVaultWizardReducer / submit and close", () => {
  it("marks every step attempted on submit", () => {
    const state = reduce(openedAt("advanced"), { type: "submitRequested" });
    expect(state.submitAttempted).toBe(true);
    expect(state.attemptedSteps.size).toBe(5);
  });

  it("clears submit state on close so reopening is quiet", () => {
    const state = reduce(openedAt("advanced"), { type: "submitRequested" }, { type: "closed" });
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
      { type: "importPasswordTestFinished", ok: true },
      { type: "closed" },
    );
    expect(state.draft.archivePassword).toBe("");
    expect(state.draft.password).toBe("");
    expect(state.draft.passwordConfirm).toBe("");
    expect(state.draft.archivePasswordValidated).toBe(false);
    expect(state.testingPassword).toBe(false);
    expect(state.draft.displayName).toBe("Kept");
  });

  it("resets everything when reopened", () => {
    const dirty = reduce(
      openedAt("identity"),
      { type: "draftPatched", patch: { displayName: "Changed" } },
      { type: "submitRequested" },
      { type: "discardConfirmRequested" },
    );
    const draft = createEmptyCreateVaultDraft([]);
    const reopened = reduce(dirty, { type: "opened", draft, step: "source" });
    expect(reopened).toEqual({
      baseline: draft,
      draft,
      carried: null,
      currentStep: "source",
      attemptedSteps: new Set(),
      submitAttempted: false,
      testingPassword: false,
      discardConfirmOpen: false,
      weaknessNoticeOpen: false,
    });
  });
});

describe("createVaultWizardReducer / weakness notice in the footer", () => {
  const shown = () => reduce(openedAt("advanced"), { type: "weaknessNoticeRequested" });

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
  const embedded = (): EmbeddedVaultSettings => {
    const settings = vaultSettingsFixture();
    return {
      settings: {
        ...settings,
        vault: { ...settings.vault, display_name: "Carried", order: 7 },
        backup: { ...settings.backup, keep_last: 9 },
      },
      kdf: { memoryMib: 1024, passes: 4 },
      folderLists: null,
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
  const withSettings = (draft = picked()) =>
    reduce(openedAt("password", draft), {
      type: "embeddedSettings",
      embedded: embedded(),
      snapshot: draft,
    });
  /** The file names its vault (`vaultName` of the probe), as an export's settings do. */
  const named = (
    vaultName: string,
    draft = picked({ importFileName: "Notes-sevenzip_2.7z", displayName: "Notes-sevenzip_2" }),
    existingDisplayNames: readonly string[] = [],
  ) =>
    reduce(openedAt("password", draft), {
      type: "vaultNamed",
      vaultName,
      snapshot: draft,
      existingDisplayNames,
    });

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
    const state = named("Notes");
    expect(state.draft.displayName).toBe("Notes");
    // Filling the name is not an edit to discard.
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("gives a re-import a free name beside the vault it came from", () => {
    expect(named("Carried", picked(), ["Carried"]).draft.displayName).toBe("Carried 2");
  });

  it("keeps a name typed before the file named its vault", () => {
    const file = picked({ importFileName: "Notes-sevenzip.7z", displayName: "Notes-sevenzip" });
    const typed = reduce(openedAt("password", file), {
      type: "draftPatched",
      patch: { displayName: "Mine" },
    });
    const next = reduce(typed, {
      type: "vaultNamed",
      vaultName: "Notes",
      snapshot: file,
      existingDisplayNames: [],
    });
    expect(next).toBe(typed);
  });

  it("takes the settings out when the switch goes off and back in when it goes on", () => {
    const filled = reduce(named("Carried"), {
      type: "embeddedSettings",
      embedded: embedded(),
      snapshot: picked({ importFileName: "Notes-sevenzip_2.7z", displayName: "Notes-sevenzip_2" }),
    });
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
    const tested = reduce(edited, {
      type: "embeddedSettings",
      embedded: embedded(),
      snapshot: picked(),
    });
    expect(tested).toBe(edited);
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

  describe("folder lists", () => {
    const usb = {
      system: "linux" as const,
      selected: 1,
      next_number: 2,
      rows: [{ number: 1, name: "usb", path: "/media/usb/upriv" }],
    };
    const carriedLists = { unlocked: {}, backup: { ["ab".repeat(16)]: usb } };
    const withLists = (draft = picked()) =>
      reduce(openedAt("password", draft), {
        type: "embeddedSettings",
        embedded: { ...embedded(), folderLists: carriedLists },
        snapshot: draft,
      });

    it("says the file carries them and leaves them out until their switch goes on", () => {
      const { draft } = withLists();
      expect(draft.importCarriesFolderLists).toBe(true);
      expect(draft.importKeepFolderLists).toBe(false);
      expect(importKeepFolderListsApplies(draft)).toBe(true);
      expect(draft.backup.devices).toEqual(picked().backup.devices);
      expect(draft.backup.keep_last).toBe(9);
    });

    it("puts them in when the switch goes on and takes them out when it goes off", () => {
      const on = reduce(withLists(), {
        type: "draftPatched",
        patch: { importKeepFolderLists: true },
      });
      expect(on.draft.backup.devices).toEqual(carriedLists.backup);
      expect(on.draft.unlocked_folder.devices).toEqual({});
      expect(on.draft.backup.keep_last).toBe(9);
      const off = reduce(on, { type: "draftPatched", patch: { importKeepFolderLists: false } });
      expect(off.draft.backup.devices).toEqual(picked().backup.devices);
      expect(off.draft.backup.keep_last).toBe(9);
    });

    it("takes them out with the settings, and both back in", () => {
      const on = reduce(withLists(), {
        type: "draftPatched",
        patch: { importKeepFolderLists: true },
      });
      const off = reduce(on, { type: "draftPatched", patch: { importKeepSettings: false } });
      expect(off.draft.backup.devices).toEqual(picked().backup.devices);
      expect(off.draft.backup.keep_last).toBe(picked().backup.keep_last);
      const back = reduce(off, { type: "draftPatched", patch: { importKeepSettings: true } });
      expect(back.draft.backup.devices).toEqual(carriedLists.backup);
      expect(back.draft.backup.keep_last).toBe(9);
    });

    it("keeps a list edited after they went in", () => {
      const edited = { ...carriedLists.backup, ["cd".repeat(16)]: usb };
      const on = reduce(withLists(), {
        type: "draftPatched",
        patch: { importKeepFolderLists: true },
      });
      const off = reduce(
        on,
        {
          type: "draftPatched",
          patch: { backup: { ...on.draft.backup, devices: edited } },
        },
        { type: "draftPatched", patch: { importKeepFolderLists: false } },
      );
      expect(off.draft.backup.devices).toEqual(edited);
    });

    it("forgets them and their switch when another file is chosen", () => {
      const next = reduce(
        withLists(),
        { type: "draftPatched", patch: { importKeepFolderLists: true } },
        {
          type: "draftPatched",
          patch: { importFilePath: "/tmp/Other.7z", importFileName: "Other.7z" },
        },
      );
      expect(next.draft.backup.devices).toEqual(picked().backup.devices);
      expect(next.draft.importKeepFolderLists).toBe(false);
      expect(next.draft.importCarriesFolderLists).toBe(false);
    });

    it("hides the switch for a zip whose settings carry no list", () => {
      const zip = picked({ importFileName: "Notes.zip", zipLayout: "store" });
      expect(importKeepFolderListsApplies(withSettings(zip).draft)).toBe(false);
      expect(importKeepFolderListsApplies(withLists(zip).draft)).toBe(true);
    });
  });

  it("does not apply settings to a file whose switch is already off", () => {
    const draft = picked({ importKeepSettings: false });
    const { draft: next, carried } = withSettings(draft);
    expect(next.order).toBe(1);
    expect(next.importCarriesSettings).toBe(true);
    expect(carried?.applied).toBeNull();
  });

  it("keeps the layout a zip carries in the baseline, so reading it is not an edit", () => {
    const state = reduce(openedAt("source", picked({ importFileName: "Notes.zip" })), {
      type: "zipClassified",
      zipLayout: "files",
      rejected: false,
      carriesWorkspace: true,
    });
    expect(state.draft.importCarriesWorkspace).toBe(true);
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("turns the settings switch off for good when a newer Upriv wrote them", () => {
    const zip = picked({ importFileName: "Notes.zip", zipLayout: "files" });
    const state = reduce(openedAt("source", zip), { type: "settingsTooNew" });
    expect(state.draft.importSettingsTooNew).toBe(true);
    expect(state.draft.importKeepSettings).toBe(false);
    expect(importKeepSettingsApplies(state.draft)).toBe(true);
    expect(resolveCreateVaultCloseIntent(state)).toBe("close");
  });

  it("marks a zip whose store a newer Upriv wrote", () => {
    const state = reduce(openedAt("source", picked({ importFileName: "Notes.zip" })), {
      type: "zipClassified",
      zipLayout: null,
      rejected: false,
      probeFailed: true,
      tooNew: true,
    });
    expect(state.draft.importZipTooNew).toBe(true);
    expect(validateCreateVaultStep("source", state.draft, [])).toContain("import_file_too_new");
  });
});

describe("resolveCreateVaultCloseIntent", () => {
  it("closes straight away when the draft is untouched", () => {
    expect(resolveCreateVaultCloseIntent(openedAt("identity"))).toBe("close");
  });

  it("keeps a failed zip probe when the user discards later edits", () => {
    const opened = openedAt(
      "source",
      createVaultDraftFixture([], {
        source: "import",
        importFileName: "Photos.zip",
        importFilePath: "/tmp/Photos.zip",
        displayName: "Photos",
      }),
    );
    const edited = reduce(opened, { type: "draftPatched", patch: { displayName: "Renamed" } });
    const classified = reduce(edited, {
      type: "zipClassified",
      zipLayout: null,
      rejected: false,
      probeFailed: true,
    });
    expect(classified.draft.importZipProbeFailed).toBe(true);
    expect(classified.baseline.importZipProbeFailed).toBe(true);
    const discarded = reduce(classified, { type: "draftDiscarded" });
    expect(discarded.draft.displayName).toBe("Photos");
    expect(discarded.draft.importZipProbeFailed).toBe(true);
    expect(resolveCreateVaultCloseIntent(discarded)).toBe("close");
  });

  it("asks for confirmation once the draft differs from the baseline", () => {
    const edited = reduce(openedAt("identity"), {
      type: "draftPatched",
      patch: { displayName: "Changed" },
    });
    expect(resolveCreateVaultCloseIntent(edited)).toBe("ask-confirm");
  });

  it("dismisses the open confirm instead of closing", () => {
    const asking = reduce(openedAt("identity"), { type: "discardConfirmRequested" });
    expect(resolveCreateVaultCloseIntent(asking)).toBe("dismiss-confirm");
  });
});

describe("selectCreateVaultWizardView", () => {
  it("hides inline errors until the step is attempted", () => {
    const state = openedAt("identity", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).inlineErrors).toEqual([]);

    const attempted = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(selectCreateVaultWizardView(attempted, EMPTY_CONTEXT).inlineErrors).toContain("empty");
  });

  it("reports the wizard edges", () => {
    expect(selectCreateVaultWizardView(openedAt("source"), EMPTY_CONTEXT).isFirstStep).toBe(true);
    expect(selectCreateVaultWizardView(openedAt("advanced"), EMPTY_CONTEXT).isLastStep).toBe(true);
  });

  it("tracks dirtiness against the baseline", () => {
    const state = openedAt("identity");
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).isDirty).toBe(false);

    const edited = reduce(state, { type: "draftPatched", patch: { order: 42 } });
    expect(selectCreateVaultWizardView(edited, EMPTY_CONTEXT).isDirty).toBe(true);
  });

  it("blocks create while a step is invalid and allows it once complete", () => {
    const invalid = openedAt("advanced", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(invalid, EMPTY_CONTEXT).canCreate).toBe(false);
    expect(selectCreateVaultWizardView(openedAt("advanced"), EMPTY_CONTEXT).canCreate).toBe(true);
  });

  it("shows a step as incomplete before attempt and error after", () => {
    const state = openedAt("identity", createVaultDraftFixture([], { displayName: "" }));
    expect(selectCreateVaultWizardView(state, EMPTY_CONTEXT).stepStatuses.identity).toBe(
      "incomplete",
    );

    const attempted = reduce(state, { type: "nextRequested", context: EMPTY_CONTEXT });
    expect(selectCreateVaultWizardView(attempted, EMPTY_CONTEXT).stepStatuses.identity).toBe(
      "error",
    );
  });
});
