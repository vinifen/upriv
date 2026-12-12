import { describe, expect, it } from "vitest";
import {
  closeNowApplies,
  closeNowNeedsConfirm,
  closeNowNoticeKeys,
  closeNowQuitNoticeKeys,
} from "../closeNow";

const encrypted = { storageMode: "encrypted_dir" as const };
const plain = { storageMode: "upriv_plain" as const };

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
      "modal.lock_now.quit_no_backup",
      "modal.lock_now.quit_changes_lost",
      "modal.lock_now.quit_not_wiped",
      "modal.lock_now.quit_not_erased",
    ];
    const work = "modal.lock_now.quit_stops_work";
    expect(closeNowQuitNoticeKeys({ vaultsOpen: true, workRunning: true })).toEqual([
      work,
      ...vaults,
    ]);
    expect(closeNowQuitNoticeKeys({ vaultsOpen: true, workRunning: false })).toEqual(vaults);
    expect(closeNowQuitNoticeKeys({ vaultsOpen: false, workRunning: true })).toEqual([work]);
    expect(closeNowQuitNoticeKeys({ vaultsOpen: false, workRunning: false })).toEqual([
      "modal.quit_now.wipe_later",
    ]);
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
