# Upriv export settings

**Your files are in the folder next to `.upriv-meta/`.**

When you import this archive, Upriv reads the optional settings in this folder. It leaves the folder out of the new vault.

## What Upriv can restore

Depending on the export options you chose, this folder may contain any of the following files.

- **`vault_settings.toml`** contains the vault settings.
- **`export.json`** records the unlock effort used to open the original vault. Upriv uses that value as the initial unlock effort for the new vault.
- **`.upriv-workspace.json`** saves your File Manager layout, including open tabs, expanded folders, and view settings.

**Leave these files unchanged.** You can still import your files if any or all of these settings are missing.
