//! Work that removes what the system kept of a vault folder's files (previews,
//! Trash items, recent files), on threads no close waits for.
//!
//! A close answers at once. Only a normal quit waits for this work, since the
//! process would end under it, and never longer than [`QUIT_WAIT`].

use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// How long a normal quit waits at most.
const QUIT_WAIT: Duration = Duration::from_secs(2 * 60);

struct Progress {
    running: usize,
    hurried: bool,
}

static PROGRESS: Mutex<Progress> = Mutex::new(Progress {
    running: 0,
    hurried: false,
});
static CHANGED: Condvar = Condvar::new();

/// One piece of the work, from its request until it is dropped.
pub(crate) struct TraceCleanup(());

impl TraceCleanup {
    pub(crate) fn begin() -> Self {
        PROGRESS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running += 1;
        Self(())
    }
}

impl Drop for TraceCleanup {
    fn drop(&mut self) {
        let mut progress = PROGRESS.lock().unwrap_or_else(PoisonError::into_inner);
        progress.running = progress.running.saturating_sub(1);
        drop(progress);
        CHANGED.notify_all();
    }
}

/// A normal quit: wait until the work that closes left is done.
pub fn wait_for_trace_cleanup() {
    wait_up_to(QUIT_WAIT);
}

/// Quit now ends that wait, now and later.
pub fn hurry_trace_cleanup() {
    PROGRESS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .hurried = true;
    CHANGED.notify_all();
}

/// True when no work was left.
fn wait_up_to(limit: Duration) -> bool {
    let end = Instant::now() + limit;
    let mut progress = PROGRESS.lock().unwrap_or_else(PoisonError::into_inner);
    while progress.running > 0 && !progress.hurried {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        progress = CHANGED
            .wait_timeout(progress, left)
            .unwrap_or_else(PoisonError::into_inner)
            .0;
    }
    progress.running == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quit_waits_for_the_work_and_never_past_its_limit() {
        let work = TraceCleanup::begin();
        let start = Instant::now();
        assert!(!wait_up_to(Duration::from_millis(50)));
        assert!(start.elapsed() < Duration::from_secs(5));
        drop(work);
        // Work of tests beside this one ends on its own.
        assert!(wait_up_to(Duration::from_secs(60)));
    }
}
