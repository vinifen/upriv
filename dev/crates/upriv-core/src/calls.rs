//! The calls a person can give up.
//!
//! A drive can hang without an error: a read of it then never returns, and
//! nothing ends the thread that waits for it. The calls that open a data
//! folder, list its vaults, and change its settings run one after another,
//! so one stuck there would hold every other. Each runs on a thread of its
//! own ([`run_call`]), and nobody waits any longer for the ones running once
//! the person gives the data folder up ([`give_up_calls`]).
//!
//! A call given up does nothing more. Its thread unwinds at its next step on
//! any disk (`host_fs` asks [`still_wanted`] before each), so what it held
//! is let go and nothing it reads late reaches the data folder opened after
//! it. What a call changes in this process about the data folder in use goes
//! through [`keep`], and a [`CallLock`] it holds counts as free at once. A
//! call that opens a data folder and still waits for its turn then does not
//! start ([`run_opening`]).

use std::cell::RefCell;
use std::io;
use std::panic::resume_unwind;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use crate::session::lock_table;

#[derive(Default)]
struct Call {
    given_up: AtomicBool,
    ended: AtomicBool,
}

impl Call {
    fn is_given_up(&self) -> bool {
        self.given_up.load(Ordering::SeqCst)
    }
}

/// The calls running now. Each change of a call, and each [`keep`], is made
/// under this lock.
static CALLS: Mutex<Vec<Arc<Call>>> = Mutex::new(Vec::new());

/// How many times the calls were given up. Changed under the lock of [`CALLS`].
static GIVE_UPS: AtomicU64 = AtomicU64::new(0);

/// A call ended or was given up.
static CHANGED: Condvar = Condvar::new();

thread_local! {
    /// The call this thread runs; none on the thread of a job or a check.
    static CURRENT: RefCell<Option<Arc<Call>>> = const { RefCell::new(None) };
}

/// Ends the call once its work did, also by a panic.
struct Running(Arc<Call>);

impl Drop for Running {
    fn drop(&mut self) {
        let _calls = lock_table(&CALLS);
        self.0.ended.store(true, Ordering::SeqCst);
        CHANGED.notify_all();
    }
}

/// What unwinds the thread of a call given up. No panic hook runs for it.
struct GivenUp;

/// Run `work` as a call the person can give up, and wait for its answer.
/// `None` once it is given up. A panic of `work` goes on in the caller.
pub fn run_call<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    run(None, work)
}

/// The mark of a call sent now, for [`run_opening`].
pub fn give_ups() -> u64 {
    GIVE_UPS.load(Ordering::SeqCst)
}

/// [`run_call`] for a call that opens a data folder, sent at the mark `sent`
/// ([`give_ups`]). `None` also when the person gave the calls up while it
/// waited for its turn: it would look at the same drive again, and everything
/// sent after it would wait behind it.
pub fn run_opening<T: Send + 'static>(
    sent: u64,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    run(Some(sent), work)
}

fn run<T: Send + 'static>(
    opening: Option<u64>,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let call = Arc::new(Call::default());
    {
        let mut calls = lock_table(&CALLS);
        if opening.is_some_and(|sent| sent != give_ups()) {
            return None;
        }
        calls.push(Arc::clone(&call));
    }
    let running = Running(Arc::clone(&call));
    let thread = thread::Builder::new()
        .name("upriv-call".into())
        .spawn(move || {
            CURRENT.set(Some(Arc::clone(&running.0)));
            let _running = running;
            work()
        });
    let mut calls = lock_table(&CALLS);
    while !call.ended.load(Ordering::SeqCst) && !call.is_given_up() {
        calls = CHANGED.wait(calls).unwrap_or_else(PoisonError::into_inner);
    }
    calls.retain(|running| !Arc::ptr_eq(running, &call));
    drop(calls);
    if !call.ended.load(Ordering::SeqCst) {
        return None;
    }
    match thread.expect("spawn a call's thread").join() {
        Ok(answer) => Some(answer),
        Err(panic) if panic.is::<GivenUp>() => None,
        Err(panic) => resume_unwind(panic),
    }
}

/// Nobody waits any longer for the calls running now. `change`, under the
/// rules of [`keep`], is made in the same step, so the next call finds it.
pub(crate) fn give_up_calls<T>(change: impl FnOnce() -> T) -> T {
    let calls = lock_table(&CALLS);
    for call in calls.iter() {
        call.given_up.store(true, Ordering::SeqCst);
    }
    GIVE_UPS.fetch_add(1, Ordering::SeqCst);
    CHANGED.notify_all();
    change()
}

fn current() -> Option<Arc<Call>> {
    CURRENT.with_borrow(Clone::clone)
}

fn is_given_up() -> bool {
    CURRENT.with_borrow(|call| call.as_ref().is_some_and(|call| call.is_given_up()))
}

/// Asked before each step on a disk. The thread of a call given up unwinds
/// here; while it does, what its guards still try fails.
pub(crate) fn still_wanted() -> io::Result<()> {
    if !is_given_up() {
        return Ok(());
    }
    if thread::panicking() {
        return Err(io::Error::other("the call was given up"));
    }
    resume_unwind(Box::new(GivenUp))
}

/// Make `change` to what this process keeps about the data folder in use. A
/// call given up makes none, and [`give_up_calls`] waits for one being made.
/// `change` touches no disk and makes no call of this module.
pub(crate) fn keep<T>(change: impl FnOnce() -> T) -> T {
    let calls = lock_table(&CALLS);
    if is_given_up() {
        drop(calls);
        resume_unwind(Box::new(GivenUp));
    }
    change()
}

/// How often a wait for a [`CallLock`] looks whether its holder was given up.
const HOLDER_POLL: Duration = Duration::from_millis(100);

/// A lock of the whole process held while files are read and written. It
/// counts as free once the call that holds it was given up, since that call
/// writes nothing more.
pub(crate) struct CallLock {
    holder: Mutex<Option<Holder>>,
    freed: Condvar,
}

struct Holder {
    turn: u64,
    call: Option<Arc<Call>>,
}

impl CallLock {
    pub(crate) const fn new() -> Self {
        Self {
            holder: Mutex::new(None),
            freed: Condvar::new(),
        }
    }

    pub(crate) fn lock(&self) -> CallGuard<'_> {
        static TURNS: AtomicU64 = AtomicU64::new(0);
        let held = |holder: &Option<Holder>| {
            holder
                .as_ref()
                .is_some_and(|holder| !holder.call.as_ref().is_some_and(|call| call.is_given_up()))
        };
        let mut holder = lock_table(&self.holder);
        while held(&holder) {
            (holder, _) = self
                .freed
                .wait_timeout(holder, HOLDER_POLL)
                .unwrap_or_else(PoisonError::into_inner);
        }
        let turn = TURNS.fetch_add(1, Ordering::Relaxed);
        *holder = Some(Holder {
            turn,
            call: current(),
        });
        CallGuard { lock: self, turn }
    }
}

/// Holds a [`CallLock`] until it goes.
#[must_use]
pub(crate) struct CallGuard<'a> {
    lock: &'a CallLock,
    turn: u64,
}

impl Drop for CallGuard<'_> {
    fn drop(&mut self) {
        let mut holder = lock_table(&self.lock.holder);
        // Another holder took the lock over from a call given up.
        if holder.as_ref().is_some_and(|held| held.turn == self.turn) {
            *holder = None;
            self.lock.freed.notify_one();
        }
    }
}

/// The calls are the whole process's: the tests that run or give up some take
/// turns.
#[cfg(test)]
pub(crate) fn one_test_at_a_time() -> std::sync::MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    lock_table(&TURN)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// A call that waits where `hold` leaves it until `go` is sent, then runs
    /// `after`. Answers once it is waiting.
    fn stuck_call(
        hold: impl FnOnce() + Send + 'static,
    ) -> (mpsc::Sender<()>, thread::JoinHandle<Option<()>>) {
        let (go, wait) = mpsc::channel();
        let (at, arrived) = mpsc::channel();
        let caller = thread::spawn(move || {
            run_call(move || {
                let _ = at.send(());
                let _ = wait.recv();
                hold();
            })
        });
        arrived.recv().unwrap();
        (go, caller)
    }

    #[test]
    fn a_call_answers_what_its_work_did() {
        let _turn = one_test_at_a_time();
        assert_eq!(run_call(|| 7), Some(7));
        let panicked = std::panic::catch_unwind(|| run_call(|| panic!("the work")));
        assert!(panicked.is_err(), "its panic goes on in the caller");
    }

    #[test]
    fn nobody_waits_for_a_call_given_up_and_it_touches_no_disk_after() {
        let _turn = one_test_at_a_time();
        let tmp = tempfile::tempdir().unwrap();
        let late = tmp.path().join("late.txt");
        let (ended, end) = mpsc::channel::<()>();
        let written = late.clone();
        let (go, caller) = stuck_call(move || {
            let _ended = ended;
            let _ = crate::host_fs::write(&written, b"late");
            unreachable!("its thread unwinds at the first step on a disk");
        });

        give_up_calls(|| ());
        assert_eq!(caller.join().unwrap(), None);
        go.send(()).unwrap();
        assert!(end.recv().is_err(), "the thread let go of what it held");
        assert!(!late.exists());
        assert_eq!(run_call(|| 7), Some(7), "the next call is not given up");
    }

    #[test]
    fn an_opening_that_waited_while_the_calls_were_given_up_does_not_start() {
        let _turn = one_test_at_a_time();
        let sent = give_ups();
        assert_eq!(run_opening(sent, || 7), Some(7));
        give_up_calls(|| ());
        assert_eq!(
            run_opening(sent, || unreachable!("it does not start")),
            None::<()>
        );
        assert_eq!(run_opening(give_ups(), || 7), Some(7), "one sent after");
    }

    #[test]
    fn a_call_given_up_changes_nothing_this_process_keeps() {
        let _turn = one_test_at_a_time();
        static KEPT: AtomicBool = AtomicBool::new(false);
        let (ended, end) = mpsc::channel::<()>();
        let (go, caller) = stuck_call(move || {
            let _ended = ended;
            keep(|| KEPT.store(true, Ordering::SeqCst));
        });
        give_up_calls(|| ());
        assert_eq!(caller.join().unwrap(), None);
        go.send(()).unwrap();
        assert!(end.recv().is_err());
        assert!(!KEPT.load(Ordering::SeqCst));
    }

    #[test]
    fn a_lock_held_by_a_call_given_up_is_free() {
        let _turn = one_test_at_a_time();
        static LOCK: CallLock = CallLock::new();
        let (held, holds) = mpsc::channel();
        let (go, wait) = mpsc::channel::<()>();
        let (ended, end) = mpsc::channel::<()>();
        let caller = thread::spawn(move || {
            run_call(move || {
                let _ended = ended;
                let _guard = LOCK.lock();
                held.send(()).unwrap();
                let _ = wait.recv();
            })
        });
        holds.recv().unwrap();
        give_up_calls(|| ());
        caller.join().unwrap();

        let guard = LOCK.lock();
        go.send(()).unwrap();
        assert!(end.recv().is_err());
        // The late end of the first holder does not free the second one's.
        assert!(lock_table(&LOCK.holder).is_some());
        drop(guard);
        assert!(lock_table(&LOCK.holder).is_none());
    }
}
