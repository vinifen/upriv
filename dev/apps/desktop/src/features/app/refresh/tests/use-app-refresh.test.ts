/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultGroup, VaultList } from "@upriv/shared";
import { useAppRefresh } from "../hooks/useAppRefresh";

const listVaults = vi.fn<() => Promise<VaultList>>();
const listGroups = vi.fn<() => Promise<VaultGroup[]>>();
const settings = vi.hoisted(() => ({
  reloadSettings: vi.fn(async () => undefined),
  dataFolderEpoch: 0,
}));

vi.mock("@/platform/services", () => ({
  useVaultService: () => ({ listVaults }),
  useVaultGroupService: () => ({ list: listGroups }),
}));
vi.mock("@/features/app/settings", () => ({ useAppSettingsContext: () => settings }));

const LIST = {
  vaults: [{ id: "notes" }],
  takenNames: [],
  lettersLost: false,
} as unknown as VaultList;
const GROUPS: VaultGroup[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup() {
  const applyVaultList = vi.fn();
  const applyGroups = vi.fn();
  const onGroupsError = vi.fn();
  const onError = vi.fn();
  const hook = renderHook(() =>
    useAppRefresh({ applyVaultList, applyGroups, onGroupsError, onError }),
  );
  return { ...hook, applyVaultList, applyGroups, onGroupsError, onError };
}

afterEach(() => {
  vi.useRealTimers();
  listVaults.mockReset();
  listGroups.mockReset();
  settings.reloadSettings.mockClear();
  settings.dataFolderEpoch = 0;
});

describe("useAppRefresh", () => {
  it("reloads settings, vaults, and groups, and applies both", async () => {
    listVaults.mockResolvedValue(LIST);
    listGroups.mockResolvedValue(GROUPS);
    const { result, applyVaultList, applyGroups, onError } = setup();

    await act(() => result.current.refresh());
    expect(settings.reloadSettings).toHaveBeenCalledOnce();
    expect(applyVaultList).toHaveBeenCalledWith(LIST, expect.any(Number));
    expect(applyGroups).toHaveBeenCalledWith(GROUPS);
    expect(onError).not.toHaveBeenCalled();
  });

  it("runs one refresh at a time and spins until it settles", async () => {
    vi.useFakeTimers();
    const vaults = deferred<VaultList>();
    listVaults.mockReturnValue(vaults.promise);
    listGroups.mockResolvedValue(GROUPS);
    const { result, applyVaultList } = setup();

    let first!: Promise<void>;
    act(() => {
      first = result.current.refresh();
      void result.current.refresh();
    });
    expect(listVaults).toHaveBeenCalledOnce();
    expect(result.current.isRefreshing).toBe(true);
    // A slow folder keeps the spinner past its minimum turn.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(result.current.isRefreshing).toBe(true);

    await act(async () => {
      vaults.resolve(LIST);
      await first;
    });
    expect(result.current.isRefreshing).toBe(false);
    expect(applyVaultList).toHaveBeenCalledOnce();
  });

  it("reports a failure once, and applies nothing", async () => {
    const gone = new Error("data_folder_not_found");
    listVaults.mockRejectedValue(gone);
    listGroups.mockRejectedValue(new Error("data_folder_not_found again"));
    const { result, applyVaultList, applyGroups, onGroupsError, onError } = setup();

    await act(() => result.current.refresh());
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(gone);
    expect(applyVaultList).not.toHaveBeenCalled();
    expect(applyGroups).not.toHaveBeenCalled();
    expect(onGroupsError).not.toHaveBeenCalled();
  });

  it("applies the vault list when only the groups fail", async () => {
    const tooNew = new Error("file_too_new");
    listVaults.mockResolvedValue(LIST);
    listGroups.mockRejectedValue(tooNew);
    const { result, applyVaultList, applyGroups, onGroupsError, onError } = setup();

    await act(() => result.current.refresh());
    expect(applyVaultList).toHaveBeenCalledWith(LIST, expect.any(Number));
    expect(applyGroups).not.toHaveBeenCalled();
    expect(onGroupsError).toHaveBeenCalledWith(tooNew);
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops a refresh that outlives a data folder change", async () => {
    const vaults = deferred<VaultList>();
    listVaults.mockReturnValue(vaults.promise);
    listGroups.mockResolvedValue(GROUPS);
    const { result, rerender, applyVaultList, applyGroups, onError } = setup();

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    settings.dataFolderEpoch = 1;
    rerender();
    await act(async () => {
      vaults.reject(new Error("data_folder_not_found"));
      await pending;
    });
    expect(applyVaultList).not.toHaveBeenCalled();
    expect(applyGroups).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("syncs open vaults before listing and still refreshes if vault sync rejects", async () => {
    const order: string[] = [];
    const syncOpenVaults = vi.fn(async () => {
      order.push("sync");
    });
    listVaults.mockImplementation(async () => {
      order.push("list");
      return LIST;
    });
    listGroups.mockResolvedValue(GROUPS);
    const applyVaultList = vi.fn();
    const applyGroups = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() =>
      useAppRefresh({
        syncOpenVaults,
        applyVaultList,
        applyGroups,
        onGroupsError: vi.fn(),
        onError,
      }),
    );

    await act(() => result.current.refresh());
    expect(order).toEqual(["sync", "list"]);
    expect(applyVaultList).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();

    syncOpenVaults.mockRejectedValueOnce(new Error("sync_failed"));
    await act(() => result.current.refresh());
    expect(applyVaultList).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });
});
