//! How many files an import reads, encrypts, and writes at once. Two imports
//! each take the whole count: the workers of an import into a new vault, on
//! the pack lane (a file or folder, `vault/os_import.rs`; a `.7z`, whose
//! workers each decode one block at a time, `vault/seven_zip.rs`), and the
//! file manager's, whose files each come in a call of their own
//! ([`in_import_slot`]). Both can run at once, so up to twice the count of
//! files stream together.
//!
//! What is written waits for its group to be on the disk (`import_line`),
//! which takes the drive's time, not the processor's, and none of these
//! slots. A single core stays on one file. One import alone leaves cores for
//! the interface, unlock, and close.

use std::sync::{Condvar, Mutex, PoisonError};
use std::time::Duration;

use crate::error::Result;
use crate::session::{lock_table, Job};

/// `phone` uses the smaller cap (Android and iOS). Desktop uses the larger one.
fn import_slots_for(cores: usize, phone: bool) -> usize {
    let cores = cores.max(1);
    if phone {
        cores.saturating_sub(1).clamp(1, 2)
    } else {
        cores.saturating_sub(2).clamp(1, 4)
    }
}

pub(super) fn import_slots() -> usize {
    let cores = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1);
    import_slots_for(cores, cfg!(any(target_os = "android", target_os = "ios")))
}

/// How many calls stream a file now, and the signal that one ended.
struct Slots {
    taken: Mutex<usize>,
    freed: Condvar,
}

static SLOTS: Slots = Slots {
    taken: Mutex::new(0),
    freed: Condvar::new(),
};

/// Run `write`, which reads, encrypts, and writes the file of the call `job`,
/// once fewer than [`import_slots`] other calls do. A stop of `job` ends the
/// wait.
pub(super) fn in_import_slot<T>(job: &Job, write: impl FnOnce() -> Result<T>) -> Result<T> {
    SLOTS.run(import_slots(), job, write)
}

impl Slots {
    fn run<T>(&self, count: usize, job: &Job, work: impl FnOnce() -> Result<T>) -> Result<T> {
        /// How often the wait looks for a stop.
        const STOP_POLL: Duration = Duration::from_millis(100);
        let mut taken = lock_table(&self.taken);
        loop {
            job.ensure_running()?;
            if *taken < count {
                break;
            }
            let waited = self.freed.wait_timeout(taken, STOP_POLL);
            taken = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
        *taken += 1;
        drop(taken);
        let _slot = Slot(self);
        work()
    }
}

/// One slot taken, given back when dropped, after a panic too.
struct Slot<'s>(&'s Slots);

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *lock_table(&self.0.taken) -= 1;
        self.0.freed.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::error::UprivError;

    #[test]
    fn one_core_imports_one_file() {
        assert_eq!(import_slots_for(0, false), 1);
        assert_eq!(import_slots_for(1, false), 1);
        assert_eq!(import_slots_for(1, true), 1);
        assert_eq!(import_slots_for(2, true), 1);
    }

    #[test]
    fn spare_cores_are_capped() {
        assert_eq!(import_slots_for(4, false), 2);
        assert_eq!(import_slots_for(8, false), 4);
        assert_eq!(import_slots_for(16, false), 4);
        assert_eq!(import_slots_for(4, true), 2);
        assert_eq!(import_slots_for(8, true), 2);
    }

    fn no_slots() -> Slots {
        Slots {
            taken: Mutex::new(0),
            freed: Condvar::new(),
        }
    }

    #[test]
    fn no_more_calls_than_slots_stream_at_once() {
        let slots = no_slots();
        let (now, most, done) = (
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        );
        std::thread::scope(|scope| {
            for _ in 0..12 {
                scope.spawn(|| {
                    let work = || {
                        most.fetch_max(now.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(5));
                        now.fetch_sub(1, Ordering::SeqCst);
                        done.fetch_add(1, Ordering::SeqCst);
                        Ok(())
                    };
                    slots.run(3, &Job::untracked(), work).unwrap();
                });
            }
        });
        assert_eq!(done.into_inner(), 12);
        assert!(most.into_inner() <= 3);
        assert_eq!(slots.taken.into_inner().unwrap(), 0);
    }

    #[test]
    fn a_stop_ends_the_wait_for_a_slot() {
        let slots = no_slots();
        let stop = Arc::new(AtomicBool::new(false));
        let job = Job::stopped_by(Arc::clone(&stop));
        let waited = slots.run(1, &Job::untracked(), || {
            std::thread::scope(|scope| {
                let waiting = scope.spawn(|| slots.run(1, &job, || Ok(())));
                std::thread::sleep(Duration::from_millis(20));
                stop.store(true, Ordering::Relaxed);
                waiting.join().unwrap()
            })
        });
        assert!(matches!(waited, Err(UprivError::JobStopped)), "{waited:?}");
        assert_eq!(slots.taken.into_inner().unwrap(), 0);
    }

    #[test]
    fn a_panic_gives_its_slot_back() {
        let slots = no_slots();
        let job = Job::untracked();
        let work = || slots.run(1, &job, || -> Result<()> { panic!("test") });
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
        assert!(caught.is_err());
        slots.run(1, &job, || Ok(())).unwrap();
    }
}
