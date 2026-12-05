//! Public vault settings carried inside a store `.zip`, a backup zip, or the
//! `.upriv-config/` of a `.7z` or a plain-text `.zip`.
//! The bytes are `config.toml` plus one comment naming the unlock effort of
//! the vault's header: `# upriv-export-kdf: memory_mib=<n> passes=<n>`. That
//! comment is not a `[kdf]` section and is not written back to the new
//! vault's `config.toml`; one missing or unreadable names no effort, and the
//! create shows the default. `README.md` sits beside it and records when the
//! copy was written, plus the rounded size of the files in `store/`.

use std::path::Path;

use crate::config::{vault_config_path, VaultConfig};
use crate::error::{Result, UprivError};
use crate::store::{probe_kdf_cost, KdfCost};

/// Zip path of the public settings. Beside `store/`, not inside it.
pub const ZIP_CONFIG_ENTRY: &str = "config.toml";

/// Zip path of the human note for this copy. Beside `store/`, not inside it.
pub const ZIP_README_ENTRY: &str = "README.md";

const README_TEMPLATE: &str = include_str!("STORE-ZIP-README.md");

const KDF_MARK: &str = "upriv-export-kdf:";

#[derive(Debug, Clone, PartialEq)]
pub struct EmbeddedVaultSettings {
    pub config: VaultConfig,
    pub kdf: Option<KdfCost>,
}

/// Settings bytes an export or a backup carries: on-disk `config.toml` plus the header's effort.
pub(crate) fn snapshot_settings_bytes(vault_dir: &Path, store_dir: &Path) -> Result<Vec<u8>> {
    let raw = crate::host_fs::read_to_string(vault_config_path(vault_dir))?;
    Ok(settings_archive_bytes(&raw, probe_kdf_cost(store_dir)))
}

/// `config.toml` as stored on disk, plus the header's unlock effort as a comment.
pub fn settings_archive_bytes(config_toml: &str, kdf: Option<KdfCost>) -> Vec<u8> {
    let mut out = config_toml.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    if let Some(cost) = kdf {
        out.push_str(&format!(
            "# {KDF_MARK} memory_mib={} passes={}\n",
            cost.memory_mib(),
            cost.passes()
        ));
    }
    out.into_bytes()
}

/// `README.md` for a store zip or a backup. `created_stamp` is UTC `YYYYMMDDHHmmss`.
///
/// `store_bytes` is the regular files under `store/`. The README shows that
/// length with the same rounding as a backup size. It is not the zip's exact length.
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

/// Same rounding as a backup size in the app: exact bytes under 1 KB, one
/// decimal for KB and MB, two decimals for GB.
pub(crate) fn format_backup_bytes(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * 1024;
    const GB: u64 = 1024 * 1024 * 1024;
    if bytes < KB {
        return format!("{bytes} B");
    }
    if bytes < MB {
        return format!("{:.1} KB", bytes as f64 / KB as f64);
    }
    if bytes < GB {
        return format!("{:.1} MB", bytes as f64 / MB as f64);
    }
    format!("{:.2} GB", bytes as f64 / GB as f64)
}

pub fn parse_embedded_settings(bytes: &[u8]) -> Result<EmbeddedVaultSettings> {
    let text = std::str::from_utf8(bytes).map_err(|_| UprivError::VaultConfigInvalid {
        path: std::path::PathBuf::from(ZIP_CONFIG_ENTRY),
        detail: "embedded vault settings are not utf-8".into(),
    })?;
    let config = crate::config::vault_config::parse_vault_config_toml(
        text,
        std::path::Path::new(ZIP_CONFIG_ENTRY),
    )?;
    Ok(EmbeddedVaultSettings {
        config,
        kdf: kdf_comment(text),
    })
}

/// The effort the last readable mark of `text` names.
fn kdf_comment(text: &str) -> Option<KdfCost> {
    let mut found = None;
    for line in text.lines() {
        let Some(rest) = line.trim().strip_prefix('#') else {
            continue;
        };
        let Some(mark) = rest.trim().strip_prefix(KDF_MARK) else {
            continue;
        };
        if let Some(cost) = kdf_mark(mark) {
            found = Some(cost);
        }
    }
    found
}

/// `memory_mib=<n> passes=<n>`, naming a cost in range, and nothing else.
fn kdf_mark(mark: &str) -> Option<KdfCost> {
    let mut words = mark.split_whitespace();
    let memory_mib = words.next()?.strip_prefix("memory_mib=")?.parse().ok()?;
    let passes = words.next()?.strip_prefix("passes=")?.parse().ok()?;
    if words.next().is_some() {
        return None;
    }
    KdfCost::new(memory_mib, passes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_keeps_note_and_effort_without_a_kdf_section() {
        let raw = r#"
[vault]
id = "notes"
display_name = "Notes"
order = 4
note = "tax year"
password_hint = "pet"
hidden = true

[backup]
enabled = false
mode = "keep_all"
keep_last = 3
"#;
        let cost = KdfCost::new(2402, 27).unwrap();
        let bytes = settings_archive_bytes(raw, Some(cost));
        let text = std::str::from_utf8(&bytes).unwrap();
        assert!(!text.contains("[kdf]"));
        assert!(text.ends_with("# upriv-export-kdf: memory_mib=2402 passes=27\n"));
        let parsed = parse_embedded_settings(&bytes).unwrap();
        assert_eq!(parsed.config.vault.note, "tax year");
        assert_eq!(parsed.config.vault.password_hint, "pet");
        assert!(parsed.config.vault.hidden);
        assert!(!parsed.config.backup.enabled);
        assert!(parsed.config.backup.skip_unchanged);
        assert_eq!(parsed.kdf, Some(cost));
        let earlier = format!("# {KDF_MARK} memory_mib=32 passes=1\n{text}");
        let last = parse_embedded_settings(earlier.as_bytes()).unwrap();
        assert_eq!(last.kdf, Some(cost));
    }

    /// A mark that names no effort Upriv opens with is no mark: the create
    /// then shows the default.
    #[test]
    fn a_missing_or_unreadable_effort_mark_names_none() {
        let raw = "[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n";
        assert_eq!(parse_embedded_settings(raw.as_bytes()).unwrap().kdf, None);
        for mark in [
            "memory_mib=31 passes=8",
            "memory_mib=256 passes=65",
            "memory_mib=256",
            "passes=8 memory_mib=256",
            "memory_mib=256 passes=8 lanes=4",
            "memory_mib=1.5 passes=8",
        ] {
            let text = format!("{raw}# {KDF_MARK} {mark}\n");
            assert_eq!(
                parse_embedded_settings(text.as_bytes()).unwrap().kdf,
                None,
                "{mark}"
            );
        }
    }

    #[test]
    fn an_unknown_key_or_an_invalid_value_is_rejected() {
        let raw = r#"
[vault]
id = "notes"
display_name = "Notes"

[security]
wipe_passes = 2

[auto_close]
idle_minutes = 30
"#;
        let unknown = raw.replace("wipe_passes = 2", "wipe_passes = 2\nnot_a_field = true");
        assert!(parse_embedded_settings(unknown.as_bytes()).is_err());
        let parsed = parse_embedded_settings(raw.as_bytes()).unwrap();
        assert_eq!(parsed.config.security.wipe_passes, 2);
        assert_eq!(parsed.config.auto_close.idle_minutes, 30);
        let invalid = raw.replace("idle_minutes = 30", "idle_minutes = \"soon\"");
        assert!(parse_embedded_settings(invalid.as_bytes()).is_err());
    }

    #[test]
    fn readme_records_the_copy_time_and_a_rounded_store_size() {
        let readme = store_zip_readme("20260529120000", 512).unwrap();
        assert!(readme.contains("Created: 2026-05-29T12:00:00Z"));
        assert!(readme.contains("Size: 512 B"));
        assert!(readme.contains("This zip has no zip password."));
        assert!(readme.contains("`store/` only, rounded."));
        assert!(readme.contains("config.toml"));
        assert!(!readme.contains("{{"));
        assert_eq!(format_backup_bytes(2048), "2.0 KB");
        assert_eq!(format_backup_bytes(5 * 1024 * 1024), "5.0 MB");
        assert_eq!(format_backup_bytes(2 * 1024 * 1024 * 1024), "2.00 GB");
        assert!(store_zip_readme("not-a-stamp", 0).is_err());
    }
}
