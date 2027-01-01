# Reading Upriv's own files

How core reads and writes the files it keeps: settings, records, and proofs. Code: `upriv-core` `settings/tolerant.rs` (the reader), `settings/file_notices.rs` (the toasts), `paths::quarantine_corrupt_file`.

## Three classes

**Settings** — `app_settings.toml`, `vault_settings.toml` (except its marks), `vault_groups.toml`, `.upriv-data-folders.toml`.
- A key Upriv does not know is ignored and removed on entry or save.
- On startup, a data folder switch or a return after a loss, save only TOML files whose reads reported fixes. Only clean idle vaults with a store, no creation marker and no conflicting ID. After staging, compare the original bytes under the same lock as replacement and quarantine. Skip links, newer files and files that changed. A failed cleanup does not block entry. Ordinary reads never trigger this pass.
- A value that does not read takes that field's default. A bad row is fixed when it can be, otherwise dropped.
- Drop a line that is invalid UTF-8 or breaks TOML. A broken section header takes its section with it so the keys cannot land in the preceding section. Keep every readable setting without a toast. Restore any lost `[deleting]` or `[importing]` mark from the original text with its defaults.
- Quarantine only when the damaged file yields no usable table. Rename it to `<name>.corrupt.<stamp>` (`_2`, `_3` when taken), start over with its defaults, and show a toast.

**Records** — `deleting.json`, `state.json`, `persistence.json`, and the `[deleting]` and `[importing]` marks of `vault_settings.toml`.
- A key Upriv does not know is ignored.
- A record holding a value that does not read is never acted on and leaves at its file's next write. A plain-text record keeps its vault locked on every device until the person forgets it; a backup record keeps the zip it names.
- The presence of `.upriv/deleting.json` blocks entry even when its body is damaged. Continue reads `overwrite` (default `keys`), `outside_backups` (default `false`), and `identities` (each vault's identity; an entry that does not read is absent, and that vault's identity is read again from its store). A newer or unreadable body uses the defaults and no identity. Never quarantine this mark.
- For other records, invalid JSON, including invalid UTF-8 or a wrong file shape, is quarantined with its bytes intact before anything writes it. The file starts empty and a toast says so.

**Proofs** — `vault.header`, the index files, the key copies, `positions.json`, `.upriv-meta/upriv-backup.json`, `.upriv-plain`, `.upriv-folder.toml`, locks.
- Read strictly: their strictness is the protection (tokens, keys, hashes). Each failure lands on the safe side.
- `.upriv-folder.toml` holds a proof and a label. Its `id` reads strictly, and a file with no ID Upriv writes says nothing. Its `name` never makes the ID invalid: it is trimmed, cut at 80 characters, and loses its control characters. The next use of the folder writes a file that says nothing again.

## Rules for every class

- **A read never writes** except to quarantine an unreadable file, write the defaults of a missing `app_settings.toml` (only the Gate's resolve and an apply) or `vault_settings.toml`, or correct an id that differs from its folder in `recover_vault_dir`.
- Before quarantine, check that the path still holds a regular file with the failed bytes. A replacement gets a fresh read, up to three reads in total. A link, a special file or a file that keeps changing stays untouched.
- An I/O error is not a parse error: nothing is quarantined, and the error stays an I/O error.
- A file with no key at all (empty, or only comments) counts as missing.
- Log corrections only for a successful read, once per launch per file (`file_read_corrected`). Report counts including `lines` and Upriv's own field paths. Never log a value, a dropped line or the name of an unknown key. A data folder switch resets correction and record notices.
- A default never lands on the side that does less: a `vault_settings.toml` that does not say both `[backup] retention` and `keep_last` keeps every backup (`keep_all`) until a save says them again, with no `index_hash` on the zips' records the next close backs up, with no `spans_overwritten_save` that close overwrites every dead span, with no Overwriting mode the mode is `keys`.
- An unreadable file moved aside is "quarantined" in code and logs, and "renamed" in toasts. A missing settings file written again with its defaults is "missing". Suppress only the first recreation notice after quarantine. Leave unrecognized files untouched.

## The warning

Every settings file starts with its title line, then:

```
# Written by Upriv. Edit only while Upriv is closed. At startup, on data
# folder selection or on save, Upriv removes unknown keys and broken lines.
# A broken section title removes its whole section. If nothing can be read,
# Upriv renames the file with .corrupt and starts over.
```

The `vault_settings.toml` a copy of a vault carries (in a store `.zip`, a backup, or a `.upriv-meta/`) has its own warning:

```
# Written by Upriv. A copy of the vault's settings, read when a vault is made
# from it. Lines that cannot be read are left out.
```

A comment inside a file sits right above the section it explains: the two folder lists of `app_settings.toml`, and `[storage]` of a vault's own `vault_settings.toml` (never a copy's). That section is written on its own, after its comment (`SettingsBody`); nothing looks for a section's title in finished text.

Titles: `# Upriv settings of this data folder.` (`app_settings.toml`), `# Upriv settings of this vault.` (`vault_settings.toml`), `# Upriv vault groups of this data folder.` (`vault_groups.toml`), `# Upriv data folder list. Not a vault; holds no secrets.` (`.upriv-data-folders.toml`). The records carry none: JSON has no comments, and nobody is meant to edit them. `.upriv-folder.toml` has one line of its own: `# Written by Upriv. The ID and name of this backups folder.` (or `data folder`, or `unlocked folder`).

## `format_version`

- One name in every file: a top-level key (the first key of a JSON file), or the four bytes after a binary file's magic.
- A missing number reads as 1. A number no Upriv writes (0, a fraction, a negative number, text) reads as 1 in a settings or records file. A proof with one does not read.
- A number says what its file holds. A later Upriv raises it only when it writes something new into that file, and writes the lowest number that holds what the file holds.
- An Upriv reads a number up to its own. It stops reading at a higher number and protects the file from writes, renames, moves, quarantine and deletion (`file_too_new`), and every save checks its file's number first, under the file's lock where it has one.
- Only an explicit Delete data folder may remove newer files inside the chosen `.upriv`, its vaults' zips in `upriv-backups/` beside it, and the `.upriv-folder.toml` of each Upriv folder it removes. Both overwrite modes cover those files in full. The list file and outside backups remain protected. Overwrite files erases any file the person chose there, a newer one too.
- A newer file stops only what needs it, and the UI says "Needs a newer Upriv".
- The store has one number, the header's, raised first. The index files, the key copies, and `positions.json` carry it, and every AAD binds it under the header's names. Another store file whose number is not its header's is damage.
- A file keeps its name, its syntax, and the place of its number; a change of syntax takes a new file name.

## Other files of Upriv's

- `<name>.tmp.<pid>.<nonce>`: one atomic write not finished. The first write of `<name>` in a run removes the ones another process left; in a mode that overwrites, a header's or an index's is erased first.
- `<name>.old.<pid>.<nonce>`: a replaced header or index file waiting for its overwrite (Windows and storage-access folders).
- On Linux and macOS every file Upriv makes is owner-only (`0600`); only an encrypted file the person takes out (a store `.zip`, a `.7z` with a password, a backup export, Export data folder) takes the system's mode (`OpenOptions::shared`).
- Times inside files are RFC 3339 UTC with milliseconds, under keys ending in `_at`. The compact `YYYYMMDDHHmmss` stamp appears only in file names.

## Do not

- Write a file while reading it, beyond the exceptions above.
- Act on a record that did not read, or drop one to "fix" its file.
- Read a proof leniently.
- Log a value, or the name of a key Upriv does not know.
- Touch a newer file outside those two exceptions, Delete data folder and Overwrite files.
