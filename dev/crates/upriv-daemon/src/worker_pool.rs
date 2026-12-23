//! The threads of a lane that runs several calls at once.

use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{Builder, JoinHandle};

use crate::log_stderr;

/// Each call runs on a thread of its own, up to `most` at once; the calls
/// beyond them wait. A thread starts when a call finds the others busy, and
/// stays for the calls after it, so a lane nobody uses holds none.
pub struct WorkerPool<T> {
    thread_name: &'static str,
    most: usize,
    run: Arc<Run<T>>,
    tx: Sender<T>,
    rx: Arc<Mutex<Receiver<T>>>,
    /// The calls sent here that did not end yet.
    running: Arc<AtomicUsize>,
    workers: Vec<JoinHandle<()>>,
}

/// Runs one call to its end. `false` ends the thread that ran it.
type Run<T> = dyn Fn(T) -> bool + Send + Sync;

impl<T: Send + 'static> WorkerPool<T> {
    pub fn new(
        thread_name: &'static str,
        most: usize,
        run: impl Fn(T) -> bool + Send + Sync + 'static,
    ) -> Self {
        let (tx, rx) = channel();
        Self {
            thread_name,
            most,
            run: Arc::new(run),
            tx,
            rx: Arc::new(Mutex::new(rx)),
            running: Arc::default(),
            workers: Vec::new(),
        }
    }

    /// Whether the lane takes `call`. It refuses one only while it has no
    /// thread and the system starts none.
    pub fn send(&mut self, call: T) -> bool {
        let all_busy = self.running.load(Ordering::Relaxed) >= self.workers.len();
        if all_busy && self.workers.len() < self.most {
            match self.start_worker() {
                Ok(worker) => self.workers.push(worker),
                Err(error) => log_stderr(format_args!("start {}: {error}", self.thread_name)),
            }
        }
        if self.workers.is_empty() {
            return false;
        }
        self.running.fetch_add(1, Ordering::Relaxed);
        self.tx.send(call).is_ok()
    }

    fn start_worker(&self) -> io::Result<JoinHandle<()>> {
        let rx = Arc::clone(&self.rx);
        let run = Arc::clone(&self.run);
        let running = Arc::clone(&self.running);
        Builder::new()
            .name(format!("{}-{}", self.thread_name, self.workers.len()))
            .spawn(move || {
                let next = || rx.lock().unwrap_or_else(PoisonError::into_inner).recv();
                while let Ok(call) = next() {
                    let goes_on = run(call);
                    running.fetch_sub(1, Ordering::Relaxed);
                    if !goes_on {
                        break;
                    }
                }
            })
    }

    /// Take no more calls. Each thread ends once the calls sent before ran.
    pub fn close(self) -> Vec<JoinHandle<()>> {
        self.workers
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Receiver, RecvTimeoutError};
    use std::time::Duration;

    use super::*;

    const LONG: Duration = Duration::from_secs(30);

    /// A lane whose calls each tell their number, then run until they are let
    /// go.
    fn held_lane(most: usize) -> (WorkerPool<u32>, Receiver<u32>, Sender<()>) {
        let (started, calls) = channel();
        let (let_go, held) = channel::<()>();
        let held = Mutex::new(held);
        let lane = WorkerPool::new("test", most, move |call| {
            started.send(call).unwrap();
            held.lock().unwrap().recv_timeout(LONG).unwrap();
            true
        });
        (lane, calls, let_go)
    }

    fn join(lane: WorkerPool<u32>) {
        for worker in lane.close() {
            worker.join().unwrap();
        }
    }

    #[test]
    fn each_call_that_finds_the_others_busy_gets_a_thread() {
        let (mut lane, calls, let_go) = held_lane(3);
        assert!(lane.workers.is_empty(), "nobody used the lane");
        assert!((0..3).all(|call| lane.send(call)));
        let mut running: Vec<_> = (0..3).map(|_| calls.recv_timeout(LONG).unwrap()).collect();
        running.sort_unstable();
        assert_eq!(running, [0, 1, 2], "all three run at once");

        // A fourth waits for one of them.
        assert!(lane.send(3));
        assert_eq!(lane.workers.len(), 3);
        let early = calls.recv_timeout(Duration::from_millis(50));
        assert_eq!(early, Err(RecvTimeoutError::Timeout));
        let_go.send(()).unwrap();
        assert_eq!(calls.recv_timeout(LONG), Ok(3));

        (0..3).for_each(|_| let_go.send(()).unwrap());
        join(lane);
    }

    #[test]
    fn a_call_that_finds_a_thread_free_starts_none() {
        let (mut lane, calls, let_go) = held_lane(3);
        for call in 0..5 {
            assert!(lane.send(call));
            assert_eq!(calls.recv_timeout(LONG), Ok(call));
            let_go.send(()).unwrap();
            while lane.running.load(Ordering::Relaxed) > 0 {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        assert_eq!(lane.workers.len(), 1);
        join(lane);
    }

    #[test]
    fn what_was_sent_before_the_close_still_runs() {
        let (mut lane, calls, let_go) = held_lane(1);
        assert!((0..4).all(|call| lane.send(call)));
        (0..4).for_each(|_| let_go.send(()).unwrap());
        join(lane);
        assert_eq!(calls.iter().collect::<Vec<_>>(), [0, 1, 2, 3]);
    }
}
