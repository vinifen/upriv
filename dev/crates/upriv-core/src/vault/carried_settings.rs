//! Public vault settings carried inside a store `.zip`, a backup zip, or the
//! `.upriv-meta/` of a `.7z` or a plain-text `.zip`: the vault's `vault_settings.toml`
//! in its stored form. The unlock effort travels apart from it: a store zip's
//! header names it in the clear, and a `.7z` or a plain-text `.zip` carries
//! `export.json` beside it (`super::meta_folder`). One missing or
//! unreadable names no effort, and the create shows the default. In a store
//! zip, `README.md` sits beside `vault_settings.toml` and records when the copy was
//! written, plus the rounded size of the files in `store/`.

use std::path::Path;

use crate::error::{Result, UprivError};
use crate::settings::{vault_settings_path, VaultSettings, VAULT_SETTINGS_FILE_NAME};
use crate::store::KdfCost;

/// Zip path of the human note for this copy. Beside `store/`, not inside it.
pub const ZIP_README_ENTRY: &str = "README.md";

const README_TEMPLATE: &str = include_str!("STORE-ZIP-README.md");

/// The settings a copy of a vault carries, and the unlock effort read beside
/// them.
#[derive(Debug, Clone, PartialEq)]
pub struct CarriedVaultSettings {
    pub settings: VaultSettings,
    pub kdf: Option<KdfCost>,
}

/// The settings a copy of a vault takes from its `vault_settings.toml`, `bytes` read
/// from `path`. Its folder lists, its marks, and its password date belong to
/// that vault alone and stay out.
fn carried_settings(bytes: &[u8], path: &Path) -> Result<VaultSettings> {
    let mut settings = crate::settings::vault_settings::parse_carried_settings(bytes, path)?;
    settings.unlocked_folder.devices = Default::default();
    settings.backup.devices = Default::default();
    settings.security.password_changed_at = None;
    settings.deleting = None;
    settings.importing = None;
    Ok(settings)
}

/// The `vault_settings.toml` a copy of the vault carries ([`carried_settings`]).
pub(crate) fn snapshot_settings_bytes(vault_dir: &Path) -> Result<Vec<u8>> {
    let path = vault_settings_path(vault_dir);
    let settings = carried_settings(&crate::host_fs::read(&path)?, &path)?;
    Ok(crate::settings::vault_settings::serialize_carried_settings_toml(&settings)?.into_bytes())
}

pub fn store_zip_readme(created_stamp: &str, store_bytes: u64) -> Result<String> {
    let created = crate::time::filename_stamp_to_iso(created_stamp).ok_or_else(|| {
        UprivError::VaultStoreInvalid {
            path: Path::new(ZIP_README_ENTRY).to_path_buf(),
            detail: "created time is not a UTC YYYYMMDDHHmmss stamp".into(),
        }
    })?;
    let size = format_backup_bytes(store_bytes);
    Ok(README_TEMPLATE
        .replace("{{created}}", &created)
        .replace("{{size}}", &size))
}

/// A size in decimal units, as the app shows a file size (`formatBytes`):
/// exact bytes under 1 kB, then kB and MB with one decimal, GB and TB with
/// two, in the first unit whose rounded number stays under 1000, so a size
/// never reads as "1000.0 kB".
pub(crate) fn format_backup_bytes(bytes: u64) -> String {
    const UNITS: [(&str, f64, usize); 4] = [
        ("kB", 1e3, 1),
        ("MB", 1e6, 1),
        ("GB", 1e9, 2),
        ("TB", 1e12, 2),
    ];
    if bytes < 1000 {
        return format!("{bytes} B");
    }
    let mut shown = String::new();
    for (name, size, decimals) in UNITS {
        let number = format!("{:.*}", decimals, bytes as f64 / size);
        let fits = number.parse::<f64>().is_ok_and(|value| value < 1000.0);
        shown = format!("{number} {name}");
        if fits {
            break;
        }
    }
    shown
}

/// The settings of a `vault_settings.toml` chosen with what a vault is made from: a
/// copy's, or a vault folder's own ([`carried_settings`]). The effort is the
/// caller's to read, from where the copy keeps it.
pub fn parse_carried_vault_settings(bytes: &[u8]) -> Result<CarriedVaultSettings> {
    let settings = carried_settings(bytes, Path::new(VAULT_SETTINGS_FILE_NAME))?;
    Ok(CarriedVaultSettings {
        settings,
        kdf: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_carried_settings_read_back_with_no_effort_of_their_own() {
        let raw = r#"
[vault]
id = "notes"
display_name = "Notes"
order = 4
hidden = true

[backup]
enabled = false
retention = "keep_all"
keep_last = 3
"#;
        let parsed = parse_carried_vault_settings(raw.as_bytes()).unwrap();
        assert_eq!(parsed.settings.vault.order, 4);
        assert!(parsed.settings.vault.hidden);
        assert!(!parsed.settings.backup.enabled);
        assert_eq!(
            parsed.settings.backup.retention,
            crate::settings::VaultBackupRetention::KeepAll
        );
        assert!(parsed.settings.backup.skip_unchanged);
        assert_eq!(parsed.kdf, None);
    }

    #[test]
    fn an_unknown_key_is_ignored_and_an_invalid_value_takes_its_default() {
        let raw = r#"
[vault]
id = "notes"
display_name = "Notes"

[security]
hide_sizes = false

[auto_close]
idle_minutes = 30
"#;
        let unknown = raw.replace(
            "hide_sizes = false",
            "hide_sizes = false\nnot_a_field = true",
        );
        let parsed = parse_carried_vault_settings(unknown.as_bytes()).unwrap();
        assert!(!parsed.settings.security.hide_sizes);
        assert_eq!(parsed.settings.auto_close.idle_minutes, 30);
        let invalid = raw.replace("idle_minutes = 30", "idle_minutes = \"soon\"");
        let parsed = parse_carried_vault_settings(invalid.as_bytes()).unwrap();
        assert!(!parsed.settings.security.hide_sizes);
        assert_eq!(
            parsed.settings.auto_close.idle_minutes,
            crate::settings::vault_settings::VaultAutoCloseSection::default().idle_minutes
        );
        assert!(parse_carried_vault_settings(b"[vault\n").is_err());
    }

    #[test]
    fn a_copy_carries_the_settings_without_folder_lists_marks_or_password_date() {
        use crate::device::this_device;
        use crate::folder_list::DeviceGroup;
        use crate::settings::vault_settings::{VaultDeletingSection, VaultImportingSection};
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("notes");
        std::fs::create_dir_all(&dir).unwrap();
        let here = this_device();
        let id = here.id.clone().unwrap();
        let mut settings = crate::test_support::quiet_settings("notes", "Notes");
        settings.backup.enabled = false;
        settings.backup.keep_last = 7;
        settings.security.hide_sizes = false;
        settings
            .backup
            .devices
            .0
            .insert(id.clone(), DeviceGroup::for_device(here));
        settings
            .unlocked_folder
            .devices
            .0
            .insert(id, DeviceGroup::for_device(here));
        settings.security.password_changed_at = Some("2026-01-02T00:00:00.000Z".into());
        settings.deleting = Some(VaultDeletingSection::default());
        settings.importing = Some(VaultImportingSection::begun_now());
        crate::settings::save_vault_settings(&dir, &settings).unwrap();

        let carried = snapshot_settings_bytes(&dir).unwrap();
        let text = String::from_utf8(carried.clone()).unwrap();
        assert!(
            text.starts_with(
                "# Upriv settings of this vault.\n\
                 # Written by Upriv. A copy of the vault's settings, read when a vault is made\n\
                 # from it. Lines that cannot be read are left out.\n\
                 format_version = 1\n\n[vault]\n"
            ),
            "{text}"
        );
        assert!(!text.contains("\n\n#"), "no section is explained: {text}");
        assert!(!text.contains("devices"), "{text}");
        let parsed = parse_carried_vault_settings(&carried).unwrap();
        // The vault's own file, read where a vault's folder was chosen.
        let own = std::fs::read(vault_settings_path(&dir)).unwrap();
        assert_eq!(parse_carried_vault_settings(&own).unwrap(), parsed);
        let parsed = parsed.settings;
        assert!(parsed.backup.devices.is_empty());
        assert!(parsed.unlocked_folder.devices.is_empty());
        assert_eq!(parsed.security.password_changed_at, None);
        assert_eq!(parsed.deleting, None);
        assert_eq!(parsed.importing, None);
        assert_eq!(parsed.vault.display_name, "Notes");
        assert!(!parsed.backup.enabled);
        assert_eq!(parsed.backup.keep_last, 7);
        assert!(!parsed.security.hide_sizes);
    }

    #[test]
    fn readme_says_how_to_use_the_copy_when_it_was_written_and_its_rounded_size() {
        let readme = store_zip_readme("20260529120000", 512).unwrap();
        assert!(
            readme.starts_with(
                "# Upriv vault\n\n\
                 To use this vault, choose New vault in Upriv, then Import vault file, and select \
                 this ZIP or the folder it unzips to. It keeps its password.\n"
            ),
            "{readme}"
        );
        assert!(readme.contains("Created: 2026-05-29T12:00:00Z"));
        assert!(readme.contains("Size: 512 B"));
        assert!(readme.contains("The ZIP itself has no password."));
        assert!(readme.contains("rounded and covers only `store/`"));
        assert!(readme.contains("vault_settings.toml"));
        assert!(!readme.contains("{{"));
        assert!(store_zip_readme("not-a-stamp", 0).is_err());
    }

    /// The same sizes as the app's `formatBytes` (`bytes.test.ts`).
    #[test]
    fn a_store_size_reads_in_decimal_units_and_never_as_1000_of_one() {
        for (bytes, shown) in [
            (0, "0 B"),
            (999, "999 B"),
            (1000, "1.0 kB"),
            (2048, "2.0 kB"),
            (999_949, "999.9 kB"),
            (999_999, "1.0 MB"),
            (5 * 1024 * 1024, "5.2 MB"),
            (999_960_000, "1.00 GB"),
            (2 * 1024 * 1024 * 1024, "2.15 GB"),
            (2_214_592_512, "2.21 GB"),
            (999_996_000_000, "1.00 TB"),
            (1_000_000_000_000, "1.00 TB"),
            (3_500_000_000_000_000, "3500.00 TB"),
        ] {
            assert_eq!(format_backup_bytes(bytes), shown, "{bytes}");
        }
    }

    #[test]
    fn readme_format_summary_matches_wire_aad_fields_and_index_magic() {
        use crate::store::{chunk_aad, record_aad, wrap_aad, ChunkVersion, HeaderKdf};
        use uuid::Uuid;

        let readme = store_zip_readme("20260529120000", 512).unwrap();
        assert!(readme.contains("\"UPRI\" || format_version(u32 LE)"));
        assert!(readme.contains("`UPRK`"));

        let kdf = HeaderKdf {
            alg: "argon2id".into(),
            memory_kib: 262_144,
            time_cost: 8,
            parallelism: 4,
            salt_b64: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
        };
        let cid = Uuid::nil();
        let wrap_json: serde_json::Value =
            serde_json::from_slice(&wrap_aad(cid, &kdf).unwrap()).unwrap();
        for key in wrap_json.as_object().unwrap().keys() {
            assert!(
                readme.contains(&format!("`{key}`")),
                "missing wrap AAD key {key}"
            );
        }
        for key in wrap_json["kdf"].as_object().unwrap().keys() {
            assert!(
                readme.contains(&format!("`{key}`")),
                "missing kdf AAD key {key}"
            );
        }

        let chunk_json: serde_json::Value = serde_json::from_slice(
            &chunk_aad(
                cid,
                &cid.to_string(),
                0,
                16,
                ChunkVersion::of_nonce(&[0u8; 24]),
            )
            .unwrap(),
        )
        .unwrap();
        for key in chunk_json.as_object().unwrap().keys() {
            assert!(
                readme.contains(&format!("`{key}`")),
                "missing chunk AAD key {key}"
            );
        }

        let record_json: serde_json::Value =
            serde_json::from_slice(&record_aad(cid, &cid.to_string(), 1).unwrap()).unwrap();
        for key in record_json.as_object().unwrap().keys() {
            assert!(
                readme.contains(&format!("`{key}`")),
                "missing record AAD key {key}"
            );
        }
    }
}
