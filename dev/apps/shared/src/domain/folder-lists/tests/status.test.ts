import { describe, expect, it } from "vitest";
import {
  NO_FOLDER_NAME,
  landedFolderShown,
  parseDataFolderStatus,
  parseFolderStatus,
  type FolderStatus,
  type FolderStatusDetails,
} from "../status";
import type { AttachAnswer } from "../attach";
import {
  attachMessage,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  folderStatusLine,
  rowProblemText,
  switchMessage,
  switchesMessage,
} from "../statusText";
import { isAway, parseSwitch, type FolderSwitch } from "../switches";

describe("rowProblemText", () => {
  it("names the folder Upriv makes for the list a row is inside of", () => {
    const t = (key: string, params?: Record<string, unknown>) => `${key}|${String(params?.name)}`;
    const key = "folder_list.problem.inside_upriv_folder";
    expect(rowProblemText("inside_upriv_folder", "backup_folder", t)).toBe(`${key}|upriv-backups`);
    expect(rowProblemText("inside_upriv_folder", "unlocked_folder", t)).toBe(
      `${key}|upriv-unlocked`,
    );
  });
});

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
      foundAt: null,
      name: NO_FOLDER_NAME,
    });
    expect(
      parseDataFolderStatus({ state: "ok", content: "valid", details: null, class: "other" }),
    ).toEqual({
      state: "ok",
      content: "valid",
      details: null,
      class: null,
      lands: null,
      foundAt: null,
      name: NO_FOLDER_NAME,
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

const t = (key: string, params?: Record<string, string | number>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

describe("where a choice of the data folder list lands", () => {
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
      line({ state: "ok", content: "empty", details: null, lands: lands("Upriv", true, 3) }),
    ).toBe(
      `folder_list.data_folder.new_folder {"name":"Upriv"} · folder_list.data_folder.others {"count":3}`,
    );
    expect(line({ state: "ok", content: "empty", details: null, lands: lands(null, true) })).toBe(
      "folder_list.data_folder.new_folder_here",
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

describe("the status of a backup or unlocked folder row", () => {
  const details = {
    freeBytes: null,
    zips: 1,
    zipBytes: 0,
    nextZipBytes: null,
    openVaults: [],
    plainLeft: 0,
    noEncryptedFolder: false,
    cloud: true,
  };
  const answered = (said: FolderStatusDetails): FolderStatus => ({
    state: "ok",
    foundAt: null,
    details: said,
    name: NO_FOLDER_NAME,
  });

  it("reads what the folder says of its name", () => {
    const name = { text: "Black SSD", locked: null, suggested: null };
    expect(parseFolderStatus({ state: "ok", name })?.name).toEqual(name);
    const away = { text: null, locked: "away", suggested: null };
    expect(parseFolderStatus({ state: "missing", name: away })?.name).toEqual(away);
    // Nothing of it, or a lock this Upriv does not know: a folder with no name yet.
    expect(parseFolderStatus({ state: "ok" })?.name).toEqual(NO_FOLDER_NAME);
    expect(parseFolderStatus({ state: "ok", name: { text: 3, locked: "x" } })?.name).toEqual(
      NO_FOLDER_NAME,
    );
  });

  it("says where a folder was found once its drive changed its letter", () => {
    const status = parseFolderStatus({ state: "ok", details: null, foundAt: "F:\\Backups" });
    expect(folderStatusLine(status, "backup_folder", t)).toEqual({
      tone: "ok",
      text: `folder_list.details.found_at ${JSON.stringify({ path: "F:\\Backups" })}`,
    });
  });

  it("says a backup in a cloud folder still has to upload", () => {
    const line = folderStatusLine(answered(details), "backup_folder", t);
    expect(line.text).toContain("folder_list.details.cloud");
    const local = { ...details, cloud: false };
    expect(folderStatusLine(answered(local), "backup_folder", t).text).not.toContain(
      "folder_list.details.cloud",
    );
  });

  it("tells a folder that is away from one that answers and cannot be used", () => {
    expect(
      ["missing", "upriv_folder_gone", "not_responding"].map((s) => isAway(s as "ok")),
    ).toEqual([true, true, true]);
    expect(isAway("no_room")).toBe(false);
  });
});

describe("the toast of a folder switch", () => {
  const usb = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" } as const;
  const byDefault = { kind: "fixed", choice: "default" } as const;
  const away: FolderSwitch = {
    list: "backup_folder",
    to: byDefault,
    skipped: { choice: usb, reason: "missing" },
  };

  it("reads the switch core answers, and nothing from anything else", () => {
    expect(
      parseSwitch({
        list: "backup_folder",
        vault: "notes",
        to: usb,
        skipped: null,
        foundAt: "/media/me/USB2",
      }),
    ).toEqual({
      list: "backup_folder",
      vault: "notes",
      to: usb,
      skipped: null,
      foundAt: "/media/me/USB2",
    });
    expect(parseSwitch({ list: "elsewhere", to: usb })).toBeNull();
    expect(parseSwitch({ list: "backup_folder" })).toBeNull();
    expect(parseSwitch(null)).toBeNull();
  });

  it("says where the backup went and why the first folder did not take it", () => {
    expect(switchMessage(away, t, "Notes")).toBe(
      `folder_list.switch.backup_folder_away ${JSON.stringify({
        vaults: "Notes",
        folder: "folder_list.choice.default",
        first: "USB",
        reason: "folder_list.status.missing",
      })}`,
    );
  });

  it("names a folder with no name by its place in the list and its path", () => {
    const to = { kind: "row", number: 5, place: 2, name: "", path: "/mnt/b" } as const;
    const label = `folder_list.row.unnamed_at ${JSON.stringify({ place: 2, path: "/mnt/b" })}`;
    expect(switchMessage({ ...away, to }, t, "Notes")).toContain(JSON.stringify(label));
  });

  it("says the first folder is in use again, and where it was found", () => {
    const back: FolderSwitch = { ...away, to: usb, skipped: null, foundAt: "/media/me/USB2" };
    expect(switchMessage(back, t, "Notes")).toBe(
      `folder_list.switch.backup_folder_back ${JSON.stringify({ vaults: "Notes", folder: "USB" })} ` +
        `folder_list.switch.found_at ${JSON.stringify({ folder: "USB", path: "/media/me/USB2" })}`,
    );
  });

  it("says why a vault got no unlocked folder, and nothing where a window asks", () => {
    const said = (answer: AttachAnswer) => attachMessage(answer, t, "Notes");
    const name = JSON.stringify({ name: "Notes" });
    for (const outcome of ["unset", "driver_missing", "failed"] as const) {
      expect(said({ outcome })).toBe(`unlocked_folder.none.${outcome} ${name}`);
    }
    expect(said({ outcome: "unavailable", path: "/x", reason: "missing" })).toBe(
      `unlocked_folder.none.unavailable ${name} folder_list.status.missing.`,
    );
    expect(said({ outcome: "off" })).toBeNull();
    expect(said({ outcome: "needs_confirmation", path: "/x", class: null })).toBeNull();
  });

  it("tells of a mounted folder only when it is another one than last time", () => {
    const mounted = { outcome: "mounted", path: "/x", switched: null } as const;
    expect(attachMessage(mounted, t, "Notes")).toBeNull();
    expect(attachMessage({ ...mounted, switched: away }, t, "Notes")).toBe(
      switchMessage(away, t, "Notes"),
    );
  });

  it("puts vaults whose folder changed the same way in one sentence", () => {
    const back: FolderSwitch = { ...away, to: usb, skipped: null };
    const message = switchesMessage(
      [
        { ...away, vault: "notes" },
        { ...back, vault: "work" },
        { ...away, vault: "photos" },
      ],
      t,
      (id) => id.toUpperCase(),
    );
    expect(message).toContain('"vaults":"NOTES, PHOTOS"');
    expect(message).toContain('"vaults":"WORK"');
    expect(message?.match(/backup_folder_away/g)).toHaveLength(1);
    expect(switchesMessage([], t)).toBeNull();
  });
});
