import { describe, expect, it } from "vitest";
import {
  dataFolderNoticeOffer,
  dataFolderNoticeText,
  dataFolderSwitchMessage,
  lastDataFolder,
  sessionsEndedMessage,
} from "../change";
import type { DataFolderSwitch } from "../types";

const t = (key: string, params?: Record<string, string | number>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const USB = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" } as const;
const BLACK = { kind: "row", number: 2, place: 2, name: "Black", path: "/mnt/Black" } as const;

const OPENED: DataFolderSwitch = {
  list: "data_folder",
  to: USB,
  skipped: null,
  last: BLACK,
};

describe("the notice of another data folder", () => {
  it("names the one open now and the one used last time, which can be opened", () => {
    expect(lastDataFolder(OPENED)).toEqual(BLACK);
    expect(dataFolderSwitchMessage(OPENED, t)).toBe(
      'folder_list.switch.data_folder_opened {"vaults":"","folder":"USB"} ' +
        'folder_list.switch.data_folder_last {"last":"Black"}',
    );
  });

  it("offers no way back to the last one when it is the one that did not answer", () => {
    const away: DataFolderSwitch = {
      ...OPENED,
      to: { kind: "fixed", choice: "default" },
      skipped: { choice: BLACK, reason: "missing" },
    };
    expect(lastDataFolder(away)).toBeNull();
    const message = dataFolderSwitchMessage(away, t);
    expect(message).toMatch(/^folder_list\.switch\.data_folder_away /);
    expect(message).not.toContain("data_folder_last");
  });

  it("still names the last one when another above it did not answer", () => {
    const change: DataFolderSwitch = {
      ...OPENED,
      to: { kind: "fixed", choice: "default" },
      skipped: { choice: USB, reason: "missing" },
    };
    expect(lastDataFolder(change)).toEqual(BLACK);
    expect(lastDataFolder({ ...change, last: null })).toBeNull();
  });
});

describe("what the notice offers to open", () => {
  it("offers the data folder used last time", () => {
    const notice = { kind: "opened", change: OPENED } as const;
    expect(dataFolderNoticeOffer(notice)).toEqual(BLACK);
    expect(dataFolderNoticeText(notice, t)).toBe(dataFolderSwitchMessage(OPENED, t));
    expect(dataFolderNoticeOffer({ kind: "opened", change: { ...OPENED, last: null } })).toBeNull();
  });

  it("offers one that is back", () => {
    const notice = { kind: "returned", choice: BLACK } as const;
    expect(dataFolderNoticeOffer(notice)).toEqual(BLACK);
    expect(dataFolderNoticeText(notice, t)).toBe('modal.data_folder.returned {"choice":"Black"}');
  });
});

describe("sessionsEndedMessage", () => {
  it("names the vaults that closed with a lost data folder", () => {
    expect(sessionsEndedMessage(["Notes", "Work"], t)).toBe(
      'modal.data_folder_setup.sessions_ended {"names":"Notes, Work"}',
    );
    expect(sessionsEndedMessage([], t)).toBeNull();
  });
});
