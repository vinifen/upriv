import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  archiveTestErrorMessage,
  buildCreateVaultResult,
  canSubmitCreateVault,
  CREATE_VAULT_STEPS,
  createEmptyCreateVaultDraft,
  createVaultImportNeedsArchivePassword,
  createVaultNewPassword,
  createVaultSetsPassword,
  createVaultPasswords,
  createVaultWizardInitialState,
  createVaultWizardReducer,
  firstInvalidCreateVaultField,
  importIsLookedInto,
  importUnpacksSevenZip,
  isJobStopped,
  isLifecyclePasswordPresent,
  isRpcError,
  MODAL_OPEN_MS,
  newJobId,
  NO_CREATE_VAULT_LISTS,
  NO_VAULT_GROUPS,
  ORDINARY_FILES,
  ROW_ROLE_GUARD_MS,
  resolveCreateVaultCloseIntent,
  resolveCreateVaultFocusTarget,
  resolveCreateVaultKeyboardTarget,
  resolveCreateVaultNextKeyField,
  resolveCreateVaultOpenStep,
  selectCreateVaultWizardView,
  shouldBumpDataFolderEpoch,
  shouldSelectCreateVaultFocusText,
  validateCreateVaultStep,
  VAULT_ERROR_CODES,
  vaultPublicText,
  type CreateVaultDraft,
  type CreateVaultLists,
  type CreateVaultFocusField,
  type CreateVaultPasswords,
  type CreateVaultResult,
  type CreateVaultStepId,
  type CreateVaultWizardAction,
  type ImportClassification,
  type VaultGroup,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { CreateVaultService } from "../services/vault-create/CreateVaultService";
import { scheduleAnimationFrame, scheduleTimeout } from "./schedule";
import { usePasswordWeakness } from "./usePasswordWeakness";

/** Web inputs expose `select()`; React Native `TextInput` only has `focus()`. */
export type CreateVaultFocusableField = {
  focus(): void;
  select?(): void;
};

export interface CreateVaultStepFocusProps<
  TField extends CreateVaultFocusableField = CreateVaultFocusableField,
> {
  onFieldFocus: (field: CreateVaultFocusField) => void;
  bindFieldRef: (field: CreateVaultFocusField) => (node: TField | null) => void;
  /** Keyboard Next / Enter on a field: next invalid field, else the step's Next. */
  onFieldSubmit: (field: CreateVaultFocusField) => void;
}

export interface UseCreateVaultWizardOptions {
  open: boolean;
  existingVaultIds: readonly string[];
  existingOrders: readonly number[];
  /** Display names already on the vault list: a taken one is refused, and suggestions add ` N` or ` backup`. */
  existingDisplayNames?: readonly string[];
  groups?: readonly VaultGroup[];
  /** The folder lists the new vault joins, as this device sees them. Keep it stable between renders. */
  lists?: CreateVaultLists;
  initialDraft?: CreateVaultDraft | null;
  initialStep?: CreateVaultStepId | null;
  /** A phone: focus opens the keyboard, so only a step's empty field takes it. */
  focusOpensKeyboard?: boolean;
  /**
   * Enqueue create (list row + pipeline). Must throw synchronously to keep the
   * wizard open (import / duplicate id). Do not await Argon2 here.
   */
  onCreate: (result: CreateVaultResult, passwords: CreateVaultPasswords) => void;
  onClose: () => void;
  testImportPassword: CreateVaultService["testImportPackagePassword"];
  readImportPackageSettings: CreateVaultService["readImportPackageSettings"];
  /**
   * The app's copy of a failure (`desktopErrorI18nKey`, `mobileErrorI18nKey`):
   * what the field under a `.7z`'s password says when its test cannot tell.
   */
  errorKey: (error: unknown) => I18nKey;
  /** Ask core to stop the job `job` (`job_stop`). */
  stopJob: (job: string) => Promise<void>;
  /**
   * A data folder gone, found by a look into the chosen file or a `.7z`'s
   * password test. Neither marks its file or its password.
   */
  onDataFolderFailure?: (error: unknown) => void;
}

export function useCreateVaultWizard<
  TField extends CreateVaultFocusableField = CreateVaultFocusableField,
>({
  open,
  existingVaultIds,
  existingOrders,
  existingDisplayNames = [],
  groups = NO_VAULT_GROUPS,
  lists = NO_CREATE_VAULT_LISTS,
  initialDraft = null,
  initialStep = null,
  focusOpensKeyboard = false,
  onCreate,
  onClose,
  testImportPassword,
  readImportPackageSettings,
  errorKey,
  stopJob,
  onDataFolderFailure,
}: UseCreateVaultWizardOptions) {
  const [state, dispatch] = useReducer(
    createVaultWizardReducer,
    existingOrders,
    createVaultWizardInitialState,
  );

  const context = useMemo(
    () => ({
      existingDisplayNames,
      knownGroupIds: groups.map((group) => group.id),
      lists,
    }),
    [existingDisplayNames, groups, lists],
  );
  const view = useMemo(() => selectCreateVaultWizardView(state, context), [state, context]);

  const { displayName } = state.draft;
  const vaultText = useMemo(() => vaultPublicText({ displayName }), [displayName]);
  /** The `.7z`'s own password is judged as the vault's only once the test proved it is right. */
  const passwordProven =
    createVaultSetsPassword(state.draft) || state.draft.archivePasswordValidated;
  const passwordWeakness = usePasswordWeakness(
    (passwordProven && createVaultNewPassword(state.draft)) || "",
    vaultText,
  );
  /** The same password, whichever one the vault takes: what its Same as the .7z option warns about. */
  const archivePasswordWeakness = usePasswordWeakness(
    state.draft.archivePasswordValidated ? state.draft.archivePassword : "",
    vaultText,
  );
  /** When the footer notice appeared: the second half of a double click must not answer it. */
  const weaknessNoticeAt = useRef(0);
  /** When Next was pressed: Create takes its place on the last step, and that half must not create. */
  const nextAt = useRef(0);

  const fieldRefs = useRef<Partial<Record<CreateVaultFocusField, TField>>>({});
  const lastFocusByStep = useRef<Partial<Record<CreateVaultStepId, CreateVaultFocusField>>>({});
  const visitedSteps = useRef<Set<CreateVaultStepId>>(new Set());
  /** Focus chosen by a keyboard Next that advanced the step (null = no field needs input). */
  const pendingStepFocus = useRef<{
    step: CreateVaultStepId;
    field: CreateVaultFocusField | null;
  } | null>(null);
  const wasOpen = useRef(false);
  /** When true, first focus waits for the modal enter tween. */
  const deferFocusOnOpen = useRef(false);
  /** The core job of the `.7z` test in flight. An answer of any other test is dropped. */
  const passwordTestJob = useRef<string | null>(null);
  /** When the test in flight was sent; the step counts from here. */
  const [passwordTestStartedAt, setPasswordTestStartedAt] = useState<number | null>(null);
  const draftRef = useRef(state.draft);
  draftRef.current = state.draft;
  /** What a look or a test that answers later uses: the owner's, as of the last render. */
  const owner = {
    testImportPassword,
    readImportPackageSettings,
    errorKey,
    stopJob,
    onDataFolderFailure,
    existingDisplayNames,
  };
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const stopQuietly = useCallback((job: string) => {
    void ownerRef.current.stopJob(job).catch(() => undefined);
  }, []);
  /** A test nobody waits for any more must not keep the import lane. */
  const dropPasswordTest = useCallback(() => {
    const job = passwordTestJob.current;
    passwordTestJob.current = null;
    if (job) stopQuietly(job);
  }, [stopQuietly]);

  // Reset on the closed→open edge only: the vault list keeps refreshing while the
  // wizard is up, and reacting to those new arrays would wipe what the user typed.
  useEffect(() => {
    if (open && !wasOpen.current) {
      deferFocusOnOpen.current = true;
      dispatch({
        type: "opened",
        draft: initialDraft ?? createEmptyCreateVaultDraft(existingOrders),
        step: resolveCreateVaultOpenStep(initialDraft, initialStep),
      });
      fieldRefs.current = {};
      lastFocusByStep.current = {};
      visitedSteps.current = new Set();
      pendingStepFocus.current = null;
    }
    if (!open) {
      deferFocusOnOpen.current = false;
      if (wasOpen.current) dispatch({ type: "closed" });
    }
    wasOpen.current = open;
  }, [open, existingOrders, initialDraft, initialStep]);

  // Each choice is looked into once. Another choice, or a closed window, drops
  // the look: a folder's is a job to stop, while a `.zip` answers at once.
  useEffect(() => {
    const draft = draftRef.current;
    const path = draft.importFilePath;
    if (!state.open || !path || !importIsLookedInto(draft)) return;
    const folder = draft.importShape === "directory";
    const job = newJobId();
    let waiting = true;
    const settle = (action: CreateVaultWizardAction) => {
      if (!waiting) return;
      waiting = false;
      dispatch(action);
    };
    const classified = (found: ImportClassification) => {
      const { existingDisplayNames } = ownerRef.current;
      settle({ type: "importClassified", found, existingDisplayNames });
    };
    const failed = (error: unknown) => {
      if (waiting && shouldBumpDataFolderEpoch(error)) {
        waiting = false;
        ownerRef.current.onDataFolderFailure?.(error);
        return;
      }
      const code = isRpcError(error) ? error.code : null;
      if (code === VAULT_ERROR_CODES.FILE_TOO_NEW) {
        settle({ type: "importLookFailed", reason: "too_new" });
      } else if (folder) {
        classified(ORDINARY_FILES);
      } else {
        const rejected =
          code === VAULT_ERROR_CODES.IMPORT_ARCHIVE_INVALID && draft.importKind !== "backup";
        settle({ type: "importLookFailed", reason: rejected ? "rejected" : "failed" });
      }
    };
    ownerRef.current
      .readImportPackageSettings(
        { path, fileName: draft.importFileName, kind: draft.importKind, shape: draft.importShape },
        job,
      )
      .then(classified, failed);
    return () => {
      if (waiting && folder) stopQuietly(job);
      waiting = false;
    };
  }, [state.open, state.choice, stopQuietly]);

  /**
   * Test `password` on the chosen `.7z`. `quiet` is the test it gets as soon as
   * it is chosen, with no password: it says that the file has none, or why it
   * could not tell, and stays silent when the file asks for one.
   */
  const runPasswordTest = useCallback(
    async (password: string, quiet: boolean) => {
      dropPasswordTest();
      const job = newJobId();
      passwordTestJob.current = job;
      if (!quiet) {
        setPasswordTestStartedAt(Date.now());
        dispatch({ type: "importPasswordTestStarted" });
      }
      let found: ImportClassification | null = null;
      /** What the test threw instead of an answer. */
      let failure: { error: unknown } | null = null;
      try {
        found = await ownerRef.current.testImportPassword(
          password,
          draftRef.current.importFilePath,
          job,
        );
      } catch (error) {
        failure = { error };
      }
      if (passwordTestJob.current !== job) return;
      passwordTestJob.current = null;
      const { errorKey, onDataFolderFailure, existingDisplayNames } = ownerRef.current;
      // The data folder is gone: the Gate takes over, and the step stays as it was.
      const lost = failure !== null && shouldBumpDataFolderEpoch(failure.error);
      if (
        lost ||
        (failure && isJobStopped(failure.error)) ||
        (quiet && !found && !failure) ||
        // Edited while its test ran: the answer is not about the password there now.
        (!quiet && draftRef.current.archivePassword !== password)
      ) {
        dispatch({ type: "importPasswordTestStopped" });
        if (lost) onDataFolderFailure?.(failure?.error);
      } else if (found) {
        dispatch({ type: "importPasswordTestPassed", password, found, existingDisplayNames });
      } else {
        dispatch({
          type: "importPasswordTestFailed",
          error: failure ? archiveTestErrorMessage(failure.error, errorKey(failure.error)) : null,
        });
      }
    },
    [dropPasswordTest],
  );

  // A `.7z` is tried with no password as soon as it is chosen, so the Password
  // step asks for one only when the file has it.
  const unpacksSevenZip = importUnpacksSevenZip(state.draft);
  useEffect(() => {
    if (!state.open || !unpacksSevenZip) return;
    void runPasswordTest("", true);
    return () => {
      dropPasswordTest();
      dispatch({ type: "importPasswordTestStopped" });
    };
  }, [state.open, state.choice, unpacksSevenZip, runPasswordTest, dropPasswordTest]);

  const patchDraft = useCallback((patch: Partial<CreateVaultDraft>) => {
    dispatch({ type: "draftPatched", patch });
  }, []);

  const goToStep = useCallback((step: CreateVaultStepId) => {
    dispatch({ type: "stepSelected", step });
  }, []);

  const handleBack = useCallback(() => {
    dispatch({ type: "backRequested" });
  }, []);

  const handleNext = useCallback(() => {
    nextAt.current = Date.now();
    dispatch({ type: "nextRequested", context });
  }, [context]);

  const dismissFooterConfirm = useCallback(() => {
    dispatch({ type: "footerMessageDismissed" });
  }, []);

  const handleTestImportPassword = useCallback(() => {
    const draft = draftRef.current;
    if (!createVaultImportNeedsArchivePassword(draft)) return;
    void runPasswordTest(draft.archivePassword, false);
  }, [runPasswordTest]);

  /** Stop the `.7z` test in flight. Its own call ends it, with nothing marked or filled. */
  const stopTestImportPassword = useCallback(() => {
    if (passwordTestJob.current) stopQuietly(passwordTestJob.current);
  }, [stopQuietly]);

  const handleClose = useCallback(() => {
    dispatch({ type: "closed" });
    onClose();
  }, [onClose]);

  const handleCreate = useCallback((): void => {
    if (Date.now() - nextAt.current < ROW_ROLE_GUARD_MS) return;
    dispatch({ type: "submitRequested", context });
    // Decided from the draft, not from `view`: the render that produced `view`
    // predates this dispatch, so reading it would couple submit to render order.
    if (
      !canSubmitCreateVault(
        state.draft,
        context.existingDisplayNames,
        context.knownGroupIds,
        context.lists,
      )
    ) {
      return;
    }
    if (passwordWeakness !== null) {
      // The window closes on create, so a press without the notice only brings it up.
      if (!state.weaknessNoticeOpen) {
        weaknessNoticeAt.current = Date.now();
        dispatch({ type: "weaknessNoticeRequested" });
        return;
      }
      if (Date.now() - weaknessNoticeAt.current < ROW_ROLE_GUARD_MS) return;
    }
    void onCreate(
      buildCreateVaultResult(state.draft, existingVaultIds, groups),
      createVaultPasswords(state.draft),
    );
    handleClose();
  }, [
    state.draft,
    state.weaknessNoticeOpen,
    passwordWeakness,
    existingVaultIds,
    groups,
    context,
    onCreate,
    handleClose,
  ]);

  const requestClose = useCallback(() => {
    switch (resolveCreateVaultCloseIntent(state)) {
      case "dismiss-confirm":
        dispatch({ type: "footerMessageDismissed" });
        return;
      case "ask-confirm":
        dispatch({ type: "discardConfirmRequested" });
        return;
      case "close":
        handleClose();
    }
  }, [state, handleClose]);

  const handleDiscardAndClose = useCallback(() => {
    dispatch({ type: "draftDiscarded" });
    handleClose();
  }, [handleClose]);

  const onFieldFocus = useCallback(
    (field: CreateVaultFocusField) => {
      lastFocusByStep.current[state.currentStep] = field;
    },
    [state.currentStep],
  );

  const bindFieldRef = useCallback(
    (field: CreateVaultFocusField) => (node: TField | null) => {
      if (node) fieldRefs.current[field] = node;
      else delete fieldRefs.current[field];
    },
    [],
  );

  const focusField = useCallback((field: CreateVaultFocusField) => {
    const node = fieldRefs.current[field];
    node?.focus();
    if (shouldSelectCreateVaultFocusText(field)) node?.select?.();
  }, []);

  const onFieldSubmit = useCallback(
    (field: CreateVaultFocusField) => {
      if (
        field === "archivePassword" &&
        !state.draft.archivePasswordValidated &&
        isLifecyclePasswordPresent(state.draft.archivePassword)
      ) {
        // Its test comes before the next step. One that runs is left to end.
        if (!state.testingPassword) handleTestImportPassword();
        return;
      }
      const validate = (step: CreateVaultStepId) =>
        validateCreateVaultStep(
          step,
          state.draft,
          context.existingDisplayNames,
          context.knownGroupIds,
          context.lists,
        );
      const step = state.currentStep;
      const errors = validate(step);
      const target = resolveCreateVaultNextKeyField(step, field, errors);
      if (target) {
        focusField(target);
        return;
      }
      const nextStep = CREATE_VAULT_STEPS[CREATE_VAULT_STEPS.indexOf(step) + 1];
      if (errors.length === 0 && nextStep) {
        pendingStepFocus.current = {
          step: nextStep,
          field: firstInvalidCreateVaultField(nextStep, validate(nextStep)),
        };
      }
      dispatch({ type: "nextRequested", context });
    },
    [
      context,
      focusField,
      handleTestImportPassword,
      state.currentStep,
      state.draft,
      state.testingPassword,
    ],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const step = state.currentStep;
    const pending = pendingStepFocus.current;
    pendingStepFocus.current = null;
    const visited = visitedSteps.current.has(step);
    const draft = draftRef.current;
    let target: CreateVaultFocusField | null;
    if (pending?.step === step) target = pending.field;
    else if (focusOpensKeyboard) target = resolveCreateVaultKeyboardTarget(step, visited, draft);
    else {
      const last = lastFocusByStep.current[step];
      target = resolveCreateVaultFocusTarget(step, last, visited, draft);
    }
    visitedSteps.current.add(step);
    if (!target) return;

    const focusTarget = () => focusField(target);

    // Wait for the shared modal enter tween on first open; step changes focus ASAP.
    // `deferFocusOnOpen` is set in a useEffect that runs *after* this layout pass, so
    // also treat `!wasOpen` as the closed→open edge (and the follow-up after `opened`).
    const delay = deferFocusOnOpen.current || !wasOpen.current ? MODAL_OPEN_MS : 0;
    deferFocusOnOpen.current = false;
    if (delay <= 0) {
      return scheduleAnimationFrame(focusTarget);
    }
    let cancelFrame: (() => void) | undefined;
    const cancelTimeout = scheduleTimeout(() => {
      cancelFrame = scheduleAnimationFrame(focusTarget);
    }, delay);
    return () => {
      cancelTimeout();
      cancelFrame?.();
    };
  }, [focusField, focusOpensKeyboard, open, state.currentStep]);

  return {
    draft: state.draft,
    currentStep: state.currentStep,
    refusedCreates: state.refusedCreates,
    testingPassword: state.testingPassword,
    passwordTestStartedAt: state.testingPassword ? passwordTestStartedAt : null,
    discardConfirmOpen: state.discardConfirmOpen,
    /** What is wrong with the new password, `null` when nothing is or this draft sets none. */
    passwordWeakness,
    /** What is wrong with the `.7z`'s own password, once its test passed. */
    archivePasswordWeakness,
    /** The same line shows in the footer: from a press on Create until the next interaction. */
    footerWeaknessOpen: state.weaknessNoticeOpen && passwordWeakness !== null,
    ...view,
    patchDraft,
    goToStep,
    handleBack,
    handleNext,
    handleCreate,
    handleTestImportPassword,
    stopTestImportPassword,
    requestClose,
    handleDiscardAndClose,
    dismissFooterConfirm,
    stepFocus: { onFieldFocus, bindFieldRef, onFieldSubmit },
    groups,
  };
}
