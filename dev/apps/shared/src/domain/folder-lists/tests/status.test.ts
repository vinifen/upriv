import { describe, expect, it } from "vitest";
import { landedFolderShown, parseDataFolderStatus } from "../status";
import { dataFolderStatusLine, dataFolderVolumeWarning } from "../statusText";

describe("dataFolderStatus volume classification", () => {
  it("parses known folder volume classes and drops unknown values", () => {
    expect(
      parseDataFolderStatus({ state: "ok", content: "empty", details: null, class: "cloud" }),
    ).toEqual({
      state: "ok",
      content: "empty",
      details: null,
      class: "cloud",
      lands: null,
    });
    expect(
      parseDataFolderStatus({ state: "ok", content: "valid", details: null, class: "other" }),
    ).toEqual({
      state: "ok",
      content: "valid",
      details: null,
      class: null,
      lands: null,
    });
  });

  it("reads a .upriv that is not a folder as unrecognized, and a content it does not know as none", () => {
    expect(parseDataFolderStatus({ state: "ok", content: "unrecognized" }).content).toBe(
      "unrecognized",
    );
    expect(parseDataFolderStatus({ state: "ok", content: "deleting" }).content).toBe("deleting");
    expect(parseDataFolderStatus({ state: "deleting", content: null }).state).toBe("deleting");
    expect(
      dataFolderStatusLine({ state: "ok", content: "deleting", details: null }, (key) => key),
    ).toEqual({ tone: "problem", text: "folder_list.data_folder.deleting" });
    expect(parseDataFolderStatus({ state: "ok", content: "broken" }).content).toBeNull();
  });

  it("warns when an answering data folder is in a cloud-synced directory", () => {
    expect(
      dataFolderVolumeWarning({ state: "ok", content: "valid", details: null, class: "cloud" }),
    ).toBe("modal.data_folder.cloud_warning");
    expect(
      dataFolderVolumeWarning({ state: "ok", content: "valid", details: null, class: "local" }),
    ).toBeNull();
    expect(
      dataFolderVolumeWarning({ state: "missing", content: null, details: null, class: "cloud" }),
    ).toBeNull();
    expect(dataFolderVolumeWarning(null)).toBeNull();
  });
});

describe("where a choice of the data folder list lands", () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    params ? `${key} ${JSON.stringify(params)}` : key;
  const lands = (inside: string | null, newFolder = false, others = 0) => ({
    inside,
    newFolder,
    others,
  });

  it("reads the landing core answered, and none when it did not run", () => {
    const parsed = parseDataFolderStatus({
      state: "ok",
      content: "valid",
      lands: { inside: "Upriv", newFolder: false, others: 2 },
    });
    expect(parsed.lands).toEqual(lands("Upriv", false, 2));
    expect(parseDataFolderStatus({ state: "ok", lands: { inside: "" } }).lands).toEqual(
      lands(null),
    );
    expect(parseDataFolderStatus({ state: "missing" }).lands).toBeNull();
  });

  it("says what the folder holds, the Upriv folder it opens, and the other data folders there", () => {
    const line = (status: Parameters<typeof dataFolderStatusLine>[0]) =>
      dataFolderStatusLine(status, t).text;
    expect(
      line({
        state: "ok",
        content: "valid",
        details: { vaults: 1, sizeBytes: 0 },
        lands: lands("Upriv", false, 1),
      }),
    ).toBe(
      [
        "folder_list.data_folder.valid",
        `folder_list.data_folder.valid_details_one {"size":"0 B"}`,
        `folder_list.data_folder.in_child {"name":"Upriv"}`,
        "folder_list.data_folder.others_one",
      ].join(" · "),
    );
    expect(line({ state: "ok", content: "empty", details: null, lands: lands(null) })).toBe(
      "folder_list.data_folder.empty",
    );
    expect(line({ state: "ok", content: "empty", details: null, lands: lands("upriv") })).toBe(
      `folder_list.data_folder.empty_child {"name":"upriv"}`,
    );
    expect(
      line({ state: "ok", content: "empty", details: null, lands: lands(null, true, 3) }),
    ).toBe(
      `folder_list.data_folder.new_folder {"name":"Upriv"} · folder_list.data_folder.others {"count":3}`,
    );
  });

  it("shows the folder each choice opens", () => {
    expect(landedFolderShown("linux", null, "/home/me/Upriv", null)).toBe("/home/me/Upriv");
    expect(landedFolderShown("android", null, null, null)).toBe("Documents/Upriv");
    expect(landedFolderShown("linux", "/mnt/usb", null, lands("Upriv"))).toBe("/mnt/usb/Upriv");
    expect(landedFolderShown("windows", "E:\\", null, lands("Upriv"))).toBe("E:\\Upriv");
    expect(landedFolderShown("linux", "/mnt/usb", null, lands(null))).toBe("/mnt/usb");
    const download = "content://com.android.externalstorage.documents/tree/primary%3ADownload";
    expect(landedFolderShown("android", download, null, lands("Upriv"))).toBe("Download/Upriv");
    expect(landedFolderShown("android", download, null, null)).toBe("Download");
  });
});
