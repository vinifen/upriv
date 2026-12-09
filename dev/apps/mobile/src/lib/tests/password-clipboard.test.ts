import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clipboard } from "react-native";
import { RpcError } from "@upriv/shared";
import { copySensitivePassword } from "../passwordClipboard";

vi.mock("react-native", () => ({ Clipboard: { setString: vi.fn() } }));

const setString = vi.mocked(Clipboard.setString);
const copyPassword = vi.fn<(text: string) => Promise<void>>();
const clipboard = { copyPassword };

beforeEach(() => {
  copyPassword.mockReset().mockResolvedValue(undefined);
  setString.mockReset();
});

describe("copySensitivePassword", () => {
  it("copies through core, marked sensitive", async () => {
    await copySensitivePassword(clipboard, "secret");
    expect(copyPassword).toHaveBeenCalledWith("secret");
    expect(setString).not.toHaveBeenCalled();
  });

  it("falls back to React Native clipboard only on clipboard_unavailable", async () => {
    copyPassword.mockRejectedValueOnce(new RpcError("clipboard_unavailable", "none"));
    await copySensitivePassword(clipboard, "secret");
    expect(setString).toHaveBeenCalledWith("secret");
  });

  it("fails any other way with nothing copied", async () => {
    copyPassword.mockRejectedValueOnce(new RpcError("io_error", "clipboard busy"));
    await expect(copySensitivePassword(clipboard, "secret")).rejects.toBeInstanceOf(RpcError);
    expect(setString).not.toHaveBeenCalled();
  });

  it("uses React Native clipboard when rendered without services", async () => {
    await copySensitivePassword(null, "secret");
    expect(setString).toHaveBeenCalledWith("secret");
  });
});
