import { describe, expect, it } from "vitest";
import type { InfoTranslate } from "../../info";
import { createDefaultAppSettings } from "../../app-settings";
import { DATA_FOLDER_LIST_FILE } from "../../data-folder";
import { buildSystemInfoSections } from "../build";
import type { SystemInfoSnapshot } from "../types";

const t: InfoTranslate = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);

const HERE = "a".repeat(32);

function snapshot(overrides: Partial<SystemInfoSnapshot> = {}): SystemInfoSnapshot {
  const settings = createDefaultAppSettings();
  return {
    app: { version: "0.1.0-beta", distribution: "dev", versionOffline: true },
    device: { id: HERE, system: "linux", os: "Ubuntu 24.04.5 LTS" },
    osNames: { [HERE]: "Ubuntu 24.04.5 LTS" },
    root: { status: "found", rootPath: "/data", source: "row", fileNotices: [], tooNew: [] },
    dataFolderList: {
      osNames: {},
      groups: {
        [HERE]: {
          system: "linux",
          selected: 1,
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/data" }],
        },
      },
      defaultFolder: "/app",
      explicit: null,
    },
    dataFolderBytes: 3 * 1024 * 1024 * 1024,
    quarantinedFiles: [],
    tooNew: [],
    inventory: { vaultsTotal: 3, vaultsOpen: 1, groupsTotal: 2 },
    ui: settings.ui,
    passwords: settings.passwords,
    logging: settings.logging,
    unlockedFolders: {
      when_encrypted: true,
      devices: {
        [HERE]: {
          system: "linux",
          selected: "beside_data_folder",
          next_number: 1,
          rows: [],
        },
      },
    },
    backups: settings.backups,
    lastOpenedVault: "notes",
    ...overrides,
  };
}

function fields(sections: ReturnType<typeof buildSystemInfoSections>) {
  return Object.fromEntries(
    sections.flatMap((section) => section.fields).map((field) => [field.id, field]),
  );
}

describe("buildSystemInfoSections", () => {
  it("names this device by what it runs and the start of its ID, and shows the whole hashed ID", () => {
    const known = buildSystemInfoSections(snapshot(), t).find(
      (section) => section.id === "this_device",
    );
    expect(known?.fields.map((field) => [field.id, field.value])).toEqual([
      [
        "device_name",
        t("device.name", {
          device: t("device.os_and_system", {
            os: "Ubuntu 24.04.5 LTS",
            system: "device.system.linux",
          }),
          tag: "aaaaa",
        }),
      ],
      ["device_system", "device.system.linux"],
      ["device_os", "Ubuntu 24.04.5 LTS"],
      ["device_id", HERE],
    ]);
    const unknown = buildSystemInfoSections(
      snapshot({ device: { id: null, system: "android", os: null } }),
      t,
    ).find((section) => section.id === "this_device");
    expect(unknown?.fields.map((field) => field.value)).toEqual([
      'device.name_unknown {"device":"device.system.android"}',
      "device.system.android",
      "modal.info.value.device_os.none",
      "modal.info.value.device_id.unknown",
    ]);
  });

  it("keeps the name this device wrote before through a run that could not read its OS", () => {
    const fieldsById = fields(
      buildSystemInfoSections(snapshot({ device: { id: HERE, system: "linux", os: null } }), t),
    );
    expect(fieldsById.device_name.value).toContain("Ubuntu 24.04.5 LTS");
    expect(fieldsById.device_os.value).toBe("modal.info.value.device_os.none");
  });

  it("lists its sections in order", () => {
    expect(buildSystemInfoSections(snapshot(), t).map((section) => section.id)).toEqual([
      "app",
      "this_device",
      "data_folder",
      "inventory",
      "preferences",
      "passwords",
      "logging",
      "folders",
      "paths",
    ]);
  });

  it("names the data folder in use and counts this device's rows", () => {
    const byId = fields(buildSystemInfoSections(snapshot(), t));
    expect(byId.data_folder_in_use.value).toBe("USB");
    expect(byId.data_folder_path.openPath).toBe("/data");
    expect(byId.data_folder_source.value).toBe("modal.info.value.data_folder_source.row");
    expect(byId.rows_here.value).toBe(
      'modal.info.value.rows_here {"data":1,"unlocked":0,"backups":0}',
    );
  });

  it("says when the environment sets the data folder", () => {
    const byId = fields(
      buildSystemInfoSections(
        snapshot({
          root: {
            status: "found",
            rootPath: "/env",
            source: "explicit",
            fileNotices: [],
            tooNew: [],
          },
        }),
        t,
      ),
    );
    expect(byId.data_folder_in_use.value).toBe("modal.info.value.data_folder_source.explicit");
  });

  it("names the unlocked and backup folders in use", () => {
    const byId = fields(buildSystemInfoSections(snapshot(), t));
    expect(byId.unlocked_folder_in_use.value).toBe("folder_list.choice.beside_data_folder");
    expect(byId.unlocked_folders_when_encrypted.value).toBe("modal.info.value.yes");
    expect(byId.backup_folder_in_use.value).toBe("folder_list.choice.data_folder");
  });

  it("leaves out the encrypted vaults switch and the WinFsp notice where they do not apply", () => {
    const phone = fields(
      buildSystemInfoSections(snapshot({ device: { id: HERE, system: "android", os: null } }), t),
    );
    expect(phone.unlocked_folders_when_encrypted).toBeUndefined();
    expect(phone.winfsp).toBeUndefined();
    const windows = fields(
      buildSystemInfoSections(snapshot({ device: { id: HERE, system: "windows", os: null } }), t),
    );
    expect(windows.winfsp).toMatchObject({
      href: "https://github.com/winfsp/winfsp",
    });
  });

  it("opens the third-party notices from the app section on every system", () => {
    for (const system of ["linux", "windows", "android"] as const) {
      const app = buildSystemInfoSections(
        snapshot({ device: { id: HERE, system, os: null } }),
        t,
      ).find((section) => section.id === "app");
      expect(app?.fields.find((field) => field.id === "third_party_notices")).toEqual({
        id: "third_party_notices",
        label: "modal.info.field.third_party_notices",
        value: "modal.info.value.third_party_notices",
        opens: "third_party_notices",
      });
    }
  });

  it("shows Setup without a root path", () => {
    const byId = fields(
      buildSystemInfoSections(
        snapshot({
          root: {
            status: "needs_setup",
            defaultDataFolderAnchor: "/app",
            distribution: "dev",
            ended: [],
            fileNotices: [],
            tooNew: [],
          },
        }),
        t,
      ),
    );
    expect(byId.data_folder_status.value).toBe("modal.info.value.data_folder_status.needs_setup");
    expect(byId.data_folder_path).toBeUndefined();
  });

  it("attaches open paths for absolute locations", () => {
    const byId = fields(buildSystemInfoSections(snapshot(), t));
    expect(byId.app_home.openPath).toBe("/app");
    expect(byId.logs_path.value).toBe("/data/.upriv/logs");
    expect(byId.logs_path.openPath).toBe("/data/.upriv/logs");
    expect(byId.version.openPath).toBeUndefined();
  });

  it("shows each part core has not answered yet as loading, and the rest at once", () => {
    const byId = fields(
      buildSystemInfoSections(
        snapshot({ app: null, device: null, root: null, dataFolderList: null }),
        t,
      ),
    );
    for (const id of [
      "version",
      "device_name",
      "data_folder_in_use",
      "data_folder_status",
      "rows_here",
      "unlocked_folder_in_use",
      "app_home",
      "logs_path",
    ]) {
      expect(byId[id].loading).toBe(true);
    }
    expect(byId.vaults_total.loading).toBeUndefined();
    expect(byId.vaults_total.value).toBe("3");
    expect(byId.winfsp).toBeUndefined();
  });

  it("fills the version as soon as it lands, before the data folder answers", () => {
    const byId = fields(buildSystemInfoSections(snapshot({ root: null, dataFolderList: null }), t));
    expect(byId.version.value).toBe("0.1.0-beta");
    expect(byId.version.loading).toBeUndefined();
    expect(byId.data_folder_status.loading).toBe(true);
  });

  it("shows the size of the data folder in use, loading on its own while it is measured", () => {
    const sized = fields(buildSystemInfoSections(snapshot(), t));
    expect(sized.data_folder_size.value).toBe("3.00 GB");

    const measuring = fields(
      buildSystemInfoSections(snapshot({ dataFolderBytes: "measuring" }), t),
    );
    expect(measuring.data_folder_size.loading).toBe(true);
    expect(measuring.data_folder_path.loading).toBeUndefined();
    expect(measuring.rows_here.loading).toBeUndefined();

    const failed = fields(buildSystemInfoSections(snapshot({ dataFolderBytes: null }), t));
    expect(failed.data_folder_size.value).toBe("—");
  });

  it("names the files renamed aside, loading on its own while they are listed", () => {
    const none = fields(buildSystemInfoSections(snapshot(), t));
    expect(none.renamed_files.value).toBe("modal.info.value.renamed_files_none");

    const names = ["settings.toml.corrupt.20261211120000", `${DATA_FOLDER_LIST_FILE}.corrupt.1`];
    const some = fields(buildSystemInfoSections(snapshot({ quarantinedFiles: names }), t));
    expect(some.renamed_files.value).toBe(
      t("modal.info.value.renamed_files", { count: 2, names: names.join(", ") }),
    );

    const reading = fields(buildSystemInfoSections(snapshot({ quarantinedFiles: "reading" }), t));
    expect(reading.renamed_files.loading).toBe(true);
    expect(reading.data_folder_size.loading).toBeUndefined();

    const failed = fields(buildSystemInfoSections(snapshot({ quarantinedFiles: null }), t));
    expect(failed.renamed_files.value).toBe("—");
  });

  it("names the data folder's files a newer Upriv wrote, one line each, and no vault's", () => {
    expect(fields(buildSystemInfoSections(snapshot(), t)).too_new_files.value).toBe(
      "modal.info.value.too_new_files_none",
    );
    const byId = fields(
      buildSystemInfoSections(
        snapshot({
          tooNew: [
            { file: "settings", formatVersion: 2, readsUpTo: 1 },
            { file: "data_folder_list", formatVersion: 3, readsUpTo: 1 },
            { file: "config", vaultId: "notes", formatVersion: 2, readsUpTo: 1 },
          ],
        }),
        t,
      ),
    );
    expect(byId.too_new_files.value).toBe(
      [
        t("modal.info.value.too_new_file", { file: "settings.toml", version: 2, max: 1 }),
        t("modal.info.value.too_new_file", { file: DATA_FOLDER_LIST_FILE, version: 3, max: 1 }),
      ].join("\n"),
    );
  });

  it("measures no data folder before Setup made one", () => {
    const byId = fields(
      buildSystemInfoSections(
        snapshot({
          root: {
            status: "needs_setup",
            defaultDataFolderAnchor: "/app",
            distribution: "dev",
            ended: [],
            fileNotices: [],
            tooNew: [],
          },
        }),
        t,
      ),
    );
    expect(byId.data_folder_size).toBeUndefined();
  });

  it("reports password clipboard timeout and generated password lengths with entropy", () => {
    const byId = fields(
      buildSystemInfoSections(
        snapshot({
          passwords: {
            clipboard_clear_seconds: 60,
            generated_vault_length: 18,
            generated_seven_zip_length: 20,
          },
        }),
        t,
      ),
    );
    expect(byId.password_clipboard_clear_seconds.value).toBe(
      'modal.info.value.seconds {"seconds":"60"}',
    );
    expect(byId.password_generated_vault_length.value).toBe(
      'modal.info.value.password_length {"length":"18","bits":"110"}',
    );
    expect(byId.password_generated_seven_zip_length.value).toBe(
      'modal.info.value.password_length {"length":"20","bits":"122"}',
    );
  });
});
