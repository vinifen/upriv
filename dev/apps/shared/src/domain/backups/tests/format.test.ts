import { describe, expect, it } from "vitest";
import {
  BACKUP_NAME_MAX_CHARS,
  backupExportFilename,
  backupExportRowKey,
  backupNameMaxChars,
  fitBackupName,
  singleBackupExportStem,
} from "../format";

describe("singleBackupExportStem", () => {
  const unnamed = { stamp: "20260927151022", name: "", vaultId: "casis" };

  it("uses the backup name when named and the zip folder's valid id when unnamed", () => {
    expect(singleBackupExportStem({ ...unnamed, name: "Trip" }, "journal")).toBe("Trip-backup");
    expect(singleBackupExportStem(unnamed, "journal")).toBe("20260927151022-casis-backup");
  });

  it("falls back to the vault id when the zip folder's id is not one a vault may have", () => {
    for (const invalid of ["", "My Notes", "Notes", "con", ".notes", "a/b"]) {
      expect(singleBackupExportStem({ ...unnamed, vaultId: invalid }, "journal")).toBe(
        "20260927151022-journal-backup",
      );
    }
  });
});

describe("backupExportFilename", () => {
  const unnamed = { stamp: "20260927151022", name: "", vaultId: "casis" };
  const named = { ...unnamed, name: "Trip" };

  it("uses the backup name with -backup for a named backup and its stamp and id for an unnamed one", () => {
    expect(backupExportFilename([unnamed], "casis")).toBe("20260927151022-casis-backup.zip");
    expect(backupExportFilename([named], "casis")).toBe("Trip-backup.zip");
    expect(backupExportFilename([named], "casis", 2)).toBe("Trip-backup_2.zip");
  });

  it("names an unnamed backup after the id its zip holds, not the vault's", () => {
    expect(backupExportFilename([unnamed], "journal")).toBe("20260927151022-casis-backup.zip");
  });

  it("names a bundle of several for the vault", () => {
    expect(backupExportFilename([unnamed, named], "casis")).toBe("casis-backups.zip");
  });

  it("adds the number core takes when the name is in the folder", () => {
    expect(backupExportFilename([unnamed], "casis", 2)).toBe("20260927151022-casis-backup_2.zip");
    expect(backupExportFilename([unnamed, named], "casis", 3)).toBe("casis-backups_3.zip");
  });

  it("bases single vs bundle on keyCount when more than one key is sent", () => {
    expect(backupExportFilename([unnamed], "casis", 1, 2)).toBe("casis-backups.zip");
    expect(backupExportFilename([unnamed], "casis", 2, 2)).toBe("casis-backups_2.zip");
    expect(backupExportFilename([], "casis", 1, 1)).toBe("casis-backups.zip");
  });
});

describe("backupExportRowKey", () => {
  it("is the backup's own row for one, and no row for several", () => {
    expect(backupExportRowKey(["data/saves/a.zip"])).toBe("data/saves/a.zip");
    expect(backupExportRowKey(["data/rotating/a.zip", "data/rotating/b.zip"])).toBeNull();
  });
});

describe("fitBackupName", () => {
  const wide = { units: 1000, bytes: 1000 };

  it("takes what fits as it is", () => {
    expect(fitBackupName("Trip", "Trips", { units: 5, bytes: 5 })).toBe("Trips");
    expect(fitBackupName("Trip", "Tri", null)).toBe("Tri");
  });

  it("stops taking characters at the folder's room", () => {
    const room = { units: 4, bytes: 200 };
    expect(fitBackupName("Trip", "Trips", room)).toBe("Trip");
    expect(fitBackupName("Tri", "Trip to the sea", room)).toBe("Trip");
  });

  it("keeps the text around what was typed or pasted, and only as much of it as fits", () => {
    const room = { units: 8, bytes: 200 };
    expect(fitBackupName("ab", "a123456789b", room)).toBe("a123456b");
    expect(fitBackupName("abcd", "aXYZWVUd", { units: 6, bytes: 200 })).toBe("aXYZWd");
  });

  it("counts a character's bytes and UTF-16 units", () => {
    expect(fitBackupName("", "𠀀𠀀𠀀", { units: 100, bytes: 9 })).toBe("𠀀𠀀");
    expect(fitBackupName("", "𠀀𠀀𠀀", { units: 5, bytes: 100 })).toBe("𠀀𠀀");
    expect(fitBackupName("", "éé", { units: 100, bytes: 3 })).toBe("é");
  });

  it("shows an emoji as the _ the file name holds", () => {
    expect(fitBackupName("Trip ", "Trip 📷", wide)).toBe("Trip _");
    expect(fitBackupName("Trip", "Trip 👨\u200d👩\u200d👧", { units: 6, bytes: 200 })).toBe(
      "Trip _",
    );
  });

  it("holds at most BACKUP_NAME_MAX_CHARS characters", () => {
    const full = "é".repeat(BACKUP_NAME_MAX_CHARS);
    expect(fitBackupName(full, `${full}é`, wide)).toBe(full);
    expect(fitBackupName(full, `${full}é`, null)).toBe(full);
  });

  it("cuts a name that does not fit itself at its end", () => {
    expect(fitBackupName("Before the trip", "Before the trip!", { units: 6, bytes: 200 })).toBe(
      "Before",
    );
  });
});

describe("backupNameMaxChars", () => {
  it("is BACKUP_NAME_MAX_CHARS, or the room a folder's path leaves", () => {
    expect(backupNameMaxChars(null)).toBe(BACKUP_NAME_MAX_CHARS);
    expect(backupNameMaxChars({ units: 190, bytes: 227 })).toBe(BACKUP_NAME_MAX_CHARS);
    expect(backupNameMaxChars({ units: 12, bytes: 227 })).toBe(12);
    expect(backupNameMaxChars({ units: 0, bytes: 227 })).toBe(0);
  });
});
