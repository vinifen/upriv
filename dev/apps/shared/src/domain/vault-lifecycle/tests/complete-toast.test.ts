import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import { emptyImportList } from "../../vault-create/importBlocked";
import {
  createdVaultText,
  pipelineCompleteText,
  unfinishedVaultsRemovedText,
} from "../completeToast";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

/** A create that left `walk` items out as the person chose, and `unread` files its copy could not read. */
const leftOut = (walk: number, unread = 0) => ({
  leftOut: walk,
  renamed: 0,
  unreadable: { ...emptyImportList(), count: unread },
  notReached: 0,
  stopped: false,
  removed: false,
});

describe("createdVaultText", () => {
  it("says a create is ready, and counts everything it left out", () => {
    expect(createdVaultText("Work", leftOut(0), t)).toBe("toast.pipeline_complete_create Work");
    expect(createdVaultText("Work", leftOut(0, 1), t)).toBe(
      "toast.pipeline_complete_create_left_out_one Work",
    );
    expect(createdVaultText("Work", leftOut(2, 1), t)).toBe(
      "toast.pipeline_complete_create_left_out Work 3",
    );
  });

  it("says a stopped create keeps what got in, and counts the files that did not", () => {
    expect(createdVaultText("Work", { ...leftOut(2), stopped: true }, t)).toBe(
      "toast.pipeline_complete_create_stopped Work",
    );
    expect(createdVaultText("Work", { ...leftOut(2, 1), notReached: 3, stopped: true }, t)).toBe(
      "toast.pipeline_complete_create_stopped Work toast.import_not_in 4",
    );
    expect(createdVaultText("Work", { ...leftOut(0, 1), stopped: true }, t)).toBe(
      "toast.pipeline_complete_create_stopped Work toast.import_not_in_one",
    );
  });

  it("says a stop that removed the new vault, because no file got in", () => {
    expect(createdVaultText("Work", { ...leftOut(1), stopped: true, removed: true }, t)).toBe(
      "toast.pipeline_complete_create_removed Work",
    );
  });

  it("ends with how many names core made portable", () => {
    expect(createdVaultText("Work", { ...leftOut(0), renamed: 1 }, t)).toBe(
      "toast.pipeline_complete_create_then Work toast.import_renamed_one",
    );
    expect(createdVaultText("Work", { ...leftOut(2), renamed: 3 }, t)).toBe(
      "toast.pipeline_complete_create_left_out Work 2 toast.import_renamed 3",
    );
    expect(createdVaultText("Work", { ...leftOut(0), renamed: 2, stopped: true }, t)).toBe(
      "toast.pipeline_complete_create_stopped Work toast.import_renamed 2",
    );
  });
});

describe("pipelineCompleteText", () => {
  it("says an open or a close ended", () => {
    expect(pipelineCompleteText("open", "Work", t)).toBe("toast.pipeline_complete_open Work");
    expect(pipelineCompleteText("close", "Work", t)).toBe("toast.pipeline_complete_close Work");
  });
});

describe("unfinishedVaultsRemovedText", () => {
  it("names the one unfinished vault the sweep removed, and counts several", () => {
    expect(unfinishedVaultsRemovedText(["Work"], t)).toBe(
      "toast.unfinished_vault_removed_one Work",
    );
    expect(unfinishedVaultsRemovedText(["Work", "Photos"], t)).toBe(
      "toast.unfinished_vault_removed 2",
    );
  });
});
