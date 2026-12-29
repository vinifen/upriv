import { describe, expect, it } from "vitest";
import { newFileName } from "../newFileName";

describe("newFileName", () => {
  it.each(["nota.txt", "README.pt.md", "backup.7z", ".env", "app.code-workspace", "ação.é"])(
    "keeps %s as it was typed",
    (typed) => {
      expect(newFileName(typed)).toBe(typed);
    },
  );

  it.each([
    ["nota", "nota.md"],
    ["ata 12.05", "ata 12.05.md"],
    ["Dr. Silva", "Dr. Silva.md"],
    ["nota. ", "nota.md"],
  ])("makes a note of %s", (typed, name) => {
    expect(newFileName(typed)).toBe(name);
  });

  it("leaves nothing as nothing", () => {
    expect(newFileName(" . ")).toBe("");
  });
});
