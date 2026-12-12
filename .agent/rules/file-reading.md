# Reading Upriv's own files

How core reads and writes the files it keeps: settings, records, and proofs. Code: `upriv-core` `config/tolerant.rs` (the reader), `config/file_notices.rs` (the toasts), `paths::quarantine_corrupt_file`.

## Three classes

**Settings** — `settings.toml`, `config.toml` (except its marks), `vault_groups.toml`, `.upriv-data-folders.toml`.
- A key Upriv does not know is ignored, and removed at the next save.
- A value that does not read takes that field's default. A bad row is fixed when it can be, otherwise dropped.
- A file that does not parse is quarantined: renamed to `<name>.corrupt.<stamp>` (`_2`, `_3` when taken), started over with its defaults, and a toast says so.

**Records** — `state.json`, `persistence.json`, and the `[deleting]` and `[importing]` marks of `config.toml`.
- A key Upriv does not know is ignored.
- A record holding a value that does not read is never acted on and leaves at its file's next write. A plain-text record keeps its vault locked on every device until the person forgets it; a backup record keeps the zip it names.
- A file that does not parse is quarantined before anything writes it, started empty, and a toast says so.

**Proofs** — `vault.header`, the index files, the key copies, `positions.json`, `.upriv-meta/backup.json`, `.upriv-plain`, `.upriv-unlocked-id`, locks.
- Read strictly: their strictness is the protection (tokens, keys, hashes). Each failure lands on the safe side.

## Rules for every class

- **A read never writes**, except: quarantining a file that does not parse; writing the defaults of a missing `settings.toml` (only the Gate's resolve and an apply, never a lookup a request or a log line makes) or of a missing `config.toml`; and `recover_vault_dir`'s rewrite of an id that differs from its folder.
- An I/O error is not a parse error: nothing is quarantined, and the error stays an I/O error.
- A file with no key at all (empty, or only comments) counts as missing.
- Corrections are logged once per launch per file (`file_read_corrected`): counts and Upriv's own field paths, never a value, never the name of an unknown key.
- A default never lands on the side that does less: with no `content_hash` the next close backs up, with no `spans_overwritten_save` that close overwrites every dead span, with no Overwriting mode the mode is `keys`.
- Words: a file that does not parse is "quarantined" in code and logs, and "renamed" in toasts. A missing settings file written again with its defaults is "missing". Never call a file corrupt or damaged when it is only one Upriv does not recognize, and leave what is not Upriv's untouched.

## The warning

Every settings file starts with its title line, then:

```
# Written by Upriv. Edit only while Upriv is closed: anything Upriv does not
# know is removed for good the next time it saves this file, and a file that
# no longer reads as TOML is renamed with .corrupt and started over.
```

Titles: `# Upriv settings of this data folder.` (`settings.toml`), `# Upriv settings of this vault.` (`config.toml`), `# Upriv vault groups of this data folder.` (`vault_groups.toml`), `# Upriv data folder list. Not a vault; holds no secrets.` (`.upriv-data-folders.toml`). The records carry none: JSON has no comments, and nobody is meant to edit them.

## `format_version`

- One name in every file: a top-level key (the first key of a JSON file), or the four bytes after a binary file's magic.
- A number says what its file holds. A later Upriv raises it only when it writes something new into that file, and writes the lowest number that holds what the file holds.
- An Upriv reads a number up to its own. It never reads further, writes, renames, moves, quarantines, or deletes a file with a higher one, whoever asks (`file_too_new`), and every save checks its file's number first, under the file's lock where it has one.
- A newer file stops only what needs it, and the UI says "Needs a newer Upriv".
- The store has one number, the header's, raised first. The index files, the key copies, and `positions.json` carry it, and every AAD binds it under the header's names. Another store file whose number is not its header's is damage.
- A file keeps its name, its syntax, and the place of its number; a change of syntax takes a new file name.

## Other files of Upriv's

- `<name>.tmp.<pid>.<nonce>`: one atomic write not finished. The first write of `<name>` in a run removes the ones another process left; in a mode that overwrites, a header's or an index's is erased first.
- `<name>.old.<pid>.<nonce>`: a replaced header or index file waiting for its overwrite (Windows and storage-access folders).
- On Linux and macOS every file Upriv makes is owner-only (`0600`); only a file the person takes out (a store `.zip`, a `.7z`, a backup export, Export data folder) takes the system's mode (`File::create_shared`).
- Times inside files are RFC 3339 UTC with milliseconds, under keys ending in `_at`. The compact `YYYYMMDDHHmmss` stamp appears only in file names.

## Do not

- Write a file while reading it, beyond the exceptions above.
- Act on a record that did not read, or drop one to "fix" its file.
- Read a proof leniently.
- Log a value, or the name of a key Upriv does not know.
- Touch a file whose `format_version` is higher than this Upriv's.
