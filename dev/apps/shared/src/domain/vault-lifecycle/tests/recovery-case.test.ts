import { describe, expect, it } from "vitest";
import type { PlainLeftover } from "../../vault-plain/types";
import { unlockNoticeKey, vaultRecoveryCase } from "../recoveryCase";

const leftover = (found: boolean): PlainLeftover => ({
  path: "/data/upriv-unlocked/Notes",
  createdAt: "2026-01-01T00:00:00Z",
  found,
  files: found ? 2 : 0,
  bytes: found ? 10 : 0,
});

describe("vaultRecoveryCase", () => {
  it("offers nothing while the record of a leftover folder loads", () => {
    expect(vaultRecoveryCase({ plainLeftover: true, importUnfinished: true }, undefined)).toBe(
      "loading",
    );
  });

  it("wipes a leftover folder first, whatever else the vault holds", () => {
    expect(
      vaultRecoveryCase(
        { plainLeftover: true, passwordChange: "unfinished", importUnfinished: true },
        leftover(true),
      ),
    ).toBe("remove_folder");
  });

  it("finishes a password change before keeping a cut-off import", () => {
    expect(vaultRecoveryCase({ passwordChange: "unfinished", importUnfinished: true }, null)).toBe(
      "finish_password_change",
    );
  });

  it("offers to keep a cut-off import", () => {
    expect(vaultRecoveryCase({ importUnfinished: true }, null)).toBe("import_unfinished");
    expect(vaultRecoveryCase({ importUnfinished: true }, leftover(false))).toBe(
      "import_unfinished",
    );
  });

  it("asks for the new password of a pending change", () => {
    expect(vaultRecoveryCase({ passwordChange: "pending" }, null)).toBe("password_change_pending");
  });

  it("leaves everything else to the unlock window", () => {
    expect(vaultRecoveryCase({}, undefined)).toBeNull();
    expect(vaultRecoveryCase({ plainLeftover: true }, null)).toBeNull();
    expect(vaultRecoveryCase({ plainLeftover: true }, leftover(false))).toBeNull();
  });
});

describe("unlockNoticeKey", () => {
  it("names a password change to finish, or a vault that was not locked", () => {
    expect(unlockNoticeKey({ passwordChange: "pending", uncleanClose: true })).toBe(
      "unlock.password_change_pending",
    );
    expect(unlockNoticeKey({ passwordChange: "none", uncleanClose: true })).toBe(
      "unlock.unclean_close",
    );
    expect(unlockNoticeKey({ passwordChange: "unfinished", uncleanClose: false })).toBeNull();
    expect(unlockNoticeKey({})).toBeNull();
  });
});
