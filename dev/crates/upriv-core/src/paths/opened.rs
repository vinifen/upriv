//! The choice of the data folder list this run opened.
//!
//! Upriv picks a data folder only when it starts, when the one in use is
//! lost, or when the person opens another. What was opened stays the answer
//! to every request until then, also once a folder above it in the list
//! answers again: two data folders hold different vaults, so Upriv never
//! changes between them on its own.
//!
//! The person can also give up an opening that does not end. No data folder
//! is in use then, and no request looks for one on any disk, until the next
//! one opens.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::calls::keep;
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

/// Where this run stands with its data folder.
struct ThisRun {
    opened: Option<OpenedChoice>,
    /// The choice a resolve tries, from before it looks at its folder.
    trying: Option<DataFolderPlace>,
    /// The person gave the last opening up.
    given_up: bool,
}

static THIS_RUN: Mutex<ThisRun> = Mutex::new(ThisRun {
    opened: None,
    trying: None,
    given_up: false,
});

pub(crate) fn opened_choice(home: &Path) -> Option<OpenedChoice> {
    lock_table(&THIS_RUN)
        .opened
        .as_ref()
        .filter(|opened| opened.home == home)
        .cloned()
}

pub(crate) fn set_opened_choice(opened: OpenedChoice) {
    keep(|| {
        let mut run = lock_table(&THIS_RUN);
        run.opened = Some(opened);
        run.given_up = false;
    });
}

/// A resolve is about to look at the folder of `place`.
pub(crate) fn set_trying(place: &DataFolderPlace) {
    keep(|| lock_table(&THIS_RUN).trying = Some(place.clone()));
}

/// A resolve found a data folder: requests look it up again.
pub(crate) fn set_found() {
    keep(|| lock_table(&THIS_RUN).given_up = false);
}

/// The person gave the opening up: this run has no data folder until another
/// opening finds one. Returns the choice that was opening, `None` for the
/// data folder the environment sets. Part of [`crate::calls::give_up_calls`].
pub(crate) fn give_up_opening() -> Option<DataFolderPlace> {
    let mut run = lock_table(&THIS_RUN);
    run.given_up = true;
    let opened = run.opened.take().map(|opened| opened.place);
    let trying = run.trying.take();
    opened.or(trying)
}

pub(crate) fn is_given_up() -> bool {
    lock_table(&THIS_RUN).given_up
}

/// The data folder opened is deleted: the next resolve starts from the top of
/// the list, as a launch does.
pub(crate) fn forget_opened_choice() {
    lock_table(&THIS_RUN).opened = None;
}

/// `place` answers again and the person was told: it is not waited for.
pub(crate) fn stop_waiting_for(home: &Path, place: &DataFolderPlace) {
    if let Some(opened) = lock_table(&THIS_RUN)
        .opened
        .as_mut()
        .filter(|opened| opened.home == home)
    {
        opened.away.retain(|away| !away.is(place));
    }
}
