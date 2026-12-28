import { beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({
  platform: { OS: "android", Version: 36 as number },
  pickFiles: vi.fn<(openingAt: string, multiple: boolean, copy: boolean) => Promise<unknown[]>>(),
}));

vi.mock("react-native", () => ({ Platform: phone.platform }));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => ({ pickFiles: phone.pickFiles }) }));

import { pickPhoneFiles } from "../pickPhoneFiles";

const NOTE = { uri: "content://documents/note", name: "note.txt", size: 4 };

describe("pickPhoneFiles", () => {
  beforeEach(() => {
    phone.platform.Version = 36;
    phone.pickFiles.mockReset().mockResolvedValue([NOTE]);
  });

  it("answers what was picked, and opens where a phone of Android 11 or newer chooses", async () => {
    expect(await pickPhoneFiles({ multiple: true, copy: false })).toEqual([NOTE]);
    expect(phone.pickFiles).toHaveBeenCalledWith("", true, false);
  });

  it("opens on the phone's storage where an older Android hides it", async () => {
    phone.platform.Version = 28;
    await pickPhoneFiles({ multiple: false, copy: true });
    expect(phone.pickFiles).toHaveBeenCalledWith(
      "content://com.android.externalstorage.documents/document/primary%3A",
      false,
      true,
    );
  });

  it("answers nothing when the person goes back", async () => {
    phone.pickFiles.mockResolvedValue([]);
    expect(await pickPhoneFiles({ multiple: true, copy: false })).toBeNull();
  });
});
