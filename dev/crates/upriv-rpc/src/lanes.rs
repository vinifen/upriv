//! Which thread each call runs on, for the daemon and for the phone.
//!
//! Calls of one lane run one after another, or a few at once where the lane
//! says so. What takes long, or waits for a vault or a drive, never sits
//! ahead of work of another kind, and nothing sits ahead of
//! [`Lane::Control`].

/// A lane. Android's `CoreLanes` in `UprivCoreModule.kt` gives each method the
/// same one; a test here reads its table and checks every method.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    /// Answers from memory alone, whatever a drive does: the progress and the
    /// stop of a job, and the end of an opening that hangs. The daemon answers
    /// these on stdin.
    Control,
    /// Everything that is no long work: the data folder and its list, the
    /// settings, the vault list, the groups, the logs, and the file manager's
    /// writes, in the order they come. A drive that hangs holds this lane
    /// until the person gives the data folder up
    /// ([`upriv_core::run_call`]).
    Light,
    /// Calls that are one Argon2id derive. One at a time, as core allows
    /// (`with_unlock_lock`); a long import takes that lock only for the
    /// derive and runs on [`Lane::Pack`].
    Argon2,
    /// Closes, the quit, and the plain-text folder work that waits for a sync
    /// pass: a lock never waits behind an import, an export, or a password
    /// change.
    Lifecycle,
    /// The work that unlocks a closed vault to change it: the password change
    /// and its Finish, the Unlock effort change, the Storage change, and the
    /// rebuild. Two changes of one vault never run side by side.
    Keys,
    /// The delete of a vault, its backups, or a whole data folder, one at a
    /// time. Delete now (`job_hurry`) answers on [`Lane::Control`].
    Delete,
    /// The pass after an open that brings every blob in line with the vault:
    /// its key copy the header's, its size rounded or not. It runs beside the
    /// session, one blob at a time.
    BlobsUpdate,
    /// The import that makes a vault or fills a closed one, the exports, the
    /// wipes of what a crashed plain-text export or session left, and the
    /// backups a person writes, moves, or exports.
    Pack,
    /// The file manager's imports and deletes, Overwrite files, and the look
    /// at what an import chose (a `.7z`'s password test, a folder's walk).
    /// Many at once, so a batch of files waits for the disk together, and
    /// neither a look nor a delete waits behind it.
    Import,
    /// The zip of the whole data folder: work it refuses answers at once
    /// instead of waiting behind a copy of every vault.
    DataFolder,
    /// The calls that reach a folder of a list, and the sizes and files Info
    /// reads by walking folders. A folder can be a sleeping or dead drive, so
    /// several run at once, and the rows of a list check side by side.
    Folder,
    /// The file manager's reads of an open vault. Each waits for its vault's
    /// session while that session seals, so several run at once and one
    /// vault's wait holds no other's. A read that must see a write is sent
    /// once that write answered.
    Read,
}

/// Quit: Electron sends it once (with `now` for the quit dialog's Close now),
/// and again with `now` when the person chooses Close now while a normal quit runs.
pub const SHUTDOWN_METHOD: &str = "app_shutdown";

pub fn lane_of(method: &str) -> Lane {
    match method {
        "app_version"
        | "data_folder_give_up"
        | "job_status"
        | "job_stop"
        | "job_skip_backup"
        | "job_hurry" => Lane::Control,
        "vault_open" | "vault_create" | "vault_ingest_open" => Lane::Argon2,
        SHUTDOWN_METHOD
        | "vault_close"
        | "vault_discard_import"
        | "vault_plain_sync"
        | "vault_plain_held_answer"
        | "vault_plain_send"
        | "vault_plain_unsend" => Lane::Lifecycle,
        "vault_change_password"
        | "vault_change_password_finish"
        | "vault_change_kdf"
        | "vault_change_storage"
        | "vault_rebuild" => Lane::Keys,
        "vault_delete" | "backup_delete" | "data_folder_delete" => Lane::Delete,
        "vault_blobs_update" => Lane::BlobsUpdate,
        "vault_import_store"
        | "vault_import_7z"
        | "vault_import_files_zip"
        | "vault_import_os_path"
        | "vault_import_into"
        | "vault_export"
        | "vault_unfinished_sweep"
        | "vault_plain_leftover_remove"
        | "backup_write"
        | "backup_move"
        | "backup_follow_rename"
        | "backup_export" => Lane::Pack,
        "vault_fs_import_os_file"
        | "external_overwrite"
        | "vault_import_probe"
        | "vault_fs_delete"
        | "vault_fs_unclaimed_delete" => Lane::Import,
        "data_folder_export" => Lane::DataFolder,
        "folder_status"
        | "data_folder_search"
        | "data_folder_returned"
        | "vault_sessions_ended"
        | "vault_unlocked_destination"
        | "vault_unlocked_folder_attach"
        | "backup_folders"
        | "backup_folder_in_use"
        | "backup_folder_list"
        | "backup_preview"
        | "backup_pin"
        | "backup_rename"
        | "backup_folder_forget"
        | "vault_disk_usage"
        | "data_folder_size"
        | "quarantined_file_list"
        | "import_room"
        | "clipboard_check_expired"
        | "data_folder_delete_probe"
        | "data_folder_backup_trees" => Lane::Folder,
        "vault_fs_read_range"
        | "vault_fs_read"
        | "vault_fs_list"
        | "vault_fs_stat"
        | "vault_fs_search"
        | "vault_fs_problems"
        | "vault_fs_preview_fits"
        | "vault_fs_revision"
        | "vault_fs_unclaimed_list"
        | "vault_fs_os_path" => Lane::Read,
        _ => Lane::Light,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;

    use super::*;

    /// A call that waits for a vault, a drive, or long work never runs where
    /// a stop, a Close now, or another vault's lock would wait behind it.
    #[test]
    fn long_work_holds_no_lane_it_must_not() {
        for control in ["job_status", "job_stop", "job_hurry", "data_folder_give_up"] {
            assert_eq!(lane_of(control), Lane::Control, "{control}");
        }
        // Close now runs beside the close it hurries.
        assert_ne!(lane_of("vault_close_hurry"), lane_of("vault_close"));
        for long in [
            "vault_import_7z",
            "vault_export",
            "vault_change_password",
            "vault_delete",
            "data_folder_export",
            "vault_open",
        ] {
            assert_ne!(lane_of(long), lane_of("vault_close"), "{long}");
            assert_ne!(lane_of(long), Lane::Light, "{long}");
        }
        // Both deletes share one lane: one runs at a time.
        assert_eq!(lane_of("vault_delete"), lane_of("backup_delete"));
        // The opening of a data folder can be given up.
        for opening in [
            "data_folder_resolve",
            "data_folder_apply",
            "data_folder_list",
            "app_settings_get",
            "vault_list",
            "vault_group_list",
        ] {
            assert_eq!(lane_of(opening), Lane::Light, "{opening}");
        }
    }

    /// The file manager's writes share one lane, so they land in the order
    /// they come.
    #[test]
    fn writes_keep_their_order() {
        for write in [
            "vault_fs_write",
            "vault_fs_write_range",
            "vault_fs_truncate",
            "vault_fs_create_file",
            "vault_fs_create_folder",
            "vault_fs_ensure_folder",
            "vault_fs_rename",
            "vault_fs_move",
            "vault_fs_unclaimed_put_back",
        ] {
            assert_eq!(lane_of(write), Lane::Light, "{write}");
        }
    }

    /// The Android module, whose `CoreLanes` picks each call's thread on a phone.
    const ANDROID_MODULE: &str = include_str!(
        "../../../apps/mobile/modules/upriv-core/android/src/main/java/expo/modules/uprivcore/UprivCoreModule.kt"
    );

    /// The lane of `CoreLanes` named `name`, as [`lane_of`] names it.
    fn phone_lane(name: &str) -> Lane {
        match name {
            "control" => Lane::Control,
            "argon2" => Lane::Argon2,
            "lifecycle" => Lane::Lifecycle,
            "keys" => Lane::Keys,
            "delete" => Lane::Delete,
            "blobsUpdate" => Lane::BlobsUpdate,
            "pack" => Lane::Pack,
            "importFiles" => Lane::Import,
            "dataFolder" => Lane::DataFolder,
            "folder" => Lane::Folder,
            "read" => Lane::Read,
            other => panic!("CoreLanes has no lane {other} that core knows"),
        }
    }

    /// Each method `CoreLanes.dispatcher` names, with the lane of its arm:
    /// the quoted names before each `->`, up to the `else` arm, which is the
    /// light lane.
    fn phone_lanes() -> BTreeMap<String, Lane> {
        let arms = ANDROID_MODULE
            .split_once("fun dispatcher(method: String)")
            .and_then(|(_, rest)| rest.split_once('{'))
            .and_then(|(_, rest)| rest.split_once("else -> light"))
            .expect("CoreLanes.dispatcher ends with its light lane")
            .0;
        let mut lanes = BTreeMap::new();
        let mut names = Vec::new();
        let mut rest = arms;
        loop {
            let quote = rest.find('"');
            let Some(arrow) = rest.find("->") else {
                break;
            };
            if let Some(quote) = quote.filter(|quote| *quote < arrow) {
                let (name, after) = rest[quote + 1..]
                    .split_once('"')
                    .expect("a quoted method name ends");
                names.push(name.to_string());
                rest = after;
                continue;
            }
            let after = rest[arrow + 2..].trim_start();
            let end = after
                .find(|c: char| !c.is_ascii_alphanumeric())
                .unwrap_or(after.len());
            let lane = phone_lane(&after[..end]);
            assert!(!names.is_empty(), "an arm names no method");
            for name in names.drain(..) {
                assert!(lanes.insert(name.clone(), lane).is_none(), "{name} twice");
            }
            rest = &after[end..];
        }
        assert!(names.is_empty(), "names with no lane: {names:?}");
        lanes
    }

    /// Every method a phone can call runs on its lane here, and the phone's
    /// table names no method core does not have.
    #[test]
    fn the_phone_gives_each_method_the_same_lane() {
        #[derive(Deserialize)]
        struct Methods {
            core: Vec<String>,
            #[serde(rename = "mobileOnly")]
            mobile_only: Vec<String>,
        }
        let methods: Methods = serde_json::from_str(include_str!(
            "../../../apps/shared/src/domain/core-rpc/tests/rpc-methods.json"
        ))
        .expect("rpc-methods.json");
        let callable: Vec<&String> = methods.core.iter().chain(&methods.mobile_only).collect();
        let phone = phone_lanes();
        for method in phone.keys() {
            assert!(callable.contains(&method), "{method} is no core method");
        }
        for method in callable {
            let on_phone = phone.get(method).copied().unwrap_or(Lane::Light);
            assert_eq!(on_phone, lane_of(method), "{method}");
        }
    }
}
