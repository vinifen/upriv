import { describe, expect, it } from "vitest";
import en from "../../../../locales/en.json";
import type { I18nKey } from "../../../i18n/catalog";
import { interpolate } from "../../../i18n/interpolate";
import type { I18nParams } from "../../../i18n/types";
import { DELETE_NAMES_SHOWN, deleteTargetNames, deleteTargetsBody } from "../deleteTargets";

const t = (key: I18nKey, params?: I18nParams) =>
  interpolate((en as Record<string, string>)[key] ?? key, params);
const target = (name: string, isFolder = false) => ({ path: `/${name}`, name, isFolder });

describe("deleteTargetNames", () => {
  it("names every target of a short group", () => {
    expect(deleteTargetNames([target("a"), target("b")])).toEqual({ names: ["a", "b"], more: 0 });
  });

  it("names the first ten and counts the rest", () => {
    const targets = Array.from({ length: DELETE_NAMES_SHOWN + 3 }, (_, i) => target(`f${i}`));
    const { names, more } = deleteTargetNames(targets);
    expect(names).toHaveLength(DELETE_NAMES_SHOWN);
    expect(names[0]).toBe("f0");
    expect(more).toBe(3);
  });
});

describe("deleteTargetsBody", () => {
  it("names one row by its kind", () => {
    expect(deleteTargetsBody([target("a.md")], t)).toContain("“a.md” will be permanently deleted");
    expect(deleteTargetsBody([target("docs", true)], t)).toContain("everything inside it");
  });

  it("names a group in one sentence and counts what it leaves out", () => {
    const targets = Array.from({ length: 12 }, (_, i) => target(`f${i}.md`));
    const body = deleteTargetsBody(targets, t);
    expect(body).toContain("These 12 items");
    expect(body).toContain("f0.md, f1.md");
    expect(body).toContain("f9.md, and 2 more");
    expect(body).not.toContain("f10.md");
    expect(deleteTargetsBody(targets.slice(0, 2), t)).toContain("f0.md, f1.md. This");
  });
});
