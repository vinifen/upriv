/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SEVEN_ZIP,
  DEFAULT_VAULT_EXPORT_INCLUDE,
  JOB_ERROR_CODES,
  RpcError,
  type JobService,
  type VaultExportRequest,
  type VaultExportResult,
  type VaultRow,
  type VaultService,
} from "@upriv/shared";
import { useVaultExportJob, type VaultExportJobEvents } from "@upriv/shared/react";

const NOTES = { id: "notes", displayName: "Notes" } as VaultRow;
const REQUEST: VaultExportRequest = {
  format: "store_zip",
  sevenZip: DEFAULT_SEVEN_ZIP,
  include: DEFAULT_VAULT_EXPORT_INCLUDE,
};
const TARGET = {
  vaultId: "notes",
  displayName: "Notes",
  format: "store_zip",
  archiveUnencrypted: undefined,
};

function setup() {
  const exportToFolder = vi.fn<(...args: unknown[]) => Promise<VaultExportResult>>();
  const vaults = { exportToFolder } as unknown as VaultService;
  const jobs: JobService = {
    status: vi.fn(async () => null),
    stop: vi.fn(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  };
  const events: VaultExportJobEvents = {
    onExported: vi.fn(),
    onFailed: vi.fn(),
    onCancelled: vi.fn(),
    onStopRefused: vi.fn(),
  };
  const hook = renderHook(() => useVaultExportJob(vaults, jobs, events));
  const start = async () => {
    await act(async () => {
      expect(hook.result.current.start(NOTES, REQUEST, "/media/usb")).toBe(true);
    });
  };
  return { hook, exportToFolder, events, start };
}

describe("useVaultExportJob", () => {
  it("keeps why an export failed until the next one starts", async () => {
    const { hook, exportToFolder, events, start } = setup();
    const failed = new RpcError("export_space_short", "no room");
    exportToFolder.mockRejectedValueOnce(failed);
    await start();
    expect(events.onFailed).toHaveBeenCalledWith(failed, TARGET);
    expect(hook.result.current.job).toBeNull();
    expect(hook.result.current.failure).toEqual({ target: TARGET, error: failed });

    exportToFolder.mockReturnValueOnce(new Promise(() => {}));
    await start();
    expect(hook.result.current.job).toMatchObject(TARGET);
    expect(hook.result.current.failure).toBeNull();
  });

  it("drops the reason when asked, and a stop leaves none", async () => {
    const { hook, exportToFolder, events, start } = setup();
    exportToFolder.mockRejectedValueOnce(new RpcError("io_error", "io_error"));
    await start();
    act(() => hook.result.current.clearFailure());
    expect(hook.result.current.failure).toBeNull();

    exportToFolder.mockRejectedValueOnce(new RpcError(JOB_ERROR_CODES.STOPPED, "stopped"));
    await start();
    expect(events.onCancelled).toHaveBeenCalledWith(TARGET);
    expect(hook.result.current.failure).toBeNull();
  });
});
