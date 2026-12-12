import { describe, expect, it } from "vitest";
import { STORAGE_MODES, storageModeIsPlaintext } from "..";

describe("STORAGE_MODES", () => {
  it("lists the two remaining modes", () => {
    expect(STORAGE_MODES).toEqual(["encrypted", "plain_text"]);
  });
});

describe("storageModeIsPlaintext", () => {
  it("is true only for plain_text", () => {
    expect(storageModeIsPlaintext("plain_text")).toBe(true);
    expect(storageModeIsPlaintext("encrypted")).toBe(false);
  });
});
