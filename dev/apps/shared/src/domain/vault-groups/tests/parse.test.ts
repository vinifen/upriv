import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { parseVaultGroupList, parseVaultGroupWire } from "../parse";

describe("parseVaultGroupWire", () => {
  it("trims id and displayName", () => {
    const group = parseVaultGroupWire({
      id: "  work  ",
      displayName: "  Work  ",
      vaults: [" notes "],
    });
    expect(group.id).toBe("work");
    expect(group.displayName).toBe("Work");
    expect(group.vaults).toEqual(["notes"]);
  });

  it("collapses internal whitespace in displayName", () => {
    const group = parseVaultGroupWire({
      id: "work",
      displayName: "Work    Notes",
    });
    expect(group.displayName).toBe("Work Notes");
  });

  it("reads hidden from the wire object", () => {
    const group = parseVaultGroupWire({
      id: "secrets",
      displayName: "Secrets",
      hidden: true,
    });
    expect(group.hidden).toBe(true);
  });

  it("rejects empty id after trim", () => {
    expect(() => parseVaultGroupWire({ id: "  ", displayName: "Work" })).toThrow(RpcError);
  });

  it("fills displayName from id when omitted", () => {
    const group = parseVaultGroupWire({ id: "trasdf" });
    expect(group.displayName).toBe("trasdf");
  });
});

describe("parseVaultGroupList", () => {
  it("reads the groups", () => {
    const listed = parseVaultGroupList({ groups: [{ id: "a", displayName: "A" }] });
    expect(listed.map((group) => group.id)).toEqual(["a"]);
  });

  it("reads an answer without groups as none", () => {
    expect(parseVaultGroupList({})).toEqual([]);
  });

  it("refuses an answer that is not an object", () => {
    expect(() => parseVaultGroupList(null)).toThrow(RpcError);
  });
});
