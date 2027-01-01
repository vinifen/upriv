import { describe, expect, it } from "vitest";
import { choiceLabel, choiceNameLabel, rowLabel, type ListTranslate } from "../labels";
import type { AppBackupChoice, DeviceGroup } from "../types";

const t: ListTranslate = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);

const GROUP: DeviceGroup<AppBackupChoice> = {
  system: "linux",
  order: [4, "default", 1, 2],
  rows: [
    { number: 1, name: "", path: "/mnt/a" },
    { number: 2, name: "Folder 4", path: "/mnt/b" },
    { number: 4, name: " ", path: "" },
  ],
  next_number: 5,
};

describe("rowLabel", () => {
  it("names a row by its place in its list only while it has no name", () => {
    expect(rowLabel(" ", 2, t)).toBe('folder_list.row.unnamed {"place":2}');
    expect(rowLabel("Folder 4", 2, t)).toBe("Folder 4");
  });
});

describe("the label of a choice where its list does not show", () => {
  const at = (place: number, path: string) =>
    `folder_list.row.unnamed_at ${JSON.stringify({ place, path })}`;

  it("names a folder with no name by its place and its path", () => {
    expect(choiceLabel(1, GROUP, t)).toBe(at(3, "/mnt/a"));
    const named = { kind: "row", number: 7, place: 2, name: "", path: "/mnt/c" } as const;
    expect(choiceNameLabel(named, t)).toBe(at(2, "/mnt/c"));
  });

  it("shows a phone's folder as the lists do, never its address", () => {
    const path = "content://com.android.externalstorage.documents/tree/1234-5678%3ACopies";
    const card = { kind: "row", number: 1, place: 1, name: "", path } as const;
    expect(choiceNameLabel(card, t)).toBe(at(1, "1234-5678/Copies"));
  });

  it("names any other choice by its name alone", () => {
    expect(choiceLabel(2, GROUP, t)).toBe("Folder 4");
    expect(choiceLabel("default", GROUP, t)).toBe("folder_list.choice.default");
    expect(choiceNameLabel({ kind: "fixed", choice: "inherit" }, t)).toBe(
      "folder_list.choice.inherit",
    );
  });

  it("leaves out a path that is not typed yet", () => {
    expect(choiceLabel(4, GROUP, t)).toBe('folder_list.row.unnamed {"place":1}');
  });
});
