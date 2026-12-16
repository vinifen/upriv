import { describe, expect, it } from "vitest";
import { parseDataFolderStatus } from "../status";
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
    });
    expect(
      parseDataFolderStatus({ state: "ok", content: "valid", details: null, class: "other" }),
    ).toEqual({
      state: "ok",
      content: "valid",
      details: null,
      class: null,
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
