//! The names no new vault takes. A vault's id is the folder form of its name
//! ([`vault_id_of`]), so a name is taken when its folder would be one that
//! something else already holds.
//!
//! Ids are compared by [`vault_id_key`], on every system: two ids that
//! Windows takes for one folder are one name on Linux too, since a data
//! folder moves between them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::vault_folder_is_free;
use crate::error::{NameHolder, Result, TakenName, UprivError};
use crate::folder_list::backup_dirs::holds_nothing_of_the_persons;
use crate::paths::listing::folders_through;
use crate::paths::{vault_id_key, vault_id_of, DataFolder};
use crate::settings::vault_settings::{
    load_vault_settings_readonly, normalize_and_validate_display_name, VaultSettings,
    VAULT_SETTINGS_FILE_NAME,
};

/// What stands where a vault of its id would.
struct Holder {
    id: String,
    key: String,
    /// The vault's folder; `None` for a folder of `upriv-backups/`.
    vault_dir: Option<PathBuf>,
}

impl Holder {
    fn new(id: String, vault_dir: Option<PathBuf>) -> Self {
        Self {
            key: vault_id_key(&id),
            id,
            vault_dir,
        }
    }

    fn taken(self) -> TakenName {
        let by = match &self.vault_dir {
            Some(dir) => NameHolder::Vault {
                name: name_of(dir, &self.id),
            },
            None => NameHolder::BackupsFolder,
        };
        TakenName { id: self.id, by }
    }
}

/// The name of the vault at `dir`, read with nothing written, or its id while
/// no file of it gives one.
fn name_of(dir: &Path, id: &str) -> String {
    load_vault_settings_readonly(dir)
        .ok()
        .flatten()
        .map(|settings| settings.vault.display_name)
        .unwrap_or_else(|| id.to_string())
}

/// Every vault folder of `root`, then every entry of its `upriv-backups/`. A
/// folder a create or a delete left with nothing in it holds no name, and
/// neither does a folder of `upriv-backups/` with nothing of the person's.
fn holders(root: &DataFolder) -> Result<Vec<Holder>> {
    let id_at = |path: &Path| Some(path.file_name()?.to_str()?.to_string());
    let mut holders = Vec::new();
    for dir in folders_through(&root.vaults_dir())? {
        if let Some(id) = id_at(&dir).filter(|_| !vault_folder_is_free(&dir)) {
            holders.push(Holder::new(id, Some(dir)));
        }
    }
    // One that is missing or cannot be read holds nothing back.
    if let Ok(entries) = crate::host_fs::read_dir(root.backups_folder()) {
        for path in entries.flatten().map(|entry| entry.path()) {
            if let Some(id) = id_at(&path).filter(|_| !holds_nothing_of_the_persons(&path)) {
                holders.push(Holder::new(id, None));
            }
        }
    }
    Ok(holders)
}

/// The names taken in `root` that none of `listed`, the ids of the vaults the
/// answer already names, holds.
pub fn taken_names(root: &DataFolder, listed: &[&str]) -> Result<Vec<TakenName>> {
    let listed: HashSet<String> = listed.iter().map(|id| vault_id_key(id)).collect();
    Ok(holders(root)?
        .into_iter()
        .filter(|holder| !listed.contains(&holder.key))
        .map(Holder::taken)
        .collect())
}

/// What holds `id`, unless that is the vault whose folder is `own` or its
/// backups.
fn holder_of(root: &DataFolder, id: &str, own: Option<&Path>) -> Result<Option<Holder>> {
    let key = vault_id_key(id);
    let own_key = own
        .and_then(|dir| dir.file_name()?.to_str())
        .map(vault_id_key);
    Ok(holders(root)?.into_iter().find(|holder| {
        let is_own = match &holder.vault_dir {
            Some(dir) => Some(dir.as_path()) == own,
            None => own_key.as_ref() == Some(&holder.key),
        };
        holder.key == key && !is_own
    }))
}

/// Refuse `id` for a new vault, or for the one whose folder is `own`, while
/// something else holds it (`vault_name_taken`, with what), or where the data
/// folder's drive would lose its letters.
pub(super) fn refuse_taken(root: &DataFolder, id: &str, own: Option<&Path>) -> Result<()> {
    if !id.is_ascii() && crate::volumes::loses_letters(&root.vaults_dir()) {
        return Err(UprivError::VaultNameNotOnDrive);
    }
    match holder_of(root, id, own)? {
        Some(holder) => Err(UprivError::VaultNameTaken(holder.taken())),
        None => Ok(()),
    }
}

/// Whether a vault of `root` cannot be opened because its drive was mounted
/// without the letters of its folder's name.
pub fn vaults_lost_to_letters(root: &DataFolder) -> bool {
    let vaults_dir = root.vaults_dir();
    crate::volumes::loses_letters(&vaults_dir)
        && crate::host_fs::read_dir(&vaults_dir).is_ok_and(|entries| {
            // No vault id holds `?`.
            entries.flatten().any(|entry| {
                let name = entry.file_name();
                name.to_str().is_none_or(|name| name.contains('?'))
            })
        })
}

/// The id of the new vault `settings` describe. The name in them becomes the
/// one Upriv keeps, and an id that is not that name's is refused.
pub(super) fn settle_identity(settings: &mut VaultSettings) -> Result<String> {
    let vault = &mut settings.vault;
    vault.display_name = normalize_and_validate_display_name(&vault.display_name)?;
    let id = vault_id_of(&vault.display_name);
    if vault.id != id {
        return Err(UprivError::VaultSettingsInvalid {
            path: VAULT_SETTINGS_FILE_NAME.into(),
            detail: "[vault].id is not the id of its display_name".into(),
        });
    }
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::backup_dirs::make_zips_dir;
    use crate::test_support::{data_folder_with, quiet_settings, VaultSpec, FAST_KDF};
    use crate::vault::{create_vault, rename_vault};
    use crate::volumes::tests::on_a_drive_that_loses_letters;

    const PW: &[u8] = b"pass-word-ok";

    fn taken(id: &str, by: NameHolder) -> TakenName {
        TakenName { id: id.into(), by }
    }

    fn vault_named(name: &str) -> NameHolder {
        NameHolder::Vault { name: name.into() }
    }

    fn create(root: &DataFolder, name: &str) -> Result<()> {
        create_vault(root, quiet_settings(&vault_id_of(name), name), PW, FAST_KDF)
    }

    fn refusal(result: Result<()>) -> TakenName {
        match result {
            Err(UprivError::VaultNameTaken(taken)) => taken,
            other => panic!("{other:?}"),
        }
    }

    /// The names of the folders in `vaults/`.
    fn vaults(root: &DataFolder) -> Vec<String> {
        let name = |dir: PathBuf| dir.file_name().unwrap().to_str().unwrap().to_string();
        let dirs = folders_through(&root.vaults_dir()).unwrap();
        dirs.into_iter().map(name).collect()
    }

    #[test]
    fn the_list_names_what_holds_a_name_beyond_its_own_vaults() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("photos", "Photos", 2),
        ]);
        let backups = root.backups_folder();
        for vault in ["notes", "diary"] {
            let rotating = make_zips_dir(&backups.join(vault), false).unwrap();
            std::fs::write(rotating.join("a.zip"), b"zip").unwrap();
        }
        make_zips_dir(&backups.join("empty"), false).unwrap();
        std::fs::write(backups.join("travel"), b"file").unwrap();
        // What a create cut off before its first file leaves.
        std::fs::create_dir(root.vaults_dir().join("nothing")).unwrap();

        let mut names = taken_names(&root, &["notes"]).unwrap();
        names.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(
            names,
            [
                taken("diary", NameHolder::BackupsFolder),
                taken("photos", vault_named("Photos")),
                taken("travel", NameHolder::BackupsFolder),
            ]
        );
    }

    #[test]
    fn a_vault_whose_settings_do_not_read_holds_its_name_by_its_folder() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let settings = root
            .vault_dir("notes")
            .unwrap()
            .join(VAULT_SETTINGS_FILE_NAME);
        std::fs::write(settings, b"\xff\xfe").unwrap();
        assert_eq!(
            refusal(create(&root, "NOTES")),
            taken("notes", vault_named("notes"))
        );
    }

    /// Two ids that Windows, a Mac, or a phone takes for one folder are one
    /// name on every system.
    #[test]
    fn a_name_with_the_folder_of_another_is_taken_by_create_and_rename() {
        for (first, second) in [
            ("Fotos", "Fotos"),
            ("Fotos", "Fótos"),
            ("Fotos", "FOTOS"),
            ("Straße", "Strasse"),
            ("οδος", "ΟΔΟΣ"),
            ("📷 Fotos", "🎉 Fotos"),
        ] {
            let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("other", "Other", 1)]);
            create(&root, first).unwrap();
            let before = vaults(&root);
            let holder = taken(&vault_id_of(first), vault_named(first));
            assert_eq!(refusal(create(&root, second)), holder, "{second}");
            let renamed = rename_vault(&root, "other", second).map(drop);
            assert_eq!(refusal(renamed), holder, "{second}");
            assert_eq!(vaults(&root), before);
        }
    }

    #[test]
    fn a_folder_of_backups_holds_its_name_until_it_is_empty() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("other", "Other", 1)]);
        let backups = root.backups_folder().join("notes");
        let zip = make_zips_dir(&backups, false).unwrap().join("theirs.zip");
        std::fs::write(&zip, b"zip").unwrap();
        let holder = taken("notes", NameHolder::BackupsFolder);
        assert_eq!(refusal(create(&root, "Notes")), holder);
        assert_eq!(
            refusal(rename_vault(&root, "other", "Notes").map(drop)),
            holder
        );
        assert_eq!(vaults(&root), ["other"]);
        assert_eq!(std::fs::read(&zip).unwrap(), b"zip");

        std::fs::remove_file(&zip).unwrap();
        rename_vault(&root, "other", "Notes").unwrap();
        assert_eq!(vaults(&root), ["notes"]);
    }

    #[test]
    fn a_new_vault_uses_an_empty_backup_folder_of_its_name() {
        let (_tmp, root) = data_folder_with(&[]);
        make_zips_dir(&root.backups_folder().join("notes"), false).unwrap();
        create(&root, "Notes").unwrap();
        assert_eq!(vaults(&root), ["notes"]);
    }

    #[test]
    fn an_id_that_is_not_the_one_of_the_name_is_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        for id in ["", "notes-2", "Notes", " notes"] {
            assert!(matches!(
                create_vault(&root, quiet_settings(id, "Notes"), PW, FAST_KDF),
                Err(UprivError::VaultSettingsInvalid { .. })
            ));
        }
        for name in ["upriv-backups", "Upriv Unlocked", "Cón", "\u{200b}"] {
            assert!(create(&root, name).is_err(), "{name:?}");
        }
        assert!(vaults(&root).is_empty());
    }

    #[test]
    fn a_drive_without_the_letters_of_a_name_takes_no_vault_of_it() {
        let (tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        assert!(!vaults_lost_to_letters(&root));
        on_a_drive_that_loses_letters(tmp.path(), || {
            assert!(!vaults_lost_to_letters(&root));
            let refused = [
                create(&root, "写真"),
                rename_vault(&root, "notes", "写真").map(drop),
            ];
            for result in refused {
                assert!(
                    matches!(result, Err(UprivError::VaultNameNotOnDrive)),
                    "{result:?}"
                );
            }
            assert_eq!(vaults(&root), ["notes"]);
            create(&root, "Férias").unwrap();
            #[cfg(not(windows))]
            {
                std::fs::create_dir(root.vaults_dir().join("??")).unwrap();
                assert!(vaults_lost_to_letters(&root));
            }
        });
    }
}
