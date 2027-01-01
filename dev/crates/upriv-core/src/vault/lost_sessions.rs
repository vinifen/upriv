//! Open vaults of a data folder Upriv lost: the one in use stopped answering
//! (unplugged, deleted, its grant gone) while they were open.
//!
//! Core keeps the data folder in use. Once a resolve finds it lost, every
//! vault still open there ends, as after a crash, before anything takes the
//! next data folder (on a phone, before its root serves another tree). The
//! names of those vaults stay until a data folder is in use again, so the
//! screen that follows names them whichever call ended them.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

use crate::calls::{give_up_calls, keep};
use crate::folder_list::ChoiceName;
use crate::logging::give_up_logging;
use crate::paths::opened::give_up_opening;
use crate::paths::DataFolder;
use crate::session::{
    busy_vault_dirs, end_sessions_under, leave_behind, lock_table, wait_all_let_go,
};

/// The data folder in use, as its sessions name it.
struct InUse {
    activation: String,
    root: PathBuf,
    vaults: PathBuf,
    /// Stable tree root for a phone grant mounted at the shared data path.
    tree: Option<PathBuf>,
    /// Set once a resolve found it lost: the vaults that ended with it.
    lost: Option<Vec<String>>,
}

static IN_USE: Mutex<Option<InUse>> = Mutex::new(None);

#[cfg(test)]
pub(crate) fn data_folder_entered(root: &Path) -> bool {
    mark_data_folder_entered(root, false)
}

/// Record the folder in use. Returns true on first entry, a switch or a return
/// after a loss. Two different phone grants can be mounted at the same path.
pub(crate) fn mark_data_folder_entered(root: &Path, switched: bool) -> bool {
    let vaults = DataFolder::new(root).vaults_dir();
    let tree = if root == Path::new(crate::host_fs::SAF_DATA_FOLDER) {
        crate::paths::choice_folder()
            .ok()
            .and_then(|path| path.to_str().map(crate::host_fs::tree_root))
    } else {
        None
    };
    keep(|| {
        let mut in_use = lock_table(&IN_USE);
        if let Some(old) = in_use.as_ref() {
            if !switched && old.vaults == vaults && old.tree == tree && old.lost.is_none() {
                return false;
            }
            crate::settings::tolerant::clear_logged();
            crate::settings::file_notices::clear_suppressions();
            crate::runtime_state::clear_logged();
        }
        *in_use = Some(InUse {
            activation: uuid::Uuid::new_v4().to_string(),
            root: root.to_path_buf(),
            vaults,
            tree,
            lost: None,
        });
        true
    })
}

/// The root of the data folder currently in use (not lost), if any.
pub(crate) fn active_data_folder_root() -> Option<PathBuf> {
    let active = lock_table(&IN_USE);
    let current = active.as_ref()?;
    current.lost.is_none().then(|| current.root.clone())
}

pub fn activation(root: &Path) -> Option<String> {
    let active = lock_table(&IN_USE);
    let current = active.as_ref()?;
    (current.lost.is_none() && current.vaults == DataFolder::new(root).vaults_dir())
        .then(|| current.activation.clone())
}

/// Key for in-memory records only. Never use this path for I/O.
pub(super) fn vault_key(dir: &Path) -> Option<PathBuf> {
    match dir.strip_prefix(crate::host_fs::SAF_DATA_FOLDER) {
        Ok(relative) => Some(lock_table(&IN_USE).as_ref()?.tree.as_ref()?.join(relative)),
        Err(_) => Some(dir.to_path_buf()),
    }
}

/// The resolve after the data folder in use found it lost: every vault still
/// open in it ends ([`end_lost_sessions`]). Nothing happens when no data
/// folder was in use.
///
/// Returns the names of every vault that ended with it so far.
pub fn leave_lost_data_folder() -> Vec<String> {
    keep(mark_lost);
    end_lost_sessions()
}

/// The data folder in use, if any, is lost.
fn mark_lost() {
    if let Some(in_use) = lock_table(&IN_USE).as_mut() {
        in_use.lost.get_or_insert_with(Vec::new);
    }
}

/// What [`give_up_data_folder`] left.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFolderGivenUp {
    /// The choice that was opening. `None` for the data folder the
    /// environment sets.
    pub choice: Option<ChoiceName>,
    /// The vaults that ended with it.
    pub ended: Vec<String>,
}

/// The person gives up a data folder whose opening does not end. Nobody waits
/// for the calls that were running any longer, and this run has no data folder
/// until another opening finds one. Vaults still open there (it was lost while
/// Upriv ran) end as in [`leave_lost_data_folder`], and no switch waits for
/// them. Works in memory alone, so it answers whatever the drive does.
pub fn give_up_data_folder() -> DataFolderGivenUp {
    let (place, logger) = give_up_calls(|| {
        mark_lost();
        (give_up_opening(), give_up_logging())
    });
    // What closing its log still does there, nobody waits for.
    let _ = std::thread::Builder::new()
        .name("upriv-end-log".into())
        .spawn(move || drop(logger));
    let ended = end_lost().map_or_else(Vec::new, |(vaults, ended)| {
        leave_behind(&vaults);
        ended
    });
    DataFolderGivenUp {
        choice: place.map(|place| place.choice_name()),
        ended,
    }
}

/// End every session still open in the lost data folder (an open that ended
/// after the resolve leaves one), as after a crash ([`end_sessions_under`]): its
/// attach and its plain-text sync stop, its keys are wiped, and its mount is
/// released, which this waits for, for as long as work that holds a session
/// may take to end.
///
/// Nothing is written: that data folder's `state.json` still names each
/// session, and a plain-text folder stays as it is with its record there,
/// so each vault recovers once that data folder is back. The plain-text
/// folder is never wiped here: with the store out of reach, it may hold the
/// only copy of the vault's newest files.
///
/// Returns the names of every vault that ended with that data folder so
/// far, those whose drive core found gone before the resolve did included;
/// nothing while the data folder in use is not lost.
pub fn end_lost_sessions() -> Vec<String> {
    let Some((vaults, ended)) = end_lost() else {
        return Vec::new();
    };
    // One still held keeps its vault busy, which a switch away waits for.
    wait_all_let_go(&vaults);
    ended
}

/// [`end_lost_sessions`] with no wait: the `vaults/` of the lost data folder,
/// and the names of every vault that ended with it so far.
fn end_lost() -> Option<(PathBuf, Vec<String>)> {
    let lost = lost_vaults()?;
    // Not under the lock: a log line of an end may look for a data folder.
    let mut ended = end_sessions_under(&lost);
    if let Some(InUse {
        vaults,
        lost: Some(names),
        ..
    }) = lock_table(&IN_USE).as_mut()
    {
        if *vaults == lost {
            names.append(&mut ended);
            ended.clone_from(names);
        }
    }
    Some((lost, ended))
}

/// The `vaults/` of the data folder in use, once it is lost.
fn lost_vaults() -> Option<PathBuf> {
    let in_use = lock_table(&IN_USE);
    let in_use = in_use.as_ref().filter(|in_use| in_use.lost.is_some())?;
    Some(in_use.vaults.clone())
}

/// A close or an open of a vault of the lost data folder still runs. Each
/// fails or ends on its own; a switch away waits for it.
pub(crate) fn lost_work_runs() -> bool {
    lost_vaults().is_some_and(|lost| busy_vault_dirs().iter().any(|dir| dir.starts_with(&lost)))
}

/// No data folder is in use, as when the process starts.
#[cfg(test)]
pub(crate) fn forget_data_folder_in_use() {
    *lock_table(&IN_USE) = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::is_vault_open_at;
    use crate::test_support::{data_folder_with, FAST_KDF};
    use crate::vault::{create_vault, open_vault};

    /// A data folder holding the vault `id`, open: the data folder's root
    /// and the vault's folder.
    fn open_in_own_data_folder(
        id: &str,
        name: &str,
    ) -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        let settings = toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n\
             [storage]\nmode = \"encrypted\"\n"
        ))
        .unwrap();
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        open_vault(&root, id, b"pass-word-ok").unwrap();
        let vault_dir = root.vault_dir(id).unwrap();
        (tmp, root.root().to_path_buf(), vault_dir)
    }

    /// The data folder in use is process-wide, as the data folder tests'
    /// environment is: they take turns.
    fn one_data_folder_at_a_time() -> std::sync::MutexGuard<'static, ()> {
        let turn = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        forget_data_folder_in_use();
        turn
    }

    #[test]
    fn a_lost_data_folder_ends_its_vaults_and_keeps_their_names() {
        let _turn = one_data_folder_at_a_time();
        let (_lost_folder, lost_root, lost) = open_in_own_data_folder("lost-notes", "Lost notes");
        let (_other_folder, _, other) = open_in_own_data_folder("other-notes", "Other notes");
        data_folder_entered(&lost_root);

        // In use and not lost: nothing ends, even through the apply's call.
        assert!(end_lost_sessions().is_empty());
        assert!(is_vault_open_at(&lost));

        let ended = leave_lost_data_folder();
        assert_eq!(ended, vec!["Lost notes".to_string()]);
        assert!(!is_vault_open_at(&lost));
        // A vault of another data folder is not this one's to end.
        assert!(is_vault_open_at(&other));
        // The names stay for the calls that follow, until a data folder is in use again.
        assert_eq!(end_lost_sessions(), vec!["Lost notes".to_string()]);
        assert!(!lost_work_runs());

        data_folder_entered(&lost_root);
        assert!(end_lost_sessions().is_empty());
        drop(crate::session::take_session(&other).unwrap());
        forget_data_folder_in_use();
    }

    #[test]
    fn a_seal_is_scoped_to_the_phone_tree_even_with_the_same_mount_and_id() {
        let _turn = one_data_folder_at_a_time();
        let root = DataFolder::new(crate::host_fs::SAF_DATA_FOLDER);
        let dir = root.vault_dir("notes").unwrap();
        let mount = |uri: &str| {
            *lock_table(&IN_USE) = Some(InUse {
                activation: String::new(),
                root: root.root().to_path_buf(),
                vaults: root.vaults_dir(),
                tree: Some(crate::host_fs::tree_root(uri)),
                lost: None,
            });
        };
        mount("content://test/a");
        let first = vault_key(&dir).unwrap();
        mount("content://test/b");
        assert_ne!(vault_key(&dir).unwrap(), first);
        mount("content://test/a");
        assert_eq!(vault_key(&dir).unwrap(), first);
        forget_data_folder_in_use();
    }

    #[test]
    fn repeated_probes_skip_cleanup_but_a_remounted_folder_needs_it() {
        let _turn = one_data_folder_at_a_time();
        let tmp = tempfile::tempdir().unwrap();
        assert!(data_folder_entered(tmp.path()));
        assert!(!data_folder_entered(tmp.path()));
        assert!(mark_data_folder_entered(tmp.path(), true));
        assert!(!data_folder_entered(tmp.path()));
        forget_data_folder_in_use();
    }

    /// Giving up asks nothing of any disk: what was opening is named, its
    /// vaults end, requests find no data folder, and a call of the opening
    /// that goes on late changes nothing.
    #[test]
    fn a_data_folder_given_up_leaves_no_data_folder_and_nothing_to_wait_for() {
        use crate::folder_list::data_folder::DataFolderPlace;
        use crate::paths::opened::{forget_opened_choice, set_found, set_trying};

        let _calls = crate::calls::one_test_at_a_time();
        let _turn = one_data_folder_at_a_time();
        let (_folder, root, vault_dir) = open_in_own_data_folder("stuck-notes", "Stuck notes");
        data_folder_entered(&root);
        forget_opened_choice();
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let (at, arrived) = std::sync::mpsc::channel();
        let opening = std::thread::spawn(move || {
            crate::run_call(move || {
                set_trying(&DataFolderPlace::Default);
                at.send(()).unwrap();
                let _ = wait.recv();
                // What a drive that answers after all leads to.
                set_found();
                data_folder_entered(&root);
            })
        });
        arrived.recv().unwrap();

        let given = give_up_data_folder();
        assert!(opening.join().unwrap().is_none(), "nobody waits for it");
        assert!(given.choice.is_some());
        assert_eq!(given.ended, vec!["Stuck notes".to_string()]);
        assert!(!is_vault_open_at(&vault_dir));
        assert!(crate::paths::chosen_data_folder().unwrap().is_none());

        go.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(active_data_folder_root().is_none());
        assert!(crate::paths::chosen_data_folder().unwrap().is_none());

        set_found();
        forget_data_folder_in_use();
    }

    /// A drive that hangs also holds the thread that lets go of a vault
    /// open there, whose lock file is on it. Another data folder opens all
    /// the same.
    #[test]
    fn a_vault_a_hung_drive_holds_keeps_no_switch_once_given_up() {
        let _calls = crate::calls::one_test_at_a_time();
        let _turn = one_data_folder_at_a_time();
        let (_folder, root, vault_dir) = open_in_own_data_folder("held-notes", "Held notes");
        data_folder_entered(&root);
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let (at, arrived) = std::sync::mpsc::channel();
        let held = vault_dir.clone();
        let holder = std::thread::spawn(move || {
            crate::session::with_open_session(&held, |_| {
                at.send(()).unwrap();
                let _ = wait.recv();
                Ok(())
            })
        });
        arrived.recv().unwrap();

        let given = give_up_data_folder();
        assert_eq!(given.ended, vec!["Held notes".to_string()]);
        let asked = std::time::Instant::now();
        assert_eq!(end_lost_sessions(), vec!["Held notes".to_string()]);
        assert!(asked.elapsed() < std::time::Duration::from_secs(5));
        assert!(!lost_work_runs());
        // Only an unlock of that same vault still waits for the thread.
        assert!(crate::session::is_letting_go(&vault_dir));

        go.send(()).unwrap();
        holder.join().unwrap().unwrap();
        crate::session::wait_let_go(&vault_dir).unwrap();
        crate::paths::opened::set_found();
        forget_data_folder_in_use();
    }

    #[test]
    fn nothing_ends_while_no_data_folder_was_in_use() {
        let _turn = one_data_folder_at_a_time();
        let (_folder, _, vault_dir) = open_in_own_data_folder("first-notes", "First notes");
        assert!(leave_lost_data_folder().is_empty());
        assert!(is_vault_open_at(&vault_dir));
        drop(crate::session::take_session(&vault_dir).unwrap());
    }
}
