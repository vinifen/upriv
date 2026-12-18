import type { ErrorMessage } from "../vault/errors/insufficientRam";
import type {
  CarriedFolderLists,
  EmbeddedSettingsSnapshot,
  EmbeddedVaultSettings,
} from "./applyEmbeddedVaultSettings";
import {
  applyCarriedFolderLists,
  applyEmbeddedVaultSettings,
  applyImportVaultName,
  draftFolderLists,
  revertCarriedFolderLists,
  revertEmbeddedVaultSettings,
} from "./applyEmbeddedVaultSettings";
import {
  CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  createEmptyCreateVaultDraft,
  createVaultDraftEqual,
} from "./defaults";
import { importUsesCarriedFolderLists, importUsesCarriedSettings } from "./importKind";
import { CREATE_VAULT_STEPS } from "./types";
import type { CreateVaultDraft, CreateVaultStepId, CreateVaultStepStatus } from "./types";
import {
  canSubmitCreateVault,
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
  snapshot: EmbeddedSettingsSnapshot;
  /** The draft right after they went in. `null` while they are not in it. */
  applied: CreateVaultDraft | null;
  /**
   * The draft's folder lists before the file's went in, and the file's. `null`
   * while the file's are not in it.
   */
  lists: { before: CarriedFolderLists; applied: CarriedFolderLists } | null;
}

export interface CreateVaultWizardState {
  /** Draft as it was when the wizard opened — restored on discard. */
  baseline: CreateVaultDraft;
  draft: CreateVaultDraft;
  carried: CarriedSettings | null;
  currentStep: CreateVaultStepId;
  /** Steps the user tried to leave — gates inline errors and stepper badges. */
  attemptedSteps: ReadonlySet<CreateVaultStepId>;
  submitAttempted: boolean;
  testingPassword: boolean;
  discardConfirmOpen: boolean;
  /** The footer says what is wrong with the new password; the next press on Create creates. */
  weaknessNoticeOpen: boolean;
}

/** Nothing in the footer. Any edit, step change, or close clears it. */
const NOTHING_IN_FOOTER = { discardConfirmOpen: false, weaknessNoticeOpen: false } as const;

export type CreateVaultWizardAction =
  | { type: "opened"; draft: CreateVaultDraft; step: CreateVaultStepId }
  | { type: "draftPatched"; patch: Partial<CreateVaultDraft> }
  | { type: "stepSelected"; step: CreateVaultStepId }
  | { type: "backRequested" }
  | { type: "nextRequested"; context: CreateVaultWizardContext }
  | { type: "submitRequested" }
  | { type: "importPasswordTestStarted" }
  /** `error`: why the test could not tell; absent when it told (`ok`, or a wrong password). */
  | { type: "importPasswordTestFinished"; ok: boolean; error?: ErrorMessage }
  /** The person stopped the test: the step stays as it was, nothing marked or filled. */
  | { type: "importPasswordTestStopped" }
  | {
      type: "embeddedSettings";
      embedded: EmbeddedVaultSettings;
      snapshot: EmbeddedSettingsSnapshot;
    }
  /** The file names its vault: the name field takes it unless edited since `snapshot`. */
  | {
      type: "vaultNamed";
      vaultName: string;
      snapshot: EmbeddedSettingsSnapshot;
      existingDisplayNames: readonly string[];
    }
  /** The file's settings are a newer Upriv's: the switch turns off and stays so. */
  | { type: "settingsTooNew" }
  | {
      type: "zipClassified";
      zipLayout: CreateVaultDraft["zipLayout"];
      rejected: boolean;
      probeFailed?: boolean;
      /** The probe failed because a newer Upriv wrote the zip's store. */
      tooNew?: boolean;
      carriesWorkspace?: boolean;
      /** How many backups a store copy carries. */
      backupCount?: number;
    }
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
    baseline: draft,
    draft,
    carried: null,
    currentStep: "source",
    attemptedSteps: new Set(),
    submitAttempted: false,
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

/**
 * Put the file's settings and folder lists in `draft`, or take them out, to
 * match its switches. The lists come out before the settings and go in after
 * them, so each undoes only what it put there.
 */
function settleCarriedSettings(
  carried: CarriedSettings | null,
  draft: CreateVaultDraft,
): Pick<CreateVaultWizardState, "carried" | "draft"> {
  if (!carried) return { carried, draft };
  let next = carried;
  let current = draft;
  const wanted = importUsesCarriedSettings(current);
  const lists = carried.embedded.folderLists;
  const listsWanted = lists !== null && importUsesCarriedFolderLists(current);
  if (!listsWanted && next.lists) {
    current = revertCarriedFolderLists(current, next.lists.applied, next.lists.before);
    next = { ...next, lists: null };
  }
  if (wanted && !next.applied) {
    current = applyEmbeddedVaultSettings(current, next.embedded, next.snapshot);
    next = { ...next, applied: current };
  } else if (!wanted && next.applied) {
    current = revertEmbeddedVaultSettings(current, next.applied, next.snapshot);
    next = { ...next, applied: null };
  }
  if (lists && listsWanted && !next.lists) {
    const before = draftFolderLists(current);
    current = applyCarriedFolderLists(current, lists);
    next = { ...next, lists: { before, applied: lists } };
  }
  return next === carried ? { carried, draft } : { carried: next, draft: current };
}

/** Another file: nothing the last one carried or chose applies to it. */
function forgetChosenFile(
  carried: CarriedSettings | null,
  draft: CreateVaultDraft,
): CreateVaultDraft {
  let next = draft;
  if (carried?.lists) {
    next = revertCarriedFolderLists(next, carried.lists.applied, carried.lists.before);
  }
  if (carried?.applied) {
    next = revertEmbeddedVaultSettings(next, carried.applied, carried.snapshot);
  }
  return {
    ...next,
    importKeepWorkspace: true,
    importKeepSettings: true,
    importKeepFolderLists: false,
    importCarriesWorkspace: false,
    importCarriesSettings: false,
    importCarriesFolderLists: false,
    importKeepBackups: true,
    importBackupCount: 0,
    importSettingsTooNew: false,
  };
}

export function createVaultWizardReducer(
  state: CreateVaultWizardState,
  action: CreateVaultWizardAction,
): CreateVaultWizardState {
  switch (action.type) {
    case "opened":
      return {
        baseline: action.draft,
        draft: action.draft,
        carried: null,
        currentStep: action.step,
        attemptedSteps: new Set(),
        submitAttempted: false,
        testingPassword: false,
        ...NOTHING_IN_FOOTER,
      };

    case "draftPatched": {
      const draft = { ...state.draft, ...action.patch };
      if (draft.importFilePath !== state.draft.importFilePath) {
        return {
          ...state,
          carried: null,
          draft: forgetChosenFile(state.carried, draft),
          ...NOTHING_IN_FOOTER,
        };
      }
      return {
        ...state,
        ...settleCarriedSettings(state.carried, draft),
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
      const errors = validateCreateVaultStep(
        state.currentStep,
        state.draft,
        action.context.existingDisplayNames,
        action.context.knownGroupIds,
        action.context.lists,
      );
      if (errors.length > 0) return { ...state, attemptedSteps };
      const next = stepAt(1, state.currentStep);
      if (!next) return { ...state, attemptedSteps };
      return { ...state, attemptedSteps, currentStep: next, ...NOTHING_IN_FOOTER };
    }

    case "submitRequested":
      return {
        ...state,
        submitAttempted: true,
        attemptedSteps: new Set(CREATE_VAULT_STEPS),
      };

    case "importPasswordTestStarted":
      return { ...state, testingPassword: true };

    case "importPasswordTestStopped":
      return { ...state, testingPassword: false };

    // Leaves the footer alone: an async probe answering is not the user
    // answering the close prompt they opened while it was in flight.
    case "importPasswordTestFinished":
      return {
        ...state,
        testingPassword: false,
        draft: {
          ...state.draft,
          archivePasswordValidated: action.ok,
          archivePasswordTestFailed: !action.ok && !action.error,
          archivePasswordTestError: action.error ?? null,
        },
      };

    case "zipClassified": {
      const zipFields = {
        zipLayout: action.zipLayout,
        importZipRejected: action.rejected,
        importZipProbeFailed: action.probeFailed === true,
        importZipTooNew: action.tooNew === true,
        importCarriesWorkspace: action.carriesWorkspace === true,
        importBackupCount: action.backupCount ?? 0,
      };
      return {
        ...state,
        draft: { ...state.draft, ...zipFields },
        baseline: { ...state.baseline, ...zipFields },
      };
    }

    case "settingsTooNew": {
      const fields = { importSettingsTooNew: true, importKeepSettings: false };
      return {
        ...state,
        draft: { ...state.draft, ...fields },
        baseline: { ...state.baseline, ...fields },
      };
    }

    case "embeddedSettings": {
      // A second password test of the same file reads the same settings.
      if (state.carried) return state;
      const settled = settleCarriedSettings(
        {
          embedded: action.embedded,
          snapshot: action.snapshot,
          applied: null,
          lists: null,
        },
        {
          ...state.draft,
          importCarriesSettings: true,
          importCarriesFolderLists: action.embedded.folderLists !== null,
        },
      );
      const baseline = createVaultDraftEqual(state.draft, state.baseline)
        ? settled.draft
        : state.baseline;
      return { ...state, ...settled, baseline };
    }

    case "vaultNamed": {
      const draft = applyImportVaultName(
        state.draft,
        action.vaultName,
        action.snapshot,
        action.existingDisplayNames,
      );
      if (draft === state.draft) return state;
      const baseline = createVaultDraftEqual(state.draft, state.baseline) ? draft : state.baseline;
      return { ...state, draft, baseline };
    }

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
  inlineErrors: readonly CreateVaultValidationCode[];
  isFirstStep: boolean;
  isLastStep: boolean;
  canCreate: boolean;
  isDirty: boolean;
}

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

  return {
    stepStatuses,
    inlineErrors: showErrors
      ? validateCreateVaultStep(
          state.currentStep,
          state.draft,
          existingDisplayNames,
          knownGroupIds,
          lists,
        )
      : [],
    isFirstStep: state.currentStep === CREATE_VAULT_STEPS[0],
    isLastStep: state.currentStep === CREATE_VAULT_STEPS[CREATE_VAULT_STEPS.length - 1],
    canCreate: canSubmitCreateVault(state.draft, existingDisplayNames, knownGroupIds, lists),
    isDirty: !createVaultDraftEqual(state.draft, state.baseline),
  };
}
