import { describe, expect, it, vi } from "vitest";
import type { Choice, DataFolderChoice, DataFolderListView, FolderRow } from "@upriv/shared";

vi.mock("@/lib/rpc", () => ({
  rpcDataFolderGiveUp: vi.fn(),
  rpcDataFolderList: vi.fn(),
  rpcDeviceInfo: vi.fn(),
}));
vi.mock("../pickPhoneFolder", () => ({ pickPhoneFolder: vi.fn() }));
vi.mock("../safDataFolder", () => ({
  checkSafRoot: vi.fn(),
  mountSafRoot: vi.fn(),
  mountTree: vi.fn(),
  safDocumentsGrant: vi.fn(),
  safDocumentsInitialUri: vi.fn(),
  safPersist: vi.fn(),
  unmountSafRoot: vi.fn(),
}));

import { dataFolderAfter } from "../phoneDataFolder";

const HERE = "a".repeat(32);
const TREE = "content://com.android.externalstorage.documents/tree/";
const CARD = `${TREE}1234-5678%3AUpriv`;
const PHONE = `${TREE}primary%3ADownload`;

const row = (number: number, path: string, name = ""): FolderRow => ({ number, name, path });
const ROWS = [row(1, CARD), row(2, PHONE)];

function view(
  order: Choice<DataFolderChoice>[],
  inUse: DataFolderListView["inUse"],
): DataFolderListView {
  const group = { system: "android" as const, order, next_number: 3, rows: ROWS };
  return { groups: { [HERE]: group }, inUse, defaultFolder: null, explicit: null };
}

/** The data folder an apply with this phone's group changed so opens. */
const after = (
  saved: DataFolderListView,
  change: { rows?: FolderRow[]; order?: Choice<DataFolderChoice>[] },
  open?: Choice<DataFolderChoice>,
) => dataFolderAfter(saved, HERE, { changes: { groups: { [HERE]: change } }, open });

describe("the data folder an apply opens on a phone", () => {
  const second = view([1, 2, "default"], 2);

  it("stays the one in use while the first place does not change", () => {
    expect(after(second, { rows: [row(1, CARD, "Card"), ROWS[1]] })).toEqual({
      kind: "row",
      tree: PHONE,
    });
    expect(after(second, { order: [1, "default", 2] })).toEqual({ kind: "row", tree: PHONE });
  });

  it("is the first when another one, or another folder, takes the first place", () => {
    expect(after(second, { order: ["default", 1, 2] })).toEqual({ kind: "default" });
    const moved = `${TREE}primary%3AMusic`;
    expect(after(second, { rows: [row(1, moved), ROWS[1]] })).toEqual({
      kind: "row",
      tree: moved,
    });
  });

  it("is the first when the one in use leaves the list, or none is in use", () => {
    const left = { rows: [ROWS[0]], order: [1, "default"] as Choice<DataFolderChoice>[] };
    expect(after(second, left)).toEqual({ kind: "row", tree: CARD });
    expect(after(view([1, 2, "default"], null), {})).toEqual({ kind: "row", tree: CARD });
  });

  it("is the one asked for, and none for a row with no picked folder", () => {
    expect(after(second, {}, "default")).toEqual({ kind: "default" });
    expect(after(second, { rows: [row(1, "Documents/Backups")] }, 1)).toBeNull();
  });

  it("is Default on a phone with no group", () => {
    const none = { groups: {}, inUse: null, defaultFolder: null, explicit: null };
    expect(dataFolderAfter(none, null, { changes: { groups: {} } })).toEqual({ kind: "default" });
  });
});
