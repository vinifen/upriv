import { describe, expect, it } from "vitest";
import {
  closeNowApplies,
  closeNowNeedsConfirm,
  closeNowNoticeKeys,
  quitNowNoticeKeys,
} from "../closeNow";

const encrypted = { storageMode: "encrypted" as const };
const plain = { storageMode: "plain_text" as const };

describe("closeNowNoticeKeys", () => {
  it("says the folder is not wiped only on a plaintext vault", () => {
    expect(closeNowNoticeKeys(plain)).toContain("modal.lock_now.not_wiped");
    expect(closeNowNoticeKeys(encrypted)).not.toContain("modal.lock_now.not_wiped");
  });

  it("names the skipped backup and the lost changes on both", () => {
    expect(closeNowNoticeKeys(encrypted)).toContain("modal.lock_now.no_backup");
    expect(closeNowNoticeKeys(encrypted)).toContain("modal.lock_now.changes_lost");
    expect(closeNowNoticeKeys(plain)).toContain("modal.lock_now.no_backup");
    expect(closeNowNoticeKeys(plain)).toContain("modal.lock_now.changes_lost_plain");
  });

  it("says what waits is not overwritten while the vault's mode overwrites", () => {
    expect(closeNowNoticeKeys({ ...encrypted, overwrite: "keys" })).toContain(
      "modal.lock_now.not_erased",
    );
    expect(closeNowNoticeKeys({ ...plain, overwrite: "all" })).toContain(
      "modal.lock_now.not_erased",
    );
    expect(closeNowNoticeKeys(encrypted)).toContain("modal.lock_now.not_erased");
    expect(closeNowNoticeKeys({ ...encrypted, overwrite: "none" })).not.toContain(
      "modal.lock_now.not_erased",
    );
  });

  it("names only the work and vaults the quit affects", () => {
    const vaults = [
      "modal.quit_now.no_backup",
      "modal.quit_now.changes_lost",
      "modal.quit_now.not_wiped",
      "modal.quit_now.previews",
      "modal.quit_now.not_erased",
    ];
    const work = "modal.quit_now.stops_work";
    expect(quitNowNoticeKeys({ vaultsOpen: true, workRunning: true })).toEqual([work, ...vaults]);
    expect(quitNowNoticeKeys({ vaultsOpen: true, workRunning: false })).toEqual(vaults);
    expect(quitNowNoticeKeys({ vaultsOpen: false, workRunning: true })).toEqual([work]);
    expect(quitNowNoticeKeys({ vaultsOpen: false, workRunning: false })).toEqual([
      "modal.quit_now.wipe_later",
    ]);
  });

  it("speaks of vaults that may be open when the quit could not tell in time", () => {
    expect(quitNowNoticeKeys({ vaultsOpen: null, workRunning: false })).toEqual([
      "modal.quit_now.vaults_unknown",
      "modal.quit_now.no_backup",
      "modal.quit_now.changes_lost",
      "modal.quit_now.not_wiped",
      "modal.quit_now.previews",
      "modal.quit_now.not_erased",
    ]);
    expect(quitNowNoticeKeys({ vaultsOpen: null, workRunning: true })[0]).toBe(
      "modal.quit_now.stops_work",
    );
  });
});

describe("closeNowApplies", () => {
  it("covers an open vault and a running close", () => {
    expect(closeNowApplies("open")).toBe(true);
    expect(closeNowApplies("closing")).toBe(true);
  });

  it("leaves a closed vault alone", () => {
    expect(closeNowApplies("closed")).toBe(false);
    expect(closeNowApplies("recovery")).toBe(false);
  });
});

describe("closeNowNeedsConfirm", () => {
  it("asks while the setting is on", () => {
    expect(closeNowNeedsConfirm(true, false)).toBe(true);
    expect(closeNowNeedsConfirm(true, true)).toBe(true);
  });

  it("asks about an unsaved tab with the setting off", () => {
    expect(closeNowNeedsConfirm(false, true)).toBe(true);
  });

  it("runs straight away with the setting off and nothing unsaved", () => {
    expect(closeNowNeedsConfirm(false, false)).toBe(false);
  });
});
