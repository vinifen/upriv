# Desktop platform adapters

Real `AppServices` implementations that call `upriv-daemon` via `desktopInvokeRaw()` / `rpc*.ts`.

## Live adapters

| Service       | Desktop                                                      |
| ------------- | ------------------------------------------------------------ |
| `dataFolder`  | `data_folder_*` RPCs + `pick_directory`                      |
| `appSettings` | `app_settings_get` / `app_settings_save`                     |
| `logs`        | `log_list` / `log_get` / `log_delete`                        |
| `vault`       | list / create / import / settings / rename / delete / export |
| `lifecycle`   | `vault_open` / `vault_close`                                 |
| `vaultGroups` | group list / create / update / delete / reorder              |
| `filesystem`  | `vault_fs_*` (in-app file manager)                           |
| `backups`     | `backup_*` (ciphertext `backups/<stamp>-<id>.zip`)           |
| `createVault` | `pick_file` + `vault_import_probe`                           |

`createServices()` always returns `createDesktopServices()`. Vault calls need the Electron preload.

## Layout

```text
platform/desktop/
├── README.md
├── createDesktopServices.ts
└── services/
    ├── appSettingsService.ts
    ├── backupService.ts
    ├── createVaultService.ts
    ├── logService.ts
    ├── vaultFileSystemService.ts
    ├── vaultGroupService.ts
    ├── vaultLifecycleService.ts
    ├── dataFolderService.ts
    └── vaultService.ts
```

### Where Default is

| Launch                           | `UPRIV_DISTRIBUTION` | App home                         | Default                                         |
| -------------------------------- | -------------------- | -------------------------------- | ----------------------------------------------- |
| Unpackaged Electron              | `dev`                | `upriv/dev/`                     | `.upriv` in the app home, else its Upriv folder |
| Packaged AppImage / portable exe | `portable`           | Beside the downloaded file / exe | `.upriv` in the app home, else its Upriv folder |
| Packaged `.deb` / NSIS / system  | `installed`          | User data dir                    | `.upriv` in the app home, else its Upriv folder |
| Daemon without Electron env      | inferred             | writable exe dir or user data    | `.upriv` in the app home, else its Upriv folder |

The app home holds the data folder list (`.upriv-data-folders.toml`), every device's group. A device with no group uses Default, so a portable copy opens the data folder beside it on any machine. A Windows NSIS install is **installed** even when its folder is writable, so no data folder is created inside the directory the uninstaller deletes; one a portable copy left there moves, with its backups, into the Upriv folder of the user data dir at launch.

**Strict vs loose:** Electron always sets `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR` when unpackaged or packaged, so Default is in that exact folder (its `.upriv`, else its Upriv folder's) — a `.upriv` in any other folder next to the AppImage is **not** picked up; add it as a row of the list instead. The upward walk (`discover_data_folder_upward`) is the fallback only when the env is absent.

### RPC naming convention

- **Settings payload** (`app_settings_get` result / nested `settings` on save): **snake_case** nested keys (`ui`, `logging`, `app`, `unlocked_folders`, `backups`).
- **Data folder command params** (`data_folder_resolve`, `data_folder_list`, `data_folder_apply`, `data_folder_search`): **camelCase** (`explicitPath`).
- **`app_settings_save` envelope:** `{ "settings": { … }, "lists": { … } }`. The folder lists inside `settings` are not read: `lists` carries what changed in them (`AppListChanges`), and core applies that to the file it reads again.
