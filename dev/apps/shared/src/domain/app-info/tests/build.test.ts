import { describe, expect, it } from "vitest";
import type { InfoTranslate } from "../../info";
import { createDefaultAppSettings } from "../../app-settings";
import { DATA_FOLDER_LIST_FILE } from "../../data-folder";
import { buildAppInfoSections } from "../build";
import type { AppInfoSnapshot } from "../types";

const t: InfoTranslate = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);

const HERE = "a".repeat(32);

function snapshot(overrides: Partial<AppInfoSnapshot> = {}): AppInfoSnapshot {
  const settings = createDefaultAppSettings();
  return {
    app: { version: "0.1.0-beta", distribution: "dev", versionOffline: true },
    device: { id: HERE, system: "linux" },
    deviceRegistry: { [HERE]: { system: "linux", number: 1, name: "Notebook" } },
    root: {
      status: "found",
      rootPath: "/data",
      source: "row",
      choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
      switch: null,
      awaiting: false,
      fileNotices: [],
      tooNew: [],
    },
    dataFolderList: {
      groups: {
        [HERE]: {
          system: "linux",
          order: ["default", 1],
          next_number: 2,
          rows: [{ number: 1, name: "USB", path: "/data" }],
        },
      },
      inUse: 1,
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
          order: ["beside_data_folder"],
          next_number: 1,
          rows: [],
        },
      },
    },
    backups: settings.backup_folders,
    lastOpenedVault: "notes",
    ...overrides,
  };
}

function fields(sections: ReturnType<typeof buildAppInfoSections>) {
  return Object.fromEntries(
    sections.flatMap((section) => section.fields).map((field) => [field.id, field]),
  );
}

describe("buildAppInfoSections", () => {
  it("names this device by what it runs and the start of its ID, and shows the whole hashed ID", () => {
    const known = buildAppInfoSections(snapshot(), t).find(
      (section) => section.id === "this_device",
    );
    expect(known?.fields.map((field) => [field.id, field.value])).toEqual([
      [
        "device_name",
        t("device.name", {
          device: "Notebook",
          tag: "aaaaa",
        }),
      ],
      ["device_system", "device.system.linux"],
      ["device_id", HERE],
    ]);
    const unknown = buildAppInfoSections(
      snapshot({ device: { id: null, system: "android" } }),
      t,
    ).find((section) => section.id === "this_device");
    expect(unknown?.fields.map((field) => field.value)).toEqual([
      'device.name_unknown {"device":"device.system.android"}',
      "device.system.android",
      "modal.info.value.device_id.unknown",
    ]);
  });

  it("lists its sections in order", () => {
    expect(buildAppInfoSections(snapshot(), t).map((section) => section.id)).toEqual([
      "app",
      "this_device",
      "data_folder",
      "inventory",
      "general",
      "passwords",
      "logging",
      "folders",
      "paths",
    ]);
  });

  it("says how dates and hours are written", () => {
    const { ui } = snapshot();
    const byId = fields(
      buildAppInfoSections(snapshot({ ui: { ...ui, date_order: "year", time_format: "12h" } }), t),
    );
    expect(byId.date_order.value).toBe("modal.app_settings.option.date_order.year");
    expect(byId.time_format.value).toBe("modal.app_settings.option.time_format.12h");
  });

  it("names the data folder in use and counts this device's rows", () => {
    const byId = fields(buildAppInfoSections(snapshot(), t));
    expect(byId.data_folder_in_use.value).toBe("USB");
    expect(byId.data_folder_path.openPath).toBe("/data");
    expect(byId.data_folder_source.value).toBe("modal.info.value.data_folder_source.row");
    expect(byId.rows_here.value).toBe(
      'modal.info.value.rows_here {"data":1,"unlocked":0,"backups":0}',
    );
  });

  it("says when the environment sets the data folder", () => {
    const byId = fields(
      buildAppInfoSections(
        snapshot({
          root: {
            status: "found",
            rootPath: "/env",
            source: "explicit",
            choice: null,
            switch: null,
            awaiting: false,
            fileNotices: [],
            tooNew: [],
          },
        }),
        t,
      ),
    );
    expect(byId.data_folder_in_use.value).toBe("modal.info.value.data_folder_source.explicit");
  });

  it("names the first unlocked and backup folders of this device's lists", () => {
    const byId = fields(buildAppInfoSections(snapshot(), t));
    expect(byId.unlocked_folder_first.value).toBe("folder_list.choice.beside_data_folder");
    expect(byId.unlocked_folders_when_encrypted.value).toBe("modal.info.value.yes");
    expect(byId.backup_folder_first.value).toBe("folder_list.choice.default");
  });

  it("leaves out the encrypted vaults switch and the WinFsp notice where they do not apply", () => {
    const phone = fields(
      buildAppInfoSections(snapshot({ device: { id: HERE, system: "android" } }), t),
    );
    expect(phone.unlocked_folders_when_encrypted).toBeUndefined();
    expect(phone.winfsp).toBeUndefined();
    const windows = fields(
      buildAppInfoSections(snapshot({ device: { id: HERE, system: "windows" } }), t),
    );
    expect(windows.winfsp).toMatchObject({
      href: "https://github.com/winfsp/winfsp",
    });
  });

  it("links to the page on GitHub right after the version, also before the version is read", () => {
    for (const app of [snapshot().app, null]) {
      const [first] = buildAppInfoSections(snapshot({ app }), t);
      expect(first.fields.slice(0, 2).map((field) => field.id)).toEqual(["version", "repository"]);
      expect(first.fields[1]).toEqual({
        id: "repository",
        label: "modal.info.field.repository",
        value: "github.com/vinifen/upriv",
        href: "https://github.com/vinifen/upriv",
      });
    }
  });

  it("opens the third-party notices from the app section on every system", () => {
    for (const system of ["linux", "windows", "android"] as const) {
      const app = buildAppInfoSections(snapshot({ device: { id: HERE, system } }), t).find(
        (section) => section.id === "app",
      );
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
      buildAppInfoSections(
        snapshot({
          root: {
            status: "needs_setup",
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
    const byId = fields(buildAppInfoSections(snapshot(), t));
    expect(byId.app_home.openPath).toBe("/app");
    expect(byId.logs_path.value).toBe("/data/.upriv/logs");
    expect(byId.logs_path.openPath).toBe("/data/.upriv/logs");
    expect(byId.version.openPath).toBeUndefined();
  });

  it("shows each part core has not answered yet as loading, and the rest at once", () => {
    const byId = fields(
      buildAppInfoSections(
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
      "unlocked_folder_first",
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
    const byId = fields(buildAppInfoSections(snapshot({ root: null, dataFolderList: null }), t));
    expect(byId.version.value).toBe("0.1.0-beta");
    expect(byId.version.loading).toBeUndefined();
    expect(byId.data_folder_status.loading).toBe(true);
  });

  it("shows the size of the data folder in use, loading on its own while it is measured", () => {
    const sized = fields(buildAppInfoSections(snapshot(), t));
    expect(sized.data_folder_size.value).toBe("3.22 GB");

    const measuring = fields(buildAppInfoSections(snapshot({ dataFolderBytes: "measuring" }), t));
    expect(measuring.data_folder_size.loading).toBe(true);
    expect(measuring.data_folder_path.loading).toBeUndefined();
    expect(measuring.rows_here.loading).toBeUndefined();

    const failed = fields(buildAppInfoSections(snapshot({ dataFolderBytes: null }), t));
    expect(failed.data_folder_size.value).toBe("—");
  });

  it("names the files renamed aside, loading on its own while they are listed", () => {
    const none = fields(buildAppInfoSections(snapshot(), t));
    expect(none.renamed_files.value).toBe("modal.info.value.renamed_files_none");

    const names = [
      "app_settings.toml.corrupt.20261211120000",
      `${DATA_FOLDER_LIST_FILE}.corrupt.1`,
    ];
    const some = fields(buildAppInfoSections(snapshot({ quarantinedFiles: names }), t));
    expect(some.renamed_files.value).toBe(
      t("modal.info.value.renamed_files", { count: 2, names: names.join(", ") }),
    );

    const reading = fields(buildAppInfoSections(snapshot({ quarantinedFiles: "reading" }), t));
    expect(reading.renamed_files.loading).toBe(true);
    expect(reading.data_folder_size.loading).toBeUndefined();

    const failed = fields(buildAppInfoSections(snapshot({ quarantinedFiles: null }), t));
    expect(failed.renamed_files.value).toBe("—");
  });

  it("names the data folder's files a newer Upriv wrote, one line each, and no vault's", () => {
    expect(fields(buildAppInfoSections(snapshot(), t)).too_new_files.value).toBe(
      "modal.info.value.too_new_files_none",
    );
    const byId = fields(
      buildAppInfoSections(
        snapshot({
          tooNew: [
            { file: "app_settings", formatVersion: 2, readsUpTo: 1 },
            { file: "data_folder_list", formatVersion: 3, readsUpTo: 1 },
            { file: "vault_settings", vaultId: "notes", formatVersion: 2, readsUpTo: 1 },
          ],
        }),
        t,
      ),
    );
    expect(byId.too_new_files.value).toBe(
      [
        t("modal.info.value.too_new_file", { file: "app_settings.toml", version: 2, max: 1 }),
        t("modal.info.value.too_new_file", { file: DATA_FOLDER_LIST_FILE, version: 3, max: 1 }),
      ].join("\n"),
    );
  });

  it("measures no data folder before Setup made one", () => {
    const byId = fields(
      buildAppInfoSections(
        snapshot({
          root: {
            status: "needs_setup",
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
      buildAppInfoSections(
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
