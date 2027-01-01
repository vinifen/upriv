import { describe, expect, it } from "vitest";
import en from "../../../../locales/en.json";
import { HELP_SECTION_BODY_KEYS, HELP_SECTIONS, helpSectionTitleKey } from "../content";

describe("help sections", () => {
  it("have a title and a text for each of their keys", () => {
    for (const { id } of HELP_SECTIONS) {
      for (const key of [helpSectionTitleKey(id), ...HELP_SECTION_BODY_KEYS[id]]) {
        expect(en, key).toHaveProperty([key]);
      }
    }
  });

  it("end with where new versions come out, then the licenses", () => {
    expect(HELP_SECTIONS.map(({ id }) => id).slice(-2)).toEqual(["updates", "licenses"]);
  });
});
