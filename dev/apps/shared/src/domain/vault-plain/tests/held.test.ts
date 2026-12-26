import { describe, expect, it } from "vitest";
import { plainHeldGroups } from "..";

const NONE = { count: 0, paths: [] };

describe("plainHeldGroups", () => {
  it("lists the copies that are gone, then the ones that lost content", () => {
    expect(
      plainHeldGroups({
        removed: { count: 60, paths: ["a.txt", "b.txt"] },
        shrunk: { count: 1, paths: ["c.txt"] },
      }),
    ).toEqual([
      {
        kind: "removed",
        title: { key: "plain.held.removed", params: { count: "60" } },
        paths: ["a.txt", "b.txt"],
        more: { key: "plain.held.more", params: { count: "58" } },
      },
      {
        kind: "shrunk",
        title: { key: "plain.held.shrunk_one" },
        paths: ["c.txt"],
        more: null,
      },
    ]);
  });

  it("leaves out a kind with no files, and counts one more on its own", () => {
    const groups = plainHeldGroups({ removed: NONE, shrunk: { count: 2, paths: ["c.txt"] } });
    expect(groups.map((group) => group.kind)).toEqual(["shrunk"]);
    expect(groups[0]?.more).toEqual({ key: "plain.held.more_one" });
  });
});
