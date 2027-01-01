/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_BACKUP_LIST,
  FOLDER_PATH_CHECK_DELAY_MS,
  NO_FOLDER_NAME,
  VAULT_BACKUP_LIST,
  type AppBackupChoice,
  type DeviceGroups,
  type FolderListService,
  type FolderStatus,
  type HereDevice,
  type VaultBackupChoice,
} from "@upriv/shared";
import { useFolderListUse } from "@upriv/shared/react";

const HERE: HereDevice = { id: "a".repeat(32), system: "linux" };
const service = {
  status: async (): Promise<FolderStatus> => ({
    state: "ok",
    details: null,
    foundAt: null,
    name: NO_FOLDER_NAME,
  }),
  session: async () => null,
} as unknown as FolderListService;

/** This device's list: a row for each path, in order, then the default folder. */
function list(...paths: string[]): DeviceGroups<AppBackupChoice> {
  return {
    [HERE.id]: {
      system: "linux",
      order: [...paths.map((_, index) => index + 1), "default"],
      next_number: paths.length + 1,
      rows: paths.map((path, index) => ({ number: index + 1, name: "", path })),
    },
  };
}

/** Lets the pause pass and every answer land. */
async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(FOLDER_PATH_CHECK_DELAY_MS);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useFolderListUse", () => {
  it("tells the saved folder in use from the one the draft leads to", async () => {
    const saved = list();
    const { result, rerender } = renderHook(
      ({ groups }) =>
        useFolderListUse({
          service,
          list: "backup_folder",
          here: HERE,
          vaultId: null,
          groups,
          saved,
          policy: APP_BACKUP_LIST,
        }),
      { initialProps: { groups: saved } },
    );
    await settle();
    expect(result.current).toMatchObject({ used: "default", leads: "default" });

    // A folder added first works, and nothing uses it before Save.
    rerender({ groups: list("/media/new") });
    await settle();
    expect(result.current).toMatchObject({ used: "default", leads: 1 });
  });

  it("checks one row's folder again and says how it is now", async () => {
    const answers = { "/media/a": "missing", "/media/b": "missing" } as Record<string, string>;
    const status = vi.fn(async (_list: string, path: string) => ({ state: answers[path] }));
    const saved = list("/media/a", "/media/b");
    const { result } = renderHook(() =>
      useFolderListUse({
        service: { status } as unknown as FolderListService,
        list: "backup_folder",
        here: HERE,
        vaultId: null,
        groups: saved,
        saved,
        policy: APP_BACKUP_LIST,
      }),
    );
    const states = () => saved[HERE.id]?.rows.map((row) => result.current.rowState(row));
    expect(states()).toEqual([null, null]);
    await settle();
    expect(states()).toEqual(["missing", "missing"]);
    expect(result.current.used).toBe("default");

    answers["/media/a"] = answers["/media/b"] = "ok";
    act(() => result.current.checkAgain("/media/a"));
    expect(states()).toEqual([null, "missing"]);
    await settle();
    expect(states()).toEqual(["ok", "missing"]);
    expect(result.current.used).toBe(1);
  });

  it("has no folder in use for a vault being created", async () => {
    const groups: DeviceGroups<VaultBackupChoice> = {};
    const { result } = renderHook(() =>
      useFolderListUse({
        service,
        list: "backup_folder",
        here: HERE,
        vaultId: null,
        groups,
        saved: groups,
        policy: VAULT_BACKUP_LIST,
        app: { groups: list(), policy: APP_BACKUP_LIST },
      }),
    );
    await settle();
    expect(result.current).toMatchObject({ used: null, leads: "inherit" });
  });
});
