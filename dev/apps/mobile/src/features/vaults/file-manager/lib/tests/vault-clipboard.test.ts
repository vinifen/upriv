import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clipboard } from "react-native";
import { RpcError } from "@upriv/shared";
import { createAsyncVaultFileSystemService } from "@upriv/shared/testing";
import { copyFromVault } from "../vaultClipboard";

vi.mock("react-native", () => ({ Clipboard: { setString: vi.fn() } }));

const setString = vi.mocked(Clipboard.setString);
const marked = vi.fn<(vaultId: string, text: string) => Promise<void>>();
const fs = { copyText: marked };

beforeEach(() => {
  marked.mockReset().mockResolvedValue(undefined);
  setString.mockReset();
});

describe("copyFromVault", () => {
  it("copies through core, marked", async () => {
    await copyFromVault(fs, "notes", "secret");
    expect(marked).toHaveBeenCalledWith("notes", "secret");
    expect(setString).not.toHaveBeenCalled();
  });

  it("lets React Native copy, unmarked, only where core has no clipboard", async () => {
    marked.mockRejectedValueOnce(new RpcError("clipboard_unavailable", "none"));
    await copyFromVault(fs, "notes", "secret");
    expect(setString).toHaveBeenCalledWith("secret");
  });

  it("fails any other way with nothing copied", async () => {
    marked.mockRejectedValueOnce(new RpcError("io_error", "the clipboard took no copy"));
    await expect(copyFromVault(fs, "notes", "secret")).rejects.toBeInstanceOf(RpcError);
    expect(setString).not.toHaveBeenCalled();
  });

  it("copies the plain way with the mocks of Expo Go", async () => {
    await copyFromVault(createAsyncVaultFileSystemService(), "notes", "secret");
    expect(setString).toHaveBeenCalledWith("secret");
  });
});
