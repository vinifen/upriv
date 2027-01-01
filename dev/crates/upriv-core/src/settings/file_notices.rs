//! What Upriv did on its own to a file it could not read, for the UI to say
//! once: a settings file or a record renamed aside, a missing settings file
//! written again with its defaults, a record of unfinished work left as it is,
//! a vault's encrypted files copied without the parts the disk cannot read, a
//! change that was gone from the disk before it was saved, backups that stayed
//! where a renamed vault's were.
//!
//! The notices since launch wait in one list. The first answer that carries
//! them (`data_folder_resolve`, `vault_list`, `vault_sessions_ended`) empties
//! it.

use std::collections::BTreeSet;
use std::sync::Mutex;

use serde::Serialize;

use super::tolerant::FileKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileNoticeKind {
    /// The file did not parse and was renamed to `<name>.corrupt.<stamp>`.
    Quarantined,
    /// The file was missing and was written again with its defaults.
    Missing,
    /// A record of unfinished work in `state.json` did not read; it is left
    /// as it is and never acted on.
    RecordUnreadable,
    /// The disk could not read part of a vault's encrypted files, and a
    /// backup or an export went on with zeros there.
    DiskError,
    /// The newest changes to files of an open vault were gone from the disk
    /// before they were saved, and the vault keeps those files as they were
    /// at their last save.
    ChangesLost,
    /// A folder of a renamed vault's backups took its new name, and backups of
    /// it that are not on record stayed under the old one.
    BackupsStayed,
}

/// One notice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNotice {
    pub kind: FileNoticeKind,
    pub file: FileKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    /// The vault's name, when it reads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_name: Option<String>,
    /// For [`FileNoticeKind::Quarantined`]: the name the file took.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub renamed_to: Option<String>,
    /// For [`FileNoticeKind::BackupsStayed`]: the folder they are in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// For [`FileNoticeKind::BackupsStayed`]: how many.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
}

/// The vault a file belongs to.
#[derive(Debug, Clone, Copy)]
pub struct NoticeVault<'a> {
    pub id: &'a str,
    pub name: Option<&'a str>,
}

#[derive(Default)]
struct Notices {
    waiting: Vec<FileNotice>,
    /// Quarantines waiting for the write of the defaults.
    quarantined: BTreeSet<(FileKind, Option<String>)>,
    /// A record of unfinished work that does not read is said once per run.
    record_unreadable_said: bool,
    /// The vaults whose encrypted files the disk could not read in full: said
    /// once per run for each.
    disk_error_said: BTreeSet<String>,
}

static NOTICES: Mutex<Notices> = Mutex::new(Notices {
    waiting: Vec::new(),
    quarantined: BTreeSet::new(),
    record_unreadable_said: false,
    disk_error_said: BTreeSet::new(),
});

fn notice(
    kind: FileNoticeKind,
    file: FileKind,
    vault: Option<NoticeVault<'_>>,
    renamed_to: Option<String>,
) -> FileNotice {
    FileNotice {
        kind,
        file,
        vault_id: vault.map(|vault| vault.id.to_string()),
        vault_name: vault.and_then(|vault| vault.name).map(str::to_string),
        renamed_to,
        folder: None,
        count: None,
    }
}

pub(crate) fn note_quarantined(file: FileKind, vault: Option<NoticeVault<'_>>, renamed_to: String) {
    let mut notices = crate::session::lock_table(&NOTICES);
    if matches!(file, FileKind::AppSettings | FileKind::VaultSettings) {
        notices
            .quarantined
            .insert((file, vault.map(|vault| vault.id.to_string())));
    }
    notices.waiting.push(notice(
        FileNoticeKind::Quarantined,
        file,
        vault,
        Some(renamed_to),
    ));
}

/// A missing file written again with its defaults. Says nothing for a file
/// this run quarantined: that notice already said so.
pub(crate) fn note_missing(file: FileKind, vault: Option<NoticeVault<'_>>) {
    let mut notices = crate::session::lock_table(&NOTICES);
    let key = (file, vault.map(|vault| vault.id.to_string()));
    if notices.quarantined.remove(&key) {
        return;
    }
    notices
        .waiting
        .push(notice(FileNoticeKind::Missing, file, vault, None));
}

pub(crate) fn clear_suppressions() {
    let mut notices = crate::session::lock_table(&NOTICES);
    notices.quarantined.clear();
    notices.record_unreadable_said = false;
    notices.disk_error_said.clear();
}

/// A record of unfinished work that does not read: said once per data folder.
pub(crate) fn note_record_unreadable() {
    let mut notices = crate::session::lock_table(&NOTICES);
    if notices.record_unreadable_said {
        return;
    }
    notices.record_unreadable_said = true;
    notices.waiting.push(notice(
        FileNoticeKind::RecordUnreadable,
        FileKind::State,
        None,
        None,
    ));
}

/// A copy of `vault` went on without the parts of its blobs the disk cannot
/// read: said once per data folder for each vault.
pub(crate) fn note_blobs_unread(vault: NoticeVault<'_>) {
    let mut notices = crate::session::lock_table(&NOTICES);
    if notices.disk_error_said.insert(vault.id.to_string()) {
        notices.waiting.push(notice(
            FileNoticeKind::DiskError,
            FileKind::Blob,
            Some(vault),
            None,
        ));
    }
}

/// The newest changes to files of `vault` were gone before a save: said again
/// only once a screen showed the last one.
pub(crate) fn note_changes_lost(vault: NoticeVault<'_>) {
    let mut notices = crate::session::lock_table(&NOTICES);
    let lost = notice(
        FileNoticeKind::ChangesLost,
        FileKind::Blob,
        Some(vault),
        None,
    );
    if !notices.waiting.contains(&lost) {
        notices.waiting.push(lost);
    }
}

/// `count` backups of `vault` that are not on record stayed in `folder`, which
/// has the name of an earlier id of it.
pub(crate) fn note_backups_stayed(vault: NoticeVault<'_>, folder: String, count: usize) {
    let stayed = notice(
        FileNoticeKind::BackupsStayed,
        FileKind::Backup,
        Some(vault),
        None,
    );
    crate::session::lock_table(&NOTICES)
        .waiting
        .push(FileNotice {
            folder: Some(folder),
            count: Some(count),
            ..stayed
        });
}

/// The notices waiting, oldest first. The list is then empty.
pub fn take_file_notices() -> Vec<FileNotice> {
    std::mem::take(&mut crate::session::lock_table(&NOTICES).waiting)
}

/// The notices waiting for `vault_id`, left in the list: only one test takes
/// them, and tests run side by side.
#[cfg(test)]
pub(crate) fn waiting_for(vault_id: &str) -> Vec<FileNotice> {
    crate::session::lock_table(&NOTICES)
        .waiting
        .iter()
        .filter(|notice| notice.vault_id.as_deref() == Some(vault_id))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The notices are process-wide and other tests add theirs: this one
    /// looks only at its own vaults, and is the only test that takes them.
    #[test]
    fn a_notice_is_taken_once_and_a_quarantined_file_written_again_says_nothing_more() {
        let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
        let vault = NoticeVault {
            id: "notice-test",
            name: Some("Notes"),
        };
        note_quarantined(
            FileKind::VaultSettings,
            Some(vault),
            "vault_settings.toml.corrupt.20260101T000000Z".into(),
        );
        note_missing(FileKind::VaultSettings, Some(vault));
        assert_eq!(waiting_for(vault.id).len(), 1);
        note_missing(FileKind::VaultSettings, Some(vault));
        note_missing(
            FileKind::VaultSettings,
            Some(NoticeVault {
                id: "notice-test-other",
                name: None,
            }),
        );
        let own = |notices: Vec<FileNotice>| -> Vec<FileNotice> {
            notices
                .into_iter()
                .filter(|n| {
                    n.vault_id
                        .as_deref()
                        .is_some_and(|id| id.starts_with("notice-test"))
                })
                .collect()
        };
        let taken = own(take_file_notices());
        let kinds: Vec<_> = taken.iter().map(|n| n.kind).collect();
        assert_eq!(
            kinds,
            [
                FileNoticeKind::Quarantined,
                FileNoticeKind::Missing,
                FileNoticeKind::Missing
            ]
        );
        assert_eq!(taken[1].vault_id.as_deref(), Some(vault.id));
        assert_eq!(taken[2].vault_id.as_deref(), Some("notice-test-other"));
        assert_eq!(
            serde_json::to_value(&taken[0]).unwrap(),
            serde_json::json!({
                "kind": "quarantined",
                "file": "vault_settings",
                "vaultId": "notice-test",
                "vaultName": "Notes",
                "renamedTo": "vault_settings.toml.corrupt.20260101T000000Z",
            })
        );
        assert!(own(take_file_notices()).is_empty(), "taken once");
    }

    #[test]
    fn a_folder_switch_clears_suppressions_and_keeps_pending_notices() {
        let _turn = crate::session::lock_table(&crate::paths::ENV_LOCK);
        let tmp = tempfile::tempdir().unwrap();
        let vault = NoticeVault {
            id: "folder-switch",
            name: None,
        };
        crate::vault::data_folder_entered(tmp.path());
        note_quarantined(FileKind::VaultSettings, Some(vault), "renamed".into());
        note_record_unreadable();
        crate::vault::data_folder_entered(tmp.path());
        assert!(crate::session::lock_table(&NOTICES).record_unreadable_said);
        crate::vault::data_folder_entered(&tmp.path().join("second"));
        assert!(!crate::session::lock_table(&NOTICES).record_unreadable_said);
        note_missing(FileKind::VaultSettings, Some(vault));
        let pending = waiting_for(vault.id);
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[1].kind, FileNoticeKind::Missing);
        crate::vault::forget_data_folder_in_use();
    }
}
