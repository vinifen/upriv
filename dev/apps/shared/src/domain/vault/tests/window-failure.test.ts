import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../errors/codes";
import { windowFailure, windowShowsFailure } from "../windowFailure";

const NOTES = { vaultId: "notes" };
const WRONG = new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "wrong");
const read = (error: unknown) =>
  error === WRONG
    ? { key: "error.wrong_password" as const, message: "Wrong password." }
    : { key: "error.export_space_short" as const, message: "Disk error." };

describe("windowFailure", () => {
  it("puts a refused password on its field, and any other reason above the buttons", () => {
    expect(windowFailure({ target: NOTES, error: WRONG }, "notes", read)).toEqual({
      passwordError: "Wrong password.",
      reason: null,
    });
    expect(windowFailure({ target: NOTES, error: new Error("disk") }, "notes", read)).toEqual({
      passwordError: null,
      reason: "Disk error.",
    });
  });

  it("shows nothing of another vault's job, or with no failure", () => {
    const none = { passwordError: null, reason: null };
    expect(windowFailure(null, "notes", read)).toEqual(none);
    expect(windowFailure({ target: NOTES, error: WRONG }, "work", read)).toEqual(none);
    expect(windowFailure({ target: NOTES, error: WRONG }, null, read)).toEqual(none);
  });
});

describe("windowShowsFailure", () => {
  it("needs the job's own window open, and a vault that is still there", () => {
    expect(windowShowsFailure(WRONG, "notes", "notes")).toBe(true);
    expect(windowShowsFailure(WRONG, "notes", null)).toBe(false);
    expect(windowShowsFailure(WRONG, "notes", "work")).toBe(false);
    const gone = new RpcError(VAULT_ERROR_CODES.NOT_FOUND, "gone");
    expect(windowShowsFailure(gone, "notes", "notes")).toBe(false);
  });
});
