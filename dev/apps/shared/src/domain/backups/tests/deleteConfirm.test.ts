import { describe, expect, it } from "vitest";
import { backupDeleteConfirmPhrase, matchesBackupDeleteConfirmation } from "../deleteConfirm";

describe("backupDeleteConfirmPhrase", () => {
  it("is the vault ID, an underscore, and the count, even for one backup", () => {
    expect(backupDeleteConfirmPhrase("notes", 1)).toBe("notes_1");
    expect(backupDeleteConfirmPhrase("notes", 3)).toBe("notes_3");
    expect(backupDeleteConfirmPhrase("notes2", 12)).toBe("notes2_12");
  });
});

describe("matchesBackupDeleteConfirmation", () => {
  it("accepts the phrase in either case, ignoring outer whitespace", () => {
    expect(matchesBackupDeleteConfirmation("notes_1", "notes", 1)).toBe(true);
    expect(matchesBackupDeleteConfirmation("  notes_3 ", "notes", 3)).toBe(true);
    expect(matchesBackupDeleteConfirmation("Notes_3", "notes", 3)).toBe(true);
  });

  it("rejects a wrong count, ID, or separator", () => {
    expect(matchesBackupDeleteConfirmation("notes_2", "notes", 3)).toBe(false);
    expect(matchesBackupDeleteConfirmation("notes", "notes", 1)).toBe(false);
    expect(matchesBackupDeleteConfirmation("notes 3", "notes", 3)).toBe(false);
    expect(matchesBackupDeleteConfirmation("other_3", "notes", 3)).toBe(false);
    expect(matchesBackupDeleteConfirmation("notes_0", "notes", 0)).toBe(false);
  });
});
