import { describe, expect, it } from "vitest";
import {
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  DELETE_MODES,
  deleteModeBadges,
  deleteModeOverwrites,
  parseDeleteMode,
} from "..";

describe("delete modes", () => {
  it("lists the recommended mode first, and starts on it", () => {
    expect(DELETE_MODES).toEqual(["keys", "none", "all"]);
    expect(DEFAULT_DELETE_MODE).toBe("keys");
  });

  it("overwrites in every mode but none", () => {
    expect(deleteModeOverwrites("keys")).toBe(true);
    expect(deleteModeOverwrites("all")).toBe(true);
    expect(deleteModeOverwrites("none")).toBe(false);
  });

  it("reads a mode it does not know as keys", () => {
    expect(parseDeleteMode("none")).toBe("none");
    expect(parseDeleteMode("all")).toBe("all");
    expect(parseDeleteMode("keys")).toBe("keys");
    for (const raw of ["shred", "", null, undefined, 3]) {
      expect(parseDeleteMode(raw)).toBe("keys");
    }
  });

  it("names a title, a vault delete's description, and the setting's for each mode", () => {
    for (const mode of DELETE_MODES) {
      expect(DELETE_MODE_I18N[mode].title).toBe(`modal.delete_mode.${mode}.title`);
      expect(DELETE_MODE_I18N[mode].description).toBe(`modal.delete_mode.${mode}.description`);
      expect(DELETE_MODE_I18N[mode].setting).toBe(
        `modal.settings.field.overwrite.${mode}.description`,
      );
    }
  });

  it("wears the same badges everywhere, and In use on the vault's setting", () => {
    expect(DELETE_MODES.map((mode) => deleteModeBadges(mode))).toEqual([
      ["recommended"],
      [],
      ["not-recommended"],
    ]);
    expect(deleteModeBadges("keys", "keys")).toEqual(["recommended", "in-use"]);
    expect(deleteModeBadges("none", "none")).toEqual(["in-use"]);
    expect(deleteModeBadges("all", "all")).toEqual(["not-recommended", "in-use"]);
    expect(deleteModeBadges("none", "all")).toEqual([]);
  });

  it("names the step core reports first in each mode", () => {
    expect(DELETE_MODE_I18N.keys.step).toBe("job.step.overwriting_keys");
    expect(DELETE_MODE_I18N.all.step).toBe("job.step.overwriting_all");
    expect(DELETE_MODE_I18N.none.step).toBe("job.step.removing");
  });
});
