import { describe, expect, it, vi } from "vitest";
import { createPickedFolderHold } from "../pickedFolderHold";

const USB = "content://com.android.externalstorage.documents/tree/USB%3ABackups";
const SD = "content://com.android.externalstorage.documents/tree/SD%3ACopies";

function grants() {
  return { hold: vi.fn(), release: vi.fn() };
}

describe("createPickedFolderHold", () => {
  it("holds a picked folder, and keeps a repeat pick without a second hold", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.pick(USB);
    owner.pick(USB);
    expect(access.hold).toHaveBeenCalledExactlyOnceWith(USB);
    expect(access.release).not.toHaveBeenCalled();
    expect(owner.held()).toBe(USB);
  });

  it("lets the old folder go once another is held", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.pick(USB);
    owner.pick(SD);
    expect(access.hold).toHaveBeenLastCalledWith(SD);
    expect(access.release).toHaveBeenCalledExactlyOnceWith(USB);
    expect(owner.held()).toBe(SD);
  });

  it("lets a late pick go without touching the held folder", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.pick(USB);
    owner.drop(SD);
    owner.drop(USB);
    expect(access.release).toHaveBeenCalledExactlyOnceWith(SD);
    expect(owner.held()).toBe(USB);
  });

  it("lets its folder go once when the owner is done with it", () => {
    const access = grants();
    const owner = createPickedFolderHold(access);

    owner.pick(USB);
    owner.clear();
    owner.clear();
    expect(access.release).toHaveBeenCalledExactlyOnceWith(USB);
    expect(owner.held()).toBeNull();
  });

  it("only remembers the folder without storage access", () => {
    const owner = createPickedFolderHold(undefined);
    owner.pick(USB);
    expect(owner.held()).toBe(USB);
    owner.clear();
    expect(owner.held()).toBeNull();
  });
});
