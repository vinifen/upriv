import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { isVaultSessionGone } from "../../vault";
import { endedSessionsText, parseEndedSessions } from "..";

const t = (key: string, params?: Record<string, unknown>) => `${key} ${JSON.stringify(params)}`;

describe("parseEndedSessions", () => {
  it("reads the vaults and the notices core has to say", () => {
    expect(
      parseEndedSessions({
        vaults: [{ id: "notes", displayName: "My notes" }],
        fileNotices: [{ kind: "changes_lost", file: "blob", vaultId: "notes" }],
      }),
    ).toEqual({
      vaults: [{ id: "notes", displayName: "My notes" }],
      fileNotices: [{ kind: "changes_lost", file: "blob", vaultId: "notes" }],
    });
    expect(parseEndedSessions({ vaults: [] })).toEqual({ vaults: [], fileNotices: [] });
  });

  it("refuses an answer that names no vault it can end", () => {
    for (const answer of [null, {}, { vaults: "notes" }, { vaults: [{ id: "notes" }] }]) {
      expect(() => parseEndedSessions(answer)).toThrow(RpcError);
    }
  });
});

describe("endedSessionsText", () => {
  it("names one vault, or every one that ended together", () => {
    const notes = { id: "notes", displayName: "My notes" };
    const work = { id: "work", displayName: "Work" };
    expect(endedSessionsText([notes], t)).toBe('toast.vault_drive_lost_one {"name":"My notes"}');
    expect(endedSessionsText([notes, work], t)).toBe(
      'toast.vault_drive_lost {"names":"My notes, Work"}',
    );
  });
});

describe("isVaultSessionGone", () => {
  it("is a vault that closed or ended with its drive, and no other failure", () => {
    expect(isVaultSessionGone(new RpcError("vault_not_open", "x"))).toBe(true);
    expect(isVaultSessionGone(new RpcError("vault_drive_lost", "x"))).toBe(true);
    expect(isVaultSessionGone(new RpcError("vault_session_broken", "x"))).toBe(false);
    expect(isVaultSessionGone(new Error("vault_not_open"))).toBe(false);
  });
});
