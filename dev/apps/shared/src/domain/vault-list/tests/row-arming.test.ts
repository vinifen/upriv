import { describe, expect, it } from "vitest";
import {
  ROW_ARM_CONFIRM_AFTER_MS,
  ROW_ARM_WINDOW_MS,
  ROW_ROLE_GUARD_MS,
  rowPress,
  vaultRowButtonRole,
  vaultRowButtonTwoStep,
  vaultRowClick,
  vaultRowClickLabelKey,
} from "../rowArming";

const work = { startedAt: 1, timed: true, stoppingSince: null } as const;

describe("vaultRowButtonRole", () => {
  it("puts Stop in place of the button while the row's work can stop", () => {
    expect(vaultRowButtonRole("exporting", { ...work, stop: "ready" })).toBe("stop");
    expect(vaultRowButtonRole("opening", { ...work, stop: "final" })).toBe("stop_final");
    expect(vaultRowButtonRole("creating", { ...work, stop: "stopping" })).toBe("stopping");
  });

  it("is Lock, Unlock, or busy when the row has no Stop", () => {
    expect(vaultRowButtonRole("open", null)).toBe("lock");
    expect(vaultRowButtonRole("closed", undefined)).toBe("unlock");
    expect(vaultRowButtonRole("recovery", null)).toBe("unlock");
    expect(vaultRowButtonRole("closing", { ...work, stop: null })).toBe("busy");
  });

  it("is busy while a delete runs, and Continue once one did not finish", () => {
    expect(vaultRowButtonRole("deleting", null)).toBe("busy");
    expect(vaultRowButtonRole("deleting", { ...work, stop: null })).toBe("busy");
    expect(vaultRowButtonRole("deleting_backups", { ...work, stop: null })).toBe("unlock_disabled");
    expect(vaultRowButtonRole("deleting", null, true)).toBe("continue_delete");
  });

  it("offers Cancel only for a waiting vault delete", () => {
    const waiting = { startedAt: null, timed: true, stop: "ready", stoppingSince: null } as const;
    expect(vaultRowButtonRole("deleting", waiting)).toBe("cancel");
    expect(vaultRowButtonRole("deleting_backups", waiting)).toBe("unlock_disabled");
    // A queued job of another kind keeps its Stop.
    expect(vaultRowButtonRole("changing_password", waiting)).toBe("stop");
  });

  it("reads Needs a newer Upriv on a row a newer Upriv's file holds", () => {
    expect(vaultRowButtonRole("closed", null, false, true)).toBe("too_new");
    expect(vaultRowButtonRole("deleting", null, true, true)).toBe("too_new");
  });
});

describe("vaultRowClick on a row a newer Upriv's file holds", () => {
  it("does nothing", () => {
    expect(vaultRowClick("closed", "notes", {}, true)).toBeNull();
    expect(vaultRowClick("recovery", "notes", {}, true)).toBeNull();
  });
});

describe("vaultRowClick", () => {
  it("opens the file manager for an open vault, and Unlock for closed or recovery", () => {
    expect(vaultRowClick("open", "notes")).toBe("file_manager");
    expect(vaultRowClick("closed", "notes")).toBe("unlock");
    expect(vaultRowClick("recovery", "notes")).toBe("unlock");
  });

  it("reopens the password window for a running or waiting open, never for a waiting close", () => {
    expect(vaultRowClick("opening", "notes")).toBe("resume_unlock");
    expect(vaultRowClick("queued", "notes", { queuedOpenVaultIds: ["notes"] })).toBe(
      "resume_unlock",
    );
    expect(vaultRowClick("queued", "notes", { queuedOpenVaultIds: [] })).toBeNull();
  });

  it("opens each running process's own modal rather than stopping or cancelling", () => {
    expect(vaultRowClick("changing_password", "notes")).toBe("settings_password");
    expect(vaultRowClick("changing_kdf", "notes")).toBe("settings_kdf");
    expect(vaultRowClick("changing_storage", "notes")).toBe("settings_storage");
    expect(vaultRowClick("exporting", "notes", { exportingVaultIds: ["notes"] })).toBe("export");
    expect(vaultRowClick("exporting", "notes", { dataFolderExporting: true })).toBe("data_folder");
    expect(vaultRowClick("exporting", "notes")).toBeNull();
    expect(vaultRowClick("backing_up", "notes")).toBe("backups");
    expect(vaultRowClick("backing_up", "notes", { passwordChangeVaultIds: ["notes"] })).toBe(
      "settings_password",
    );
    expect(vaultRowClick("closing", "notes", { backingUpVaultIds: ["notes"] })).toBe("backups");
    expect(vaultRowClick("closing", "notes")).toBeNull();
    expect(vaultRowClick("importing", "notes", { importIntoVaultIds: ["notes"] })).toBe(
      "import_into",
    );
    expect(vaultRowClick("importing", "notes")).toBeNull();
    expect(vaultRowClick("deleting", "notes")).toBe("delete");
    expect(vaultRowClick("deleting_backups", "notes")).toBe("backups");
  });

  it("does nothing for background work that has no modal of its own", () => {
    expect(vaultRowClick("creating", "notes")).toBeNull();
    expect(vaultRowClick("recovering", "notes")).toBeNull();
  });

  it("names the row after the screen or modal it opens", () => {
    expect(vaultRowClickLabelKey("file_manager")).toBe("action.open_upriv");
    expect(vaultRowClickLabelKey("unlock")).toBe("action.unlock");
    expect(vaultRowClickLabelKey("resume_unlock")).toBe("action.unlock");
    expect(vaultRowClickLabelKey("settings_password")).toBe("modal.vault_settings.area.password");
    expect(vaultRowClickLabelKey("settings_kdf")).toBe("modal.vault_settings.area.kdf");
    expect(vaultRowClickLabelKey("settings_storage")).toBe("modal.vault_settings.area.storage");
    expect(vaultRowClickLabelKey("export")).toBe("action.export_vault");
    expect(vaultRowClickLabelKey("data_folder")).toBe("app.menu.data_folder");
    expect(vaultRowClickLabelKey("import_into")).toBe("action.import_into");
    expect(vaultRowClickLabelKey("backups")).toBe("action.backups");
    expect(vaultRowClickLabelKey("delete")).toBe("modal.delete_vault.title");
    expect(vaultRowClickLabelKey(null)).toBeNull();
  });
});

describe("vaultRowButtonTwoStep", () => {
  const ui = { lifecycle_confirm_stop: true, lifecycle_confirm_lock: false };

  it("follows each switch for its own roles", () => {
    expect(vaultRowButtonTwoStep("stop", ui)).toBe(true);
    expect(vaultRowButtonTwoStep("lock", ui)).toBe(false);
    expect(vaultRowButtonTwoStep("lock", { ...ui, lifecycle_confirm_lock: true })).toBe(true);
    expect(vaultRowButtonTwoStep("stop", { ...ui, lifecycle_confirm_stop: false })).toBe(false);
  });

  it("arms Cancel of a waiting delete with the Stop switch", () => {
    expect(vaultRowButtonTwoStep("cancel", ui)).toBe(true);
    expect(vaultRowButtonTwoStep("cancel", { ...ui, lifecycle_confirm_stop: false })).toBe(false);
  });

  it("never asks twice for Unlock, which only opens its password window", () => {
    expect(vaultRowButtonTwoStep("unlock", { ...ui, lifecycle_confirm_lock: true })).toBe(false);
  });

  it("never asks twice for a button that does nothing", () => {
    for (const role of ["busy", "stop_final", "stopping"] as const) {
      expect(vaultRowButtonTwoStep(role, { ...ui, lifecycle_confirm_lock: true })).toBe(false);
    }
  });
});

const base = { now: 10_000, twoStep: true, armedAt: null, roleChangedAt: null };

describe("rowPress", () => {
  it("runs at once when the button asks for one press", () => {
    expect(rowPress({ ...base, twoStep: false })).toBe("run");
  });

  it("arms on the first press and runs on a second one", () => {
    expect(rowPress(base)).toBe("arm");
    expect(rowPress({ ...base, armedAt: base.now - ROW_ARM_CONFIRM_AFTER_MS })).toBe("run");
  });

  it("does not take a double click as the confirmation", () => {
    expect(rowPress({ ...base, armedAt: base.now - ROW_ARM_CONFIRM_AFTER_MS + 1 })).toBe("ignore");
  });

  it("arms again once the window to confirm has passed", () => {
    expect(rowPress({ ...base, armedAt: base.now - ROW_ARM_WINDOW_MS })).toBe("arm");
  });

  it("ignores presses just after the button changed what it does", () => {
    const changed = base.now - ROW_ROLE_GUARD_MS + 1;
    expect(rowPress({ ...base, roleChangedAt: changed })).toBe("ignore");
    expect(rowPress({ ...base, twoStep: false, roleChangedAt: changed })).toBe("ignore");
    expect(rowPress({ ...base, twoStep: false, roleChangedAt: base.now - ROW_ROLE_GUARD_MS })).toBe(
      "run",
    );
  });
});
