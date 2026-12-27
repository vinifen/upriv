import { describe, expect, it } from "vitest";
import type { I18nParams } from "../../../i18n/types";
import { parseCreateEnding } from "../../vault-create/importBlocked";
import {
  createdVaultText,
  createdVaultToastMs,
  pipelineCompleteText,
  unfinishedVaultsRemovedText,
} from "../completeToast";

const t = (key: string, params?: I18nParams) =>
  params ? `${key} ${Object.values(params).join(" ")}` : key;

/** A create that left `asked` items out as the person chose, and `unread` files its copy could not read. */
const leftOut = (asked: number, unread = 0) =>
  parseCreateEnding({ leftOut: asked, unreadable: { count: unread } });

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

  it("says how many files changed while they were read", () => {
    expect(createdVaultText("Work", { ...leftOut(0), changed: 1 }, t)).toBe(
      "toast.pipeline_complete_create_then Work toast.import_changed_one",
    );
    expect(createdVaultText("Work", { ...leftOut(1), renamed: 1, changed: 2 }, t)).toBe(
      "toast.pipeline_complete_create_left_out_one Work toast.import_renamed_one toast.import_changed 2",
    );
  });

  it("says what a copied vault came short of: damaged parts, and backups left out", () => {
    const copied = (partsDamaged: number, backupsLeftOut: number) =>
      createdVaultText("Work", parseCreateEnding({ partsDamaged, backupsLeftOut }), t);
    expect(copied(0, 0)).toBe("toast.pipeline_complete_create Work");
    expect(copied(1, 0)).toBe(
      "toast.pipeline_complete_create_then Work toast.import_parts_damaged_one",
    );
    expect(copied(0, 1)).toBe(
      "toast.pipeline_complete_create_then Work toast.import_backups_left_out_one",
    );
    expect(copied(4, 2)).toBe(
      "toast.pipeline_complete_create_then Work toast.import_parts_damaged 4 toast.import_backups_left_out 2",
    );
  });
});

describe("createdVaultToastMs", () => {
  it("keeps a stop, a copy that came short, and what to know of the files longer", () => {
    expect(createdVaultToastMs(leftOut(2, 1))).toBeUndefined();
    const noted = [{ partsDamaged: 1 }, { backupsLeftOut: 1 }, { renamed: 1 }, { changed: 1 }];
    for (const more of [{ stopped: true }, ...noted]) {
      expect(createdVaultToastMs(parseCreateEnding(more))).toBe(8000);
    }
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
