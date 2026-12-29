import { beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({
  platform: { OS: "android", Version: 36 as number },
  ask: vi.fn<(initial: string | null) => Promise<{ granted: boolean; directoryUri?: string }>>(),
}));

vi.mock("react-native", () => ({ Platform: phone.platform }));
vi.mock("expo-file-system", () => ({
  StorageAccessFramework: { requestDirectoryPermissionsAsync: phone.ask },
}));

import { pickPhoneFolder } from "../pickPhoneFolder";

const PICKED = "content://com.android.externalstorage.documents/tree/primary%3ADownload";

describe("pickPhoneFolder", () => {
  beforeEach(() => {
    phone.platform.Version = 36;
    phone.ask.mockReset().mockResolvedValue({ granted: true, directoryUri: PICKED });
  });

  it("opens on the folder asked for, and answers the one picked", async () => {
    expect(await pickPhoneFolder(PICKED)).toBe(PICKED);
    expect(phone.ask).toHaveBeenCalledWith(PICKED);
  });

  it("lets a phone of Android 11 or newer choose where it opens", async () => {
    phone.platform.Version = 30;
    await pickPhoneFolder();
    await pickPhoneFolder("Documents/Upriv");
    expect(phone.ask.mock.calls).toEqual([[null], [null]]);
  });

  it("opens on the phone's storage where an older Android hides it", async () => {
    phone.platform.Version = 29;
    await pickPhoneFolder();
    expect(phone.ask).toHaveBeenCalledWith(
      "content://com.android.externalstorage.documents/document/primary%3A",
    );
    await pickPhoneFolder(PICKED);
    expect(phone.ask).toHaveBeenLastCalledWith(PICKED);
  });

  it("answers nothing when the person cancels", async () => {
    phone.ask.mockResolvedValue({ granted: false });
    expect(await pickPhoneFolder()).toBeNull();
  });
});
