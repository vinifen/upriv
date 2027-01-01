import { describe, expect, it } from "vitest";
import type { VaultPipelineListStatus, VaultRowWork } from "../../vault";
import { vaultRowPresentation } from "../rowPresentation";
import { vaultListItemFixture } from "./fixtures";

const running: VaultRowWork = { startedAt: 1, timed: true, stop: "ready", stoppingSince: null };
const vault = vaultListItemFixture({ id: "a" });
const open = vaultListItemFixture({ id: "a", session: "open" });

function shows(pipeline: VaultPipelineListStatus, row = vault) {
  const { tone, labelKey, role, runs } = vaultRowPresentation(row, pipeline);
  return { tone, labelKey, role, runs };
}

describe("vaultRowPresentation", () => {
  it("keeps open, locked and recovery still", () => {
    expect(shows({}, open)).toEqual({
      tone: "open",
      labelKey: "vault.status.unlocked",
      role: "lock",
      runs: false,
    });
    expect(shows({})).toEqual({
      tone: "closed",
      labelKey: "vault.status.locked",
      role: "unlock",
      runs: false,
    });
    const recovery = vaultListItemFixture({ id: "a", session: "recovery" });
    expect(shows({}, recovery)).toMatchObject({ tone: "recovery", runs: false });
  });

  it("gives each phase of a close its own words and color, and a busy button that repeats them", () => {
    const closing = { closingVaultIds: ["a"] };
    expect(shows(closing, open)).toEqual({
      tone: "lifecycle",
      labelKey: "vault.status.locking",
      role: "busy",
      runs: true,
    });
    expect(shows({ ...closing, erasingVaultIds: ["a"] }, open)).toMatchObject({
      tone: "erase",
      labelKey: "vault.status.erasing",
      role: "busy",
    });
    expect(shows({ ...closing, rotatingVaultIds: ["a"] }, open)).toMatchObject({
      tone: "erase",
      labelKey: "vault.status.deleting_backups",
      role: "busy",
    });
    // The zip's own Stop on the row.
    const backup = { ...closing, backingUpVaultIds: ["a"], rowWork: new Map([["a", running]]) };
    expect(shows(backup, open)).toEqual({
      tone: "outbound",
      labelKey: "vault.status.backing_up",
      role: "stop",
      runs: true,
    });
  });

  it("keeps the color of the work it stops while Stopping", () => {
    const stopping: VaultRowWork = { ...running, stop: "stopping", stoppingSince: 2 };
    const backup = {
      closingVaultIds: ["a"],
      backingUpVaultIds: ["a"],
      rowWork: new Map([["a", stopping]]),
    };
    expect(shows(backup, open)).toEqual({
      tone: "outbound",
      labelKey: "vault.status.stopping",
      role: "stopping",
      runs: true,
    });
    const password = { passwordChangeVaultIds: ["a"], rowWork: new Map([["a", stopping]]) };
    expect(shows(password)).toMatchObject({ tone: "keys", labelKey: "vault.status.stopping" });
  });

  it("reads Queued, in gray, while the work waits for its lane", () => {
    const waiting: VaultRowWork = { ...running, startedAt: null };
    expect(shows({ exportingVaultIds: ["a"], rowWork: new Map([["a", waiting]]) })).toMatchObject({
      tone: "waiting",
      labelKey: "vault.status.queued",
      runs: true,
    });
    expect(shows({ queuedVaultIds: ["a"] })).toMatchObject({
      tone: "waiting",
      labelKey: "vault.status.queued",
    });
  });

  it("keeps the vault badge and opens Backups while backup deletion holds Unlock", () => {
    for (const row of [vault, vaultListItemFixture({ id: "a", session: "recovery" })]) {
      const { tone, labelKey } = shows({}, row);
      expect(vaultRowPresentation(row, { deletingBackupsVaultIds: ["a"] })).toMatchObject({
        tone,
        labelKey,
        runs: false,
        work: null,
        role: "unlock_disabled",
        click: "backups",
      });
    }
  });

  it("groups related work under one hue", () => {
    expect(shows({ openingVaultIds: ["a"] }).tone).toBe("lifecycle");
    expect(shows({ creatingVaultIds: ["a"] }).tone).toBe("intake");
    expect(shows({ importingVaultIds: ["a"] }).tone).toBe("intake");
    expect(shows({ exportingVaultIds: ["a"] }).tone).toBe("outbound");
    expect(shows({ backupJobVaultIds: ["a"] }).tone).toBe("outbound");
    expect(shows({ passwordChangeVaultIds: ["a"] }).tone).toBe("keys");
    expect(shows({ kdfChangeVaultIds: ["a"] }).tone).toBe("keys");
    expect(shows({ storageChangeVaultIds: ["a"] }).tone).toBe("keys");
    expect(shows({ deletingVaultIds: ["a"] }).tone).toBe("erase");
    expect(shows({ recoveringVaultIds: ["a"] })).toMatchObject({
      tone: "recovering",
      runs: true,
    });
  });

  it("shows a delete that did not finish as recovery, with Continue", () => {
    const cut = vaultListItemFixture({ id: "a", session: "deleting", deleteUnfinished: true });
    expect(shows({}, cut)).toEqual({
      tone: "recovery",
      labelKey: "vault.status.delete_unfinished",
      role: "continue_delete",
      runs: false,
    });
  });

  it("starts a two-tap button over when its phase or its run changes", () => {
    const closing = { closingVaultIds: ["a"], rowWork: new Map([["a", running]]) };
    const zip = vaultRowPresentation(open, { ...closing, backingUpVaultIds: ["a"] });
    const rotation = vaultRowPresentation(open, { ...closing, rotatingVaultIds: ["a"] });
    expect(zip.armingKey).not.toBe(rotation.armingKey);
    const next = vaultRowPresentation(open, {
      ...closing,
      backingUpVaultIds: ["a"],
      rowWork: new Map([["a", { ...running, startedAt: 9 }]]),
    });
    expect(next.armingKey).not.toBe(zip.armingKey);
  });
});
