import { describe, expect, it } from "vitest";
import { withFolderConfirm, withoutFolderConfirm, type FolderConfirm } from "../folderConfirms";

const asking = (vaultId: string, path = `/drive/${vaultId}`): FolderConfirm => ({
  vaultId,
  path,
  folderClass: null,
  plain: true,
});

describe("folder confirms", () => {
  it("keeps the question on screen when a second vault asks", () => {
    const waiting = withFolderConfirm(withFolderConfirm([], asking("notes")), asking("work"));
    expect(waiting.map((confirm) => confirm.vaultId)).toEqual(["notes", "work"]);
    expect(withoutFolderConfirm(waiting, "notes")).toEqual([asking("work")]);
  });

  it("asks once for a vault, about its latest folder", () => {
    const waiting = withFolderConfirm([asking("notes"), asking("work")], asking("notes", "/other"));
    expect(waiting).toEqual([asking("notes", "/other"), asking("work")]);
  });

  it("changes nothing for a vault that did not ask", () => {
    const waiting = [asking("notes")];
    expect(withoutFolderConfirm(waiting, "work")).toBe(waiting);
  });
});
