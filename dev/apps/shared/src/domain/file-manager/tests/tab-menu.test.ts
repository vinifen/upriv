import { describe, expect, it } from "vitest";
import { fileTabMenuAction, fileTabMenuItems, type FileTabMenuOptions } from "../tabMenu";

const clean: FileTabMenuOptions = { pending: false, dirty: false, dirtyCount: 0 };

const ids = (tabs: string[], options: Partial<FileTabMenuOptions> = {}) =>
  fileTabMenuItems(tabs, { ...clean, ...options }).map((item) => item.id);

describe("fileTabMenuItems", () => {
  it("offers close, close others, close all, rename, and delete", () => {
    expect(ids(["/a.md", "/b.md"])).toEqual([
      "close",
      "close_others",
      "close_all",
      "rename",
      "delete",
    ]);
  });

  it("keeps only delete under More options", () => {
    const waiting = fileTabMenuItems(["/a.md", "/b.md"], { ...clean, dirty: true, dirtyCount: 2 })
      .filter((item) => item.more)
      .map((item) => item.id);
    expect(waiting).toEqual(["delete"]);
  });

  it("hides the bulk close items when only one tab is open", () => {
    expect(ids(["/a.md"])).toEqual(["close", "rename", "delete"]);
  });

  it("hides rename and delete for a pending import", () => {
    expect(ids(["/a.md", "/b.md"], { pending: true })).toEqual([
      "close",
      "close_others",
      "close_all",
    ]);
  });

  it("puts Save first on an unsaved tab", () => {
    expect(ids(["/a.md"], { dirty: true, dirtyCount: 1 })).toEqual([
      "save",
      "close",
      "rename",
      "delete",
    ]);
  });

  it("offers Save all only while 2 or more files are unsaved", () => {
    expect(ids(["/a.md", "/b.md"], { dirty: true, dirtyCount: 2 }).slice(0, 3)).toEqual([
      "save",
      "save_all",
      "close",
    ]);
    // A clean tab still saves the others.
    expect(ids(["/a.md", "/b.md"], { dirtyCount: 2 })[0]).toBe("save_all");
    expect(ids(["/a.md", "/b.md"], { dirtyCount: 1 })).not.toContain("save_all");
  });
});

describe("fileTabMenuAction", () => {
  const tabs = ["/a.md", "/b.md", "/c.md"];

  it("maps close items to close requests", () => {
    expect(fileTabMenuAction(tabs, "/b.md", "close")).toEqual({
      type: "request_close_tab",
      path: "/b.md",
    });
    expect(fileTabMenuAction(tabs, "/b.md", "close_others")).toEqual({
      type: "request_close_tabs",
      paths: ["/a.md", "/c.md"],
    });
    expect(fileTabMenuAction(tabs, "/b.md", "close_all")).toEqual({
      type: "request_close_tabs",
      paths: tabs,
    });
  });

  it("maps rename to the explorer inline rename", () => {
    expect(fileTabMenuAction(tabs, "/b.md", "rename")).toEqual({
      type: "start_rename",
      path: "/b.md",
    });
  });
});
