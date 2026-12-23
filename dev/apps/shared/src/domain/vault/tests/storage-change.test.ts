import { describe, expect, it } from "vitest";
import { parseStorageChangeResult } from "..";

describe("parseStorageChangeResult", () => {
  it("reads the stored value", () => {
    expect(
      parseStorageChangeResult({ storage: { mode: "plain_text", plain_files: "whole" } }),
    ).toEqual({ storage: { mode: "plain_text", plain_files: "whole" } });
  });

  it("refuses an answer that names no value it knows", () => {
    expect(parseStorageChangeResult(null)).toBeNull();
    expect(
      parseStorageChangeResult({ storage: { mode: "later", plain_files: "whole" } }),
    ).toBeNull();
    expect(parseStorageChangeResult({ storage: { mode: "encrypted" } })).toBeNull();
  });
});
