import { describe, expect, it } from "vitest";
import { chosenItemRows, chosenItemShown, withChosenItems, type ChosenItem } from "../items";

const STORAGE = "content://com.android.externalstorage.documents";

describe("chosenItemShown", () => {
  it.each([
    ["/home/a/photo.jpg", "photo.jpg", "/home/a"],
    ["/home/a/Photos/", "Photos", "/home/a"],
    ["/photo.jpg", "photo.jpg", "/"],
    ["C:\\Users\\a\\photo.jpg", "photo.jpg", "C:\\Users\\a"],
    ["C:/Users/a/photo.jpg", "photo.jpg", "C:\\Users\\a"],
    ["C:\\photo.jpg", "photo.jpg", "C:\\"],
    ["E:\\", "E:", ""],
    ["\\\\nas\\media\\photo.jpg", "photo.jpg", "\\\\nas\\media"],
    ["\\\\nas\\media", "media", ""],
  ])("reads a computer's %s", (path, name, place) => {
    expect(chosenItemShown(path)).toEqual({ name, place });
  });

  it.each([
    [`${STORAGE}/document/primary%3ADownload%2Fa.pdf`, "a.pdf", "Download"],
    [`${STORAGE}/document/primary%3Aa.pdf`, "a.pdf", ""],
    [`${STORAGE}/tree/1234-5678%3ATrips%2FPhotos`, "Photos", "1234-5678/Trips"],
    ["primary:Documents/Trips/a.pdf", "a.pdf", "Documents/Trips"],
    ["1234-5678:", "1234-5678", ""],
    ["content://com.cloud.docs/document/acc%3D1%3Bdoc%3D9", "", ""],
  ])("reads a phone's %s", (address, name, place) => {
    expect(chosenItemShown(address)).toEqual({ name, place });
  });
});

describe("withChosenItems", () => {
  const item = (path: string): ChosenItem => ({ path, name: path, kind: "file" });

  it("adds what was chosen after what is there, each once", () => {
    const first = [item("/a/one"), item("/a/two")];
    const picked = [item("/a/two"), item("/a/three"), item("/a/three")];
    expect(withChosenItems(first, picked).map(({ path }) => path)).toEqual([
      "/a/one",
      "/a/two",
      "/a/three",
    ]);
  });

  it("knows one Windows path in any case and with either separator, and no other system's", () => {
    const windows = withChosenItems([item("C:\\Users\\a\\Photos")], [item("c:/users/A/photos/")]);
    expect(windows).toHaveLength(1);
    expect(withChosenItems([item("/a/Photos")], [item("/a/photos")])).toHaveLength(2);
  });

  it("keeps a file chosen along with the folder that holds it", () => {
    expect(withChosenItems([item("/a")], [item("/a/one")])).toHaveLength(2);
  });
});

describe("chosenItemRows", () => {
  it("shows a cloud file under its picker's name, with no folder", () => {
    const cloud = "content://com.cloud.docs/document/9";
    expect(chosenItemRows([{ path: cloud, name: "Trip.pdf", kind: "file" }])).toEqual([
      { key: cloud, name: "Trip.pdf", place: "", kind: "file" },
    ]);
  });
});
