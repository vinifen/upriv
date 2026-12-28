import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fontFolders, holdsFont } from "../systemFonts";

describe("holdsFont", () => {
  let folder = "";
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-fonts-"));
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it("finds a font at any depth", () => {
    fs.mkdirSync(path.join(folder, "truetype/dejavu"), { recursive: true });
    expect(holdsFont([folder])).toBe(false);
    fs.writeFileSync(path.join(folder, "truetype/dejavu/DejaVuSans.TTF"), "");
    expect(holdsFont([path.join(folder, "missing"), folder])).toBe(true);
  });

  it("counts no other file, and no folder that does not exist", () => {
    fs.writeFileSync(path.join(folder, "fonts.dir"), "");
    expect(holdsFont([folder, path.join(folder, "missing")])).toBe(false);
  });

  it("looks in the system's folders and the account's", () => {
    expect(fontFolders("/home/me")).toEqual([
      "/usr/share/fonts",
      "/usr/local/share/fonts",
      "/home/me/.local/share/fonts",
      "/home/me/.fonts",
    ]);
  });
});
