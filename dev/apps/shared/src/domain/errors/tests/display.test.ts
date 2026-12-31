import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { errorDisplayI18nKey } from "../display";

describe("errorDisplayI18nKey", () => {
  it("maps log_file_too_large to the logs toast key", () => {
    expect(errorDisplayI18nKey(new RpcError("log_file_too_large", "too big"))).toBe(
      "toast.logs_file_too_large",
    );
  });

  it("maps internal_error to the generic internal key", () => {
    expect(errorDisplayI18nKey(new RpcError("internal_error", "panic"))).toBe("error.internal");
    expect(errorDisplayI18nKey(new RpcError("not_implemented", "stub"))).toBe(
      "error.not_implemented",
    );
    expect(errorDisplayI18nKey(new RpcError("open_path_failed", "xdg-open"))).toBe(
      "modal.file_manager.toast.open_system_failed",
    );
    expect(errorDisplayI18nKey(new RpcError("open_terminal_failed", "no terminal"))).toBe(
      "modal.file_manager.toast.open_terminal_failed",
    );
    expect(errorDisplayI18nKey(new RpcError("vault_deleting", "deleting"))).toBe(
      "error.vault_deleting",
    );
    expect(errorDisplayI18nKey(new RpcError("backup_in_use", "held"))).toBe("error.backup_in_use");
    expect(errorDisplayI18nKey(new RpcError("vault_mount_unsupported", "exfat"))).toBe(
      "error.vault_mount_unsupported",
    );
    expect(errorDisplayI18nKey(new RpcError("plain_leftover", "plain"))).toBe(
      "error.plain_leftover",
    );
  });

  it("maps data folder A/B codes and transport io_error", () => {
    expect(errorDisplayI18nKey(new RpcError("data_folder_not_found", "gone"))).toBe(
      "modal.data_folder_setup.lost",
    );
    expect(errorDisplayI18nKey(new RpcError("io_error", "disk"))).toBe(
      "modal.data_folder_setup.error_io",
    );
    expect(errorDisplayI18nKey(new RpcError("import_archive_not_found", "gone"))).toBe(
      "error.import_archive_not_found",
    );
    expect(errorDisplayI18nKey(new RpcError("import_archive_invalid", "damaged"))).toBe(
      "error.import_archive_invalid",
    );
    expect(errorDisplayI18nKey(new RpcError("import_source_unreadable", "gone"))).toBe(
      "error.import_source_unreadable",
    );
    expect(errorDisplayI18nKey(new RpcError("vault_must_be_closed", "open"))).toBe(
      "error.vault_must_be_closed",
    );
    expect(errorDisplayI18nKey(new RpcError("vault_busy", "held"))).toBe("error.vault_busy");
  });

  it("gives a refusal the text of its reason, when the reason has one", () => {
    const key = (code: string, reason?: string) =>
      errorDisplayI18nKey(new RpcError(code, "refused", { path: "/mnt/usb", reason }));
    expect(key("plain_destination_invalid", "another_vault")).toBe(
      "error.plain_destination_another_vault",
    );
    expect(key("plain_destination_invalid", "not_empty")).toBe("error.plain_destination_invalid");
    expect(key("plain_destination_invalid")).toBe("error.plain_destination_invalid");
    expect(key("plain_folder_unreachable", "too_new")).toBe("error.plain_folder_too_new");
  });

  it("maps insufficient_ram to the free memory key", () => {
    expect(errorDisplayI18nKey(new RpcError("insufficient_ram", "oom"))).toBe(
      "error.insufficient_ram",
    );
    expect(errorDisplayI18nKey(new RpcError("insufficient_ram_export", "oom"))).toBe(
      "error.insufficient_ram_export",
    );
    expect(errorDisplayI18nKey(new RpcError("insufficient_ram_import", "oom"))).toBe(
      "error.insufficient_ram_import",
    );
  });

  it("maps data_folder_switch_busy to the data-folder activity key", () => {
    expect(errorDisplayI18nKey(new RpcError("data_folder_switch_busy", "sessions"))).toBe(
      "modal.data_folder.blocked_vault_activity",
    );
  });

  it("maps data_folder_unreachable to the reconnect key", () => {
    expect(errorDisplayI18nKey(new RpcError("data_folder_unreachable", "unplugged"))).toBe(
      "modal.data_folder_setup.error_unreachable",
    );
  });

  it("says that a disk takes no writes, and what to do", () => {
    expect(errorDisplayI18nKey(new RpcError("disk_read_only", "os error 30"))).toBe(
      "error.disk_read_only",
    );
  });

  it("says that another program holds a file, and what to do", () => {
    expect(errorDisplayI18nKey(new RpcError("file_in_use", "held"))).toBe("error.file_in_use");
  });

  it("maps vault_settings_busy to the settings busy key", () => {
    expect(errorDisplayI18nKey(new RpcError("vault_settings_busy", "quiet"))).toBe(
      "error.vault_settings_busy",
    );
  });

  it("maps an unchanged password or unlock effort to the must-be-different copy", () => {
    expect(errorDisplayI18nKey(new RpcError("password_unchanged", "same"))).toBe(
      "vault.change_password.same_as_current",
    );
    expect(errorDisplayI18nKey(new RpcError("kdf_unchanged", "same"))).toBe(
      "vault.change_kdf.same_as_current",
    );
  });

  it("maps vault_settings_invalid to its own copy", () => {
    expect(errorDisplayI18nKey(new RpcError("vault_settings_invalid", "changes nothing"))).toBe(
      "error.vault_settings_invalid",
    );
  });

  it("returns null for unknown errors", () => {
    expect(errorDisplayI18nKey(new Error("nope"))).toBeNull();
  });
});
