# Upriv data folder

This folder contains your vaults, Upriv settings, and local backups.

**Deleting this folder permanently removes all vaults and backups stored here.**

## What's inside

- **`.upriv/`** contains your encrypted vaults, settings, and logs. Editing, moving, or deleting individual files here can permanently damage a vault.
- **`upriv-backups/`** contains ZIP backups organized by vault. Upriv creates this folder on the first local backup. The vault contents stay encrypted inside each ZIP. In each vault's folder, Upriv deletes the oldest backups in `rotating/` by itself and never the ones in `saves/`.
- **`upriv-unlocked/`** lets other apps access files from vaults you unlock here. In plain-text mode, those files remain on disk in plain text until you lock the vault.

## How to move or copy your data

1. Lock your vaults and quit Upriv.
2. Move or copy this entire folder, including the hidden `.upriv/` folder.
3. Open Upriv and choose the new location under the **gear menu → Data folder**.

Backups stored elsewhere stay in their original locations.
