/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type Ref } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDefaultAppSettings,
  createEmptyCreateVaultDraft,
  ROW_ROLE_GUARD_MS,
  type CreateVaultDraft,
  type CreateVaultStepId,
} from "@upriv/shared";
import { CreateVaultModal } from "../CreateVaultModal";

const settings = createDefaultAppSettings();
const createVaultService = {};
const jobService = {};
const deviceService = {
  info: async () => ({ id: "a".repeat(32), system: "linux" }),
};
const dataFolderService = {
  resolve: async () => ({ status: "found", rootPath: "/data/Upriv" }),
};

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/features/app/settings", () => ({
  useAppSettingsContext: () => ({
    settings,
    showHiddenVaultsSession: false,
    reportDataFolderIntegrityFailure: () => undefined,
  }),
}));
vi.mock("@/platform/services", () => ({
  useCreateVaultService: () => createVaultService,
  useJobService: () => jobService,
  useDeviceService: () => deviceService,
  useDataFolderService: () => dataFolderService,
}));
vi.mock("../createVaultSteps", () => ({
  renderCreateVaultStep: (_step: string, { problemRef }: { problemRef: Ref<HTMLDivElement> }) =>
    createElement("div", { ref: problemRef }),
  invalidateImportPicks: () => undefined,
}));

const NOTICE = "password_weakness.common";
const CREATE = "vault.create.action.create";
const CONFIRM = "vault.create.action.confirm";

async function openWizard(
  password: string,
  initialStep: CreateVaultStepId = "settings",
  overrides: Partial<CreateVaultDraft> = {},
) {
  const onCreate = vi.fn();
  render(
    createElement(CreateVaultModal, {
      open: true,
      takenNames: [],
      existingOrders: [],
      initialDraft: {
        ...createEmptyCreateVaultDraft([]),
        source: "scratch",
        displayName: "Lighthouse Ledger",
        password,
        passwordConfirm: password,
        ...overrides,
      },
      initialStep,
      onClose: () => undefined,
      onCreate,
    }),
  );
  await act(async () => {});
  return onCreate;
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CreateVaultModal footer", () => {
  it("shows why a password is weak on the first press and creates on the next", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const onCreate = await openWizard("password1");
    expect(screen.queryByText(NOTICE)).toBeNull();

    fireEvent.click(screen.getByText(CREATE));
    expect(screen.getByText(NOTICE)).toBeTruthy();
    expect(screen.queryByText(CREATE)).toBeNull();
    expect(onCreate).not.toHaveBeenCalled();

    now.mockReturnValue(10_000 + ROW_ROLE_GUARD_MS);
    fireEvent.click(screen.getByText(CONFIRM));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("takes the notice down on Back", async () => {
    const onCreate = await openWizard("password1");
    fireEvent.click(screen.getByText(CREATE));
    fireEvent.click(screen.getByText("vault.create.action.back"));
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("takes the notice down on a press anywhere in the step", async () => {
    await openWizard("password1");
    fireEvent.click(screen.getByText(CREATE));
    const stepBody = document.querySelector(".overflow-y-auto");
    if (!stepBody) throw new Error("expected the step's body");
    fireEvent.pointerDown(stepBody);
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(screen.queryByText(CONFIRM)).toBeNull();
    expect(screen.getByText(CREATE)).toBeTruthy();
  });

  it.each(["the-quiet-river-behind-us", "the quiet river behind us", "the-quiet-river-behind-us "])(
    "creates on the first press with %j: a space is no weakness",
    async (password) => {
      const onCreate = await openWizard(password);
      fireEvent.click(screen.getByText(CREATE));
      expect(onCreate).toHaveBeenCalledTimes(1);
    },
  );

  it("creates from any step once source, name, and password are done", async () => {
    const onCreate = await openWizard("the quiet river behind us", "source");
    fireEvent.click(screen.getByText(CREATE));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("goes to the problem on every press that finds one", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const onCreate = await openWizard("the quiet river behind us", "source", {
      groupMode: "existing",
      groupId: "gone",
    });
    for (const presses of [1, 2]) {
      fireEvent.click(screen.getByText(CREATE));
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(presses));
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "end", behavior: "smooth" });
    }
    // Only the last step has no Next.
    expect(screen.queryByText("vault.create.action.next")).toBeNull();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("shows Back on every step after Source", async () => {
    await openWizard("", "source");
    expect(screen.queryByText("vault.create.action.back")).toBeNull();
    fireEvent.click(screen.getByText("vault.create.action.next"));
    fireEvent.click(screen.getByText("vault.create.action.back"));
    expect(screen.queryByText("vault.create.action.back")).toBeNull();
  });

  it("marks the step on screen in the step bar", async () => {
    await openWizard("", "source");
    const current = () => screen.getByRole("button", { current: "step" }).textContent;
    expect(current()).toContain("vault.create.step.source");
    fireEvent.click(screen.getByText("vault.create.action.next"));
    expect(current()).toContain("vault.create.step.name");
  });

  it("keeps Create off without a password, and names Settings on the step before it", async () => {
    await openWizard("", "password");
    const create = screen.getByText(CREATE).closest("button");
    expect(create?.disabled).toBe(true);
    expect(screen.queryByText("vault.create.action.next")).toBeNull();
    // The step bar and the button that leads there.
    expect(screen.getAllByText("vault.create.step.settings")).toHaveLength(2);
  });
});
