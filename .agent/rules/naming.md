# Names

One word for each thing, in code, files, texts, and docs. A name says whose a thing is and what it holds, also when it is read alone: in a log line, in a `.zip`, in an error.

## The words

| Word | Means |
|------|-------|
| **App** | Upriv as a whole, in the data folder in use |
| **Vault** | One vault |
| **Vault group** | Vaults listed together (`vault_groups.toml`). **Device group** is one device's part of a folder list |
| **System** | The operating system, and nothing else (`system = "linux"`) |
| **Settings** | What the person chooses and Upriv keeps |
| **Carried** | Settings that travel with a copy of a vault: in a `.zip`, a `.7z`, a backup, or a vault's folder |
| **Initial settings** | What the person chooses before a data folder is in use |
| **Folder list** | One of the three per-device lists: `data_folder`, `unlocked_folder`, `backup_folder` |
| **Upriv folder** (`upriv_folder`) | The folder Upriv makes in the place the person chose: `.upriv`, `upriv-backups`, `upriv-unlocked`. The folder named `Upriv` around a `.upriv` is "the folder named Upriv" |
| **Default folder** (`default`) | The fixed choice at the end of the data folder and backup lists |

## The names

| Where | App | Vault |
|-------|-----|-------|
| File | `app_settings.toml` | `vault_settings.toml`, the same name inside a copy |
| Rust | `settings/app_settings/`, `AppSettings` | `settings/vault_settings/`, `VaultSettings` |
| TypeScript | `domain/app-settings`, `AppSettings` | `domain/vault-settings`, `VaultSettings` |
| RPC | `app_settings_get`, `app_settings_save` | `vault_settings_get`, `vault_settings_save` |
| Errors | the generic `io_error`, `file_too_new`, … | `vault_settings_busy`, `vault_settings_invalid` |
| Log events | `app_settings_saved` | `vault_settings_id_repaired` |
| File kind (notices, logs, too new) | `app_settings` | `vault_settings` |
| i18n keys | `modal.app_settings.*` | `modal.vault_settings.*` |
| Window | App settings, Configurações do aplicativo, Configuración de la aplicación | Vault settings, Configurações do cofre, Configuración de la bóveda |
| Item in its Settings menu | App, Aplicativo, Aplicación | General, Geral, General (its screen's title: General settings, Configurações gerais, Configuración general) |

A screen about the app lives in `features/app/`, one about a vault in `features/vaults/`.

## Rules

1. **Settings is the only word for settings.** No "config", "prefs", or "preferences" in a name, a text, or a comment.
2. **A tool keeps its own words:** `tsconfig.json`, `vite.config.mjs`, `.cargo/config.toml`, `git config`, Electron's `webPreferences`, Gradle's `signingConfigs`, UniFFI's `Config`.
3. **A name goes everywhere at once:** the file, the module, the type, the RPC, the error, the i18n key, and the docs ([Greenfield](../../AGENTS.md#greenfield--the-code-only-knows-the-current-behavior) rule 4).
4. **Files.** What Upriv keeps inside `.upriv/` is written with underscores (`vault_groups.toml`). What it leaves outside starts with `.upriv-` and takes hyphens (`.upriv-data-folders.toml`). `.upriv-folder.toml` is the one prefixed file inside `.upriv/`: it has the same name in every folder it identifies.
5. **A new setting** goes under the section of what it changes, and what the vault list keeps goes under `[ui]`.

## Do not

- Call an app screen, setting, or key "system".
- Name a file or a type with only one of the two halves (`settings.toml`, `vault.toml`, `Settings`).
- Keep two words for one thing because one of them is in another layer.
