import { toByteArray } from "base64-js";
import { strFromU8, unzipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({
  native: null as { saveFile: ReturnType<typeof vi.fn> } | null,
}));

vi.mock("react-native", () => ({ Platform: { OS: "android", Version: 36 } }));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => phone.native }));

import { saveLogsZip } from "../saveLogsZip";

const LOGS = [
  { filename: "current-2.log", content: "second" },
  { filename: "1.log", content: "first" },
];

describe("saveLogsZip", () => {
  beforeEach(() => {
    phone.native = { saveFile: vi.fn().mockResolvedValue(true) };
  });

  it("offers one zip of the chosen files in Downloads", async () => {
    expect(await saveLogsZip(LOGS, "upriv-logs.zip")).toBe(true);
    const [openingAt, name, mimeType, base64] = phone.native?.saveFile.mock.calls[0] ?? [];
    expect([openingAt, name, mimeType]).toEqual([
      "content://com.android.externalstorage.documents/document/primary%3ADownload",
      "upriv-logs.zip",
      "application/zip",
    ]);
    const files = unzipSync(toByteArray(base64));
    expect(
      Object.entries(files).map(([filename, data]) => ({ filename, content: strFromU8(data) })),
    ).toEqual(LOGS);
  });

  it("says when the person went back", async () => {
    phone.native?.saveFile.mockResolvedValue(false);
    expect(await saveLogsZip(LOGS, "upriv-logs.zip")).toBe(false);
  });

  it("fails where no save screen exists", async () => {
    phone.native = null;
    await expect(saveLogsZip(LOGS, "upriv-logs.zip")).rejects.toThrow();
  });
});
