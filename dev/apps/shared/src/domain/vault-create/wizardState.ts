import type { ErrorMessage } from "../vault/errors/insufficientRam";
import type { EmbeddedSettingsSnapshot, EmbeddedVaultSettings } from "./applyEmbeddedVaultSettings";
import {
  applyEmbeddedVaultSettings,
  applyImportVaultName,
  revertEmbeddedVaultSettings,
} from "./applyEmbeddedVaultSettings";
import {
  CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  CREATE_VAULT_IMPORT_UNREAD,
  createEmptyCreateVaultDraft,
  createVaultDraftEqual,
} from "./defaults";
import type { ImportClassification } from "./importClassification";
import { importUsesCarriedSettings, importVaultOnlyApplies } from "./importKind";
import { CREATE_VAULT_STEPS } from "./types";
import type { CreateVaultDraft, CreateVaultStepId, CreateVaultStepStatus } from "./types";
import {
  createVaultEssentialsReady,
  getCreateVaultStepStatus,
  validateCreateVaultStep,
  type CreateVaultLists,
  type CreateVaultValidationCode,
} from "./validate";
import { shouldShowCreateVaultInlineErrors } from "./wizard";

/** Everything the wizard needs from the vault list to validate a draft. */
export interface CreateVaultWizardContext {
  existingDisplayNames: readonly string[];
  knownGroupIds: readonly string[];
  /** The folder lists the new vault joins, as this device sees them. */
  lists?: CreateVaultLists;
}

/** The vault settings the chosen file carries, kept so a switch can take them out again. */
interface CarriedSettings {
  embedded: EmbeddedVaultSettings;
  /** The draft right after they went in. `null` while they are not in it. */
  applied: CreateVaultDraft | null;
}

export interface CreateVaultWizardState {
  /** The window is up. Nothing looks into a file once it closes. */
  open: boolean;
  /** Draft as it was when the wizard opened — restored on discard. */
  baseline: CreateVaultDraft;
  draft: CreateVaultDraft;
  /** Counts what was chosen, so each choice is looked into once: the same file chosen again too. */
  choice: number;
  /** The draft as the last choice left it, before anything the file carries filled it. */
  chosen: EmbeddedSettingsSnapshot;
  carried: CarriedSettings | null;
  currentStep: CreateVaultStepId;
  /** Steps the user tried to leave — gates inline errors and stepper badges. */
  attemptedSteps: ReadonlySet<CreateVaultStepId>;
  submitAttempted: boolean;
  /** Counts the presses on Create that found something to fix: each one shows it. */
  refusedCreates: number;
  testingPassword: boolean;
  discardConfirmOpen: boolean;
  /** The footer says what is wrong with the new password; the next press on Create creates. */
  weaknessNoticeOpen: boolean;
}

/** Nothing in the footer. Any edit, step change, or close clears it. */
const NOTHING_IN_FOOTER = { discardConfirmOpen: false, weaknessNoticeOpen: false } as const;

/** What core found in the chosen file or folder, and the names a new vault cannot take. */
interface ImportFound {
  found: ImportClassification;
  existingDisplayNames: readonly string[];
}

export type CreateVaultWizardAction =
  | { type: "opened"; draft: CreateVaultDraft; step: CreateVaultStepId }
  | { type: "draftPatched"; patch: Partial<CreateVaultDraft> }
  | { type: "stepSelected"; step: CreateVaultStepId }
  | { type: "backRequested" }
  | { type: "nextRequested"; context: CreateVaultWizardContext }
  | { type: "submitRequested"; context: CreateVaultWizardContext }
  /** Core looked into the chosen file or folder. */
  | ({ type: "importClassified" } & ImportFound)
  /**
   * Core could not: it cannot open the `.zip` (`rejected`), a newer Upriv
   * wrote the vault (`too_new`), or the look failed.
   */
  | { type: "importLookFailed"; reason: "rejected" | "too_new" | "failed" }
  | { type: "importPasswordTestStarted" }
  /** `password` opens the `.7z`, and this is what it holds. An empty one: it has no password. */
  | ({ type: "importPasswordTestPassed"; password: string } & ImportFound)
  /** `error`: why the test could not tell; `null` when the password is wrong. */
  | { type: "importPasswordTestFailed"; error: ErrorMessage | null }
  /** The test ended with no answer: the step stays as it was, nothing marked or filled. */
  | { type: "importPasswordTestStopped" }
  | { type: "discardConfirmRequested" }
  | { type: "weaknessNoticeRequested" }
  | { type: "footerMessageDismissed" }
  | { type: "draftDiscarded" }
  | { type: "closed" };

export function createVaultWizardInitialState(
  existingOrders: readonly number[],
): CreateVaultWizardState {
  const draft = createEmptyCreateVaultDraft(existingOrders);
  return {
    open: false,
    baseline: draft,
    draft,
    choice: 0,
    chosen: draft,
    carried: null,
    currentStep: "source",
    attemptedSteps: new Set(),
    submitAttempted: false,
    refusedCreates: 0,
    testingPassword: false,
    ...NOTHING_IN_FOOTER,
  };
}

function withStep(
  steps: ReadonlySet<CreateVaultStepId>,
  stepId: CreateVaultStepId,
): ReadonlySet<CreateVaultStepId> {
  return new Set(steps).add(stepId);
}

function stepAt(offset: number, from: CreateVaultStepId): CreateVaultStepId | null {
  const index = CREATE_VAULT_STEPS.indexOf(from) + offset;
  return CREATE_VAULT_STEPS[index] ?? null;
}

function stepProblems(
  stepId: CreateVaultStepId,
  { draft }: CreateVaultWizardState,
  { existingDisplayNames, knownGroupIds, lists }: CreateVaultWizardContext,
): CreateVaultValidationCode[] {
  return validateCreateVaultStep(stepId, draft, existingDisplayNames, knownGroupIds, lists);
}

function firstInvalidStep(
  state: CreateVaultWizardState,
  context: CreateVaultWizardContext,
): CreateVaultStepId | undefined {
  return CREATE_VAULT_STEPS.find((stepId) => stepProblems(stepId, state, context).length > 0);
}

/**
 * Put the carried settings in the draft, or take them back out, as its switches
 * ask. They never touch this device's folder choices.
 */
function settleCarriedSettings(
  carried: CarriedSettings | null,
  draft: CreateVaultDraft,
  chosen: EmbeddedSettingsSnapshot,
): Pick<CreateVaultWizardState, "carried" | "draft"> {
  if (!carried) return { carried, draft };
  const wanted = importUsesCarriedSettings(draft);
  if (wanted && !carried.applied) {
    const applied = applyEmbeddedVaultSettings(draft, carried.embedded, chosen);
    return { carried: { ...carried, applied }, draft: applied };
  }
  if (!wanted && carried.applied) {
    return {
      carried: { ...carried, applied: null },
      draft: revertEmbeddedVaultSettings(draft, carried.applied, chosen),
    };
  }
  return { carried, draft };
}

/** Another choice: nothing the last file carried, or its switches chose, applies to it. */
function forgetChosenFile(
  { carried, chosen }: CreateVaultWizardState,
  draft: CreateVaultDraft,
): CreateVaultDraft {
  const cleared = carried?.applied
    ? revertEmbeddedVaultSettings(draft, carried.applied, chosen)
    : draft;
  return { ...cleared, ...CREATE_VAULT_IMPORT_UNREAD };
}

/**
 * `draft` with what core found in the chosen file: what it is, the name of its
 * vault, and the settings it carries. A field the person edited since the
 * choice stays. The baseline takes it too, since none of it is an edit:
 * closing a window nobody touched asks nothing.
 */
function takeFound(
  state: CreateVaultWizardState,
  draft: CreateVaultDraft,
  { found, existingDisplayNames }: ImportFound,
): CreateVaultWizardState {
  const facts = {
    importLayout: found.layout,
    importVaultName: found.vaultName,
    importOtherItems: found.otherItems,
    importNote: found.note,
    importCarriesWorkspace: found.carriesWorkspace,
    importCarriesSettings: found.embedded !== null,
    importSettingsTooNew: found.settingsTooNew,
    importBackupCount: found.backupCount,
    // Settings a newer Upriv wrote are not used: their switch turns off and stays so.
    ...(found.settingsTooNew ? { importKeepSettings: false } : {}),
  };
  const known = { ...draft, ...facts };
  const named = found.vaultName
    ? applyImportVaultName(known, found.vaultName, state.chosen, existingDisplayNames)
    : known;
  // A second password test of the same file reads the same settings.
  const carried =
    state.carried ?? (found.embedded ? { embedded: found.embedded, applied: null } : null);
  const settled = settleCarriedSettings(carried, named, state.chosen);
  const untouched = createVaultDraftEqual(state.draft, state.baseline);
  return {
    ...state,
    ...settled,
    baseline: untouched ? settled.draft : { ...state.baseline, ...facts },
  };
}

/**
 * The steps open in any order, so core may answer once the person has moved
 * on. The Source step says what is left out, and what goes in as files: when
 * either applies, the window goes back to it.
 */
function showSourceNotes(state: CreateVaultWizardState): CreateVaultWizardState {
  const { draft } = state;
  return draft.importNote !== null || importVaultOnlyApplies(draft)
    ? { ...state, currentStep: "source" }
    : state;
}

export function createVaultWizardReducer(
  state: CreateVaultWizardState,
  action: CreateVaultWizardAction,
): CreateVaultWizardState {
  switch (action.type) {
    case "opened":
      return {
        open: true,
        baseline: action.draft,
        draft: action.draft,
        choice: state.choice + 1,
        chosen: action.draft,
        carried: null,
        currentStep: action.step,
        attemptedSteps: new Set(),
        submitAttempted: false,
        refusedCreates: 0,
        testingPassword: false,
        ...NOTHING_IN_FOOTER,
      };

    case "draftPatched": {
      const draft = { ...state.draft, ...action.patch };
      // Every choice writes its path, the same file chosen again too: it may have changed.
      if (action.patch.importFilePath !== undefined) {
        const chosen = forgetChosenFile(state, draft);
        return {
          ...state,
          draft: chosen,
          choice: state.choice + 1,
          chosen,
          carried: null,
          ...NOTHING_IN_FOOTER,
        };
      }
      return {
        ...state,
        ...settleCarriedSettings(state.carried, draft, state.chosen),
        ...NOTHING_IN_FOOTER,
      };
    }

    case "stepSelected":
      return { ...state, currentStep: action.step, ...NOTHING_IN_FOOTER };

    case "backRequested": {
      const previous = stepAt(-1, state.currentStep);
      if (!previous) return state;
      return { ...state, currentStep: previous, ...NOTHING_IN_FOOTER };
    }

    case "nextRequested": {
      const attemptedSteps = withStep(state.attemptedSteps, state.currentStep);
      const errors = stepProblems(state.currentStep, state, action.context);
      if (errors.length > 0) return { ...state, attemptedSteps };
      const next = stepAt(1, state.currentStep);
      if (!next) return { ...state, attemptedSteps };
      return { ...state, attemptedSteps, currentStep: next, ...NOTHING_IN_FOOTER };
    }

    case "submitRequested": {
      // Create runs from any step, so what still stops it may sit in another one.
      const invalid = firstInvalidStep(state, action.context);
      return {
        ...state,
        currentStep: invalid ?? state.currentStep,
        submitAttempted: true,
        attemptedSteps: new Set(CREATE_VAULT_STEPS),
        refusedCreates: state.refusedCreates + (invalid ? 1 : 0),
      };
    }

    case "importPasswordTestStarted":
      return { ...state, testingPassword: true };

    case "importPasswordTestStopped":
      return { ...state, testingPassword: false };

    // An answer from core leaves the footer alone: it is not the person
    // answering the close prompt they opened while it was in flight.
    case "importClassified":
      return showSourceNotes(takeFound(state, state.draft, action));

    case "importLookFailed": {
      const failure = {
        importRejected: action.reason === "rejected",
        importProbeFailed: action.reason !== "rejected",
        importTooNew: action.reason === "too_new",
      };
      return {
        ...state,
        draft: { ...state.draft, ...failure },
        baseline: { ...state.baseline, ...failure },
      };
    }

    case "importPasswordTestPassed": {
      const opened = {
        ...state.draft,
        archivePassword: action.password,
        archivePasswordValidated: true,
        archivePasswordTestFailed: false,
        archivePasswordTestError: null,
      };
      const next = { ...takeFound(state, opened, action), testingPassword: false };
      // The Password step, where a password is tested, says the same itself.
      return action.password ? next : showSourceNotes(next);
    }

    case "importPasswordTestFailed":
      return {
        ...state,
        testingPassword: false,
        draft: {
          ...state.draft,
          archivePasswordValidated: false,
          archivePasswordTestFailed: action.error === null,
          archivePasswordTestError: action.error,
        },
      };

    case "discardConfirmRequested":
      return { ...state, ...NOTHING_IN_FOOTER, discardConfirmOpen: true };

    case "weaknessNoticeRequested":
      return { ...state, ...NOTHING_IN_FOOTER, weaknessNoticeOpen: true };

    case "footerMessageDismissed":
      return { ...state, ...NOTHING_IN_FOOTER };

    case "draftDiscarded":
      return { ...state, draft: state.baseline, ...NOTHING_IN_FOOTER };

    // Secrets must not outlive the dialog; the rest of the draft is reset on the next `opened`.
    case "closed":
      return {
        ...state,
        open: false,
        draft: {
          ...state.draft,
          password: "",
          passwordConfirm: "",
          ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
        },
        testingPassword: false,
        ...NOTHING_IN_FOOTER,
        submitAttempted: false,
      };

    default:
      return state;
  }
}

/** What a close request should do next, given unsaved edits and the footer confirm. */
export type CreateVaultCloseIntent = "dismiss-confirm" | "ask-confirm" | "close";

export function resolveCreateVaultCloseIntent(
  state: CreateVaultWizardState,
): CreateVaultCloseIntent {
  if (state.discardConfirmOpen || state.weaknessNoticeOpen) return "dismiss-confirm";
  if (!createVaultDraftEqual(state.draft, state.baseline)) return "ask-confirm";
  return "close";
}

/** Values derived from state — recomputed on every render, never stored. */
export interface CreateVaultWizardView {
  stepStatuses: Record<CreateVaultStepId, CreateVaultStepStatus>;
  /** What the current step still misses, shown or not. */
  problems: readonly CreateVaultValidationCode[];
  /**
   * The same, once the person tried to leave the step or to create. What
   * `SHOWN_AT_ONCE` holds shows before that: nothing else on the step says it.
   */
  inlineErrors: readonly CreateVaultValidationCode[];
  isFirstStep: boolean;
  isLastStep: boolean;
  /** Source, Name, and Password are done: Create runs from any step. */
  canCreate: boolean;
  isDirty: boolean;
}

/** A name another vault has, and how the test of a `.7z` password ended. */
const SHOWN_AT_ONCE: ReadonlySet<CreateVaultValidationCode> = new Set([
  "duplicate",
  "archive_password_wrong",
  "archive_password_test_error",
]);

export function selectCreateVaultWizardView(
  state: CreateVaultWizardState,
  context: CreateVaultWizardContext,
): CreateVaultWizardView {
  const { existingDisplayNames, knownGroupIds, lists } = context;
  const stepStatuses = {} as Record<CreateVaultStepId, CreateVaultStepStatus>;
  for (const stepId of CREATE_VAULT_STEPS) {
    stepStatuses[stepId] = getCreateVaultStepStatus(
      stepId,
      state.draft,
      existingDisplayNames,
      state.attemptedSteps,
      state.submitAttempted,
      knownGroupIds,
      lists,
    );
  }

  const showErrors = shouldShowCreateVaultInlineErrors(
    state.currentStep,
    state.attemptedSteps,
    state.submitAttempted,
  );

  const problems = stepProblems(state.currentStep, state, context);

  return {
    stepStatuses,
    problems,
    inlineErrors: showErrors ? problems : problems.filter((code) => SHOWN_AT_ONCE.has(code)),
    isFirstStep: state.currentStep === CREATE_VAULT_STEPS[0],
    isLastStep: state.currentStep === CREATE_VAULT_STEPS[CREATE_VAULT_STEPS.length - 1],
    canCreate: createVaultEssentialsReady(state.draft, existingDisplayNames),
    isDirty: !createVaultDraftEqual(state.draft, state.baseline),
  };
}
