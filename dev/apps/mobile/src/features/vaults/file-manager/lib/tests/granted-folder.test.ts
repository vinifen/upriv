import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SafDocument } from "upriv-core";

const native = vi.hoisted(() => ({
  listTreeFolder: vi.fn<(tree: string, folder: string) => Promise<SafDocument[]>>(),
}));

vi.mock("expo-file-system", () => ({ StorageAccessFramework: {} }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("@/platform/native/pickPhoneFiles", () => ({}));
vi.mock("@/platform/native/pickedTrees", () => ({ nativePickedTrees: {} }));
vi.mock("@/platform/native/safDataFolder", () => ({
  checkTree: () => undefined,
  listTreeFolder: native.listTreeFolder,
}));

import { listGrantedImportFolder } from "../osFileImport";

const TREE = "content://tree/trip";
const file = (name: string, size = 1): SafDocument => ({
  name,
  uri: `doc:${name}`,
  dir: false,
  size,
});
const folder = (name: string): SafDocument => ({ name, uri: `doc:${name}`, dir: true, size: -1 });

/** A provider that lists `folders` by address, the top folder as `""`. */
function provide(folders: Record<string, SafDocument[] | undefined>) {
  native.listTreeFolder.mockImplementation(async (_tree, at) => {
    const documents = folders[at];
    if (!documents) throw new Error("saf_unreadable");
    return documents;
  });
}

beforeEach(() => vi.clearAllMocks());

describe("listGrantedImportFolder", () => {
  it("asks once for each folder, and none for a file", async () => {
    provide({
      "": [file("a.txt", 5), file("b.txt", -1), folder("day"), folder("empty")],
      "doc:day": [file("c.jpg", 9)],
      "doc:empty": [],
    });
    const seen: number[] = [];
    const listed = await listGrantedImportFolder(TREE, "Trip", {
      onSnapshot: (files) => seen.push(files.length),
    });
    expect(native.listTreeFolder.mock.calls).toEqual([
      [TREE, ""],
      [TREE, "doc:day"],
      [TREE, "doc:empty"],
    ]);
    expect(listed.files.map((item) => [item.relativePath, item.size])).toEqual([
      ["Trip/a.txt", 5],
      ["Trip/b.txt", 0],
      ["Trip/day/c.jpg", 9],
    ]);
    expect(listed.directories).toEqual(["Trip/day", "Trip/empty"]);
    expect(listed.unreadable).toEqual([]);
    expect(seen).toEqual([2, 3, 3]);
  });

  it("names a folder that cannot be listed and goes on", async () => {
    provide({ "": [folder("locked"), folder("open")], "doc:open": [file("a.txt")] });
    const listed = await listGrantedImportFolder(TREE, "Trip");
    expect(listed.unreadable).toEqual(["Trip/locked"]);
    expect(listed.files.map((item) => item.relativePath)).toEqual(["Trip/open/a.txt"]);
  });

  it("rejects when the picked folder itself cannot be listed", async () => {
    provide({});
    await expect(listGrantedImportFolder(TREE, "Trip")).rejects.toThrow("saf_unreadable");
  });

  it("stops between folders", async () => {
    provide({ "": [folder("a"), folder("b")], "doc:a": [], "doc:b": [] });
    const shouldStop = () => native.listTreeFolder.mock.calls.length === 2;
    const listed = await listGrantedImportFolder(TREE, "Trip", { shouldStop });
    expect(native.listTreeFolder).toHaveBeenCalledTimes(2);
    expect(listed.unreadable).toEqual([]);
  });
});
