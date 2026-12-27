import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { androidVersionCode } from "../../../../../scripts/android-version-code.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");

describe("androidVersionCode", () => {
  it("rises along the precedence the version guide gives", () => {
    const guide = readFileSync(path.join(repo, "docs/gitflow/README.md"), "utf8");
    const versions = /Official precedence: `([^`]+)`/.exec(guide)?.[1].split(" < ") ?? [];
    expect(versions.length).toBeGreaterThan(5);
    const codes = versions.map(androidVersionCode);
    expect(codes).toEqual([...codes].sort((a, b) => a - b));
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("keeps every pre-release below its final version and above the one before", () => {
    const order = [
      "1.2.2",
      "1.2.3-alpha.29",
      "1.2.3-beta.0",
      "1.2.3-rc.29",
      "1.2.3",
      "1.3.0-alpha.0",
    ];
    const codes = order.map(androidVersionCode);
    expect(codes).toEqual([...codes].sort((a, b) => a - b));
    expect(androidVersionCode("0.1.0-beta.1")).toBe(10_031);
    expect(androidVersionCode("0.1.0")).toBe(10_099);
  });

  it("stops at a version it has no place for", () => {
    for (const version of ["1.0", "1.0.0-beta", "1.0.0-beta1", "1.0.0-dev.1", "1.0.0+5"]) {
      expect(() => androidVersionCode(version)).toThrow("expected X.Y.Z");
    }
    for (const version of ["1.100.0", "1.0.100", "1.0.0-rc.30"]) {
      expect(() => androidVersionCode(version)).toThrow("go up to");
    }
  });
});
