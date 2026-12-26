//! The choice of the data folder list this run opened.
//!
//! Upriv picks a data folder only when it starts, when the one in use is
//! lost, or when the person opens another. What was opened stays the answer
//! to every request until then, also once a folder above it in the list
//! answers again: two data folders hold different vaults, so Upriv never
//! changes between them on its own.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::folder_list::data_folder::DataFolderPlace;
use crate::session::lock_table;

/// The choice opened, for the list in the app home it was opened from.
#[derive(Debug, Clone)]
pub(crate) struct OpenedChoice {
    pub home: PathBuf,
    /// Explicit choice to retry before the saved order after a drive loss.
    pub preferred: Option<DataFolderPlace>,
    pub place: DataFolderPlace,
    /// Where the row's folder is, when its drive has another letter or mount
    /// point than its saved path.
    pub found_at: Option<PathBuf>,
    /// The choices above it that did not answer when it was opened, first to
    /// last. One leaves once the person was told it is back.
    pub away: Vec<DataFolderPlace>,
}

static OPENED: Mutex<Option<OpenedChoice>> = Mutex::new(None);

pub(crate) fn opened_choice(home: &Path) -> Option<OpenedChoice> {
    lock_table(&OPENED)
        .as_ref()
        .filter(|opened| opened.home == home)
        .cloned()
}

pub(crate) fn set_opened_choice(opened: OpenedChoice) {
    *lock_table(&OPENED) = Some(opened);
}

/// The data folder opened is deleted: the next resolve starts from the top of
/// the list, as a launch does.
pub(crate) fn forget_opened_choice() {
    *lock_table(&OPENED) = None;
}

/// `place` answers again and the person was told: it is not waited for.
pub(crate) fn stop_waiting_for(home: &Path, place: &DataFolderPlace) {
    if let Some(opened) = lock_table(&OPENED)
        .as_mut()
        .filter(|opened| opened.home == home)
    {
        opened.away.retain(|away| !away.is(place));
    }
}
