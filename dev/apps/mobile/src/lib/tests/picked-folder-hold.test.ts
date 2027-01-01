import { describe, expect, it, vi } from "vitest";
import { chosenFolders, createPickedFolderHold } from "../pickedFolderHold";

const USB = "content://com.android.externalstorage.documents/tree/USB%3ABackups";
const SD = "content://com.android.externalstorage.documents/tree/SD%3ACopies";

function grants() {
  return { hold: vi.fn(), release: vi.fn() };
}

describe("createPickedFolderHold", () => {
  it("holds each folder it keeps once, however often it is told", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.keep([USB]);
    owner.keep([USB, USB]);
    owner.keep([USB, SD]);
    expect(access.hold.mock.calls).toEqual([[USB], [SD]]);
    expect(access.release).not.toHaveBeenCalled();
  });

  it("lets go of a folder that is no longer among them, once the others are held", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.keep([USB]);
    owner.keep([SD]);
    expect(access.release).toHaveBeenCalledExactlyOnceWith(USB);
    expect(access.hold.mock.invocationCallOrder[1]).toBeLessThan(
      access.release.mock.invocationCallOrder[0],
    );
    owner.keep([]);
    owner.keep([]);
    expect(access.release.mock.calls).toEqual([[USB], [SD]]);
  });

  it("lets a late pick go without touching a folder it keeps", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.keep([USB]);
    owner.drop(SD);
    owner.drop(USB);
    expect(access.release).toHaveBeenCalledExactlyOnceWith(SD);
  });

  it("does nothing without storage access", () => {
    const owner = createPickedFolderHold(undefined);
    expect(() => {
      owner.keep([USB]);
      owner.drop(SD);
      owner.keep([]);
    }).not.toThrow();
  });
});

describe("chosenFolders", () => {
  it("names the folders alone: a file's access is not the app's to hold", () => {
    const file = `${USB}/document/USB%3Aa.pdf`;
    expect(
      chosenFolders([
        { path: file, name: "a.pdf", kind: "file" },
        { path: SD, name: "Copies", kind: "folder" },
      ]),
    ).toEqual([SD]);
  });
});
