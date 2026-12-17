//! Connecting a saved profile with retries. The UI shows "try N/5" from the
//! `connect-progress` events and can stop an attempt with `cancel_connect`.

use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use uuid::Uuid;

pub const MAX_ATTEMPTS: u32 = 5;
pub const RETRY_DELAY: Duration = Duration::from_secs(1);
pub const CONNECT_PROGRESS: &str = "connect-progress";

/// Sent before every attempt, and once more with `done: true` when connecting ends.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectProgress {
    pub id: Uuid,
    pub attempt: u32,
    pub max_attempts: u32,
    /// Why the previous attempt failed.
    pub last_error: Option<String>,
    pub done: bool,
}

/// Connections being opened right now, so the UI can cancel them.
#[derive(Default)]
pub struct Connecting {
    pending: Mutex<HashMap<Uuid, Arc<Notify>>>,
}

impl Connecting {
    fn register(&self, id: Uuid) -> Arc<Notify> {
        let notify = Arc::new(Notify::new());
        let previous = self.pending.lock().unwrap().insert(id, notify.clone());
        // A second connect for the same profile replaces the first one.
        if let Some(previous) = previous {
            previous.notify_one();
        }
        notify
    }

    fn unregister(&self, id: Uuid, notify: &Arc<Notify>) {
        let mut pending = self.pending.lock().unwrap();
        if pending.get(&id).is_some_and(|n| Arc::ptr_eq(n, notify)) {
            pending.remove(&id);
        }
    }

    /// Stop connecting `id`. Returns false if it wasn't connecting.
    pub fn cancel(&self, id: Uuid) -> bool {
        match self.pending.lock().unwrap().get(&id) {
            Some(notify) => {
                // notify_one keeps a permit, so a cancel between two awaits isn't lost.
                notify.notify_one();
                true
            }
            None => false,
        }
    }
}

/// Errors that won't fix themselves by trying again (wrong password, bad URI …).
pub fn is_retryable(e: &AppError) -> bool {
    use mongodb::error::ErrorKind;
    match e {
        AppError::Mongo(err) => !matches!(
            err.kind.as_ref(),
            ErrorKind::Authentication { .. } | ErrorKind::InvalidArgument { .. }
        ),
        AppError::Io(_) => true,
        _ => false,
    }
}

/// Run `attempt` up to `MAX_ATTEMPTS` times, reporting progress, until it
/// succeeds, fails with an error that retrying can't fix, or is cancelled.
pub async fn with_retry<T, F, Fut>(
    connecting: &Connecting,
    id: Uuid,
    retry_delay: Duration,
    mut report: impl FnMut(ConnectProgress),
    mut attempt: F,
) -> AppResult<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = AppResult<T>>,
{
    let cancel = connecting.register(id);
    let mut last_error: Option<String> = None;
    let mut result = Err(AppError::Cancelled);
    for n in 1..=MAX_ATTEMPTS {
        report(ConnectProgress {
            id,
            attempt: n,
            max_attempts: MAX_ATTEMPTS,
            last_error: last_error.clone(),
            done: false,
        });
        let outcome = tokio::select! {
            r = attempt() => r,
            _ = cancel.notified() => break,
        };
        match outcome {
            Ok(v) => {
                result = Ok(v);
                break;
            }
            Err(e) if !is_retryable(&e) => {
                result = Err(e);
                break;
            }
            Err(e) if n == MAX_ATTEMPTS => {
                result = Err(AppError::msg(format!(
                    "Could not connect after {MAX_ATTEMPTS} tries.\n\n{e}"
                )));
            }
            Err(e) => {
                last_error = Some(e.to_string());
                tokio::select! {
                    _ = tokio::time::sleep(retry_delay) => {}
                    _ = cancel.notified() => break,
                }
            }
        }
    }
    connecting.unregister(id, &cancel);
    report(ConnectProgress {
        id,
        attempt: 0,
        max_attempts: MAX_ATTEMPTS,
        last_error: None,
        done: true,
    });
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn io_err() -> AppError {
        AppError::Io(std::io::Error::other("network down"))
    }

    #[tokio::test]
    async fn retries_until_success() {
        let connecting = Connecting::default();
        let calls = &AtomicU32::new(0);
        let mut seen = Vec::new();
        let r = with_retry(
            &connecting,
            Uuid::new_v4(),
            Duration::ZERO,
            |p| seen.push(p),
            || async move {
                if calls.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err(io_err())
                } else {
                    Ok(42)
                }
            },
        )
        .await;
        assert_eq!(r.unwrap(), 42);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let attempts: Vec<u32> = seen.iter().filter(|p| !p.done).map(|p| p.attempt).collect();
        assert_eq!(attempts, vec![1, 2, 3]);
        let first_error = seen[1].last_error.as_deref().unwrap();
        assert!(first_error.contains("network down"));
        assert!(seen.last().unwrap().done);
    }

    #[tokio::test]
    async fn gives_up_after_max_attempts() {
        let connecting = Connecting::default();
        let calls = &AtomicU32::new(0);
        let r: AppResult<()> = with_retry(
            &connecting,
            Uuid::new_v4(),
            Duration::ZERO,
            |_| {},
            || async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(io_err())
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), MAX_ATTEMPTS);
        assert!(r.unwrap_err().to_string().contains("after 5 tries"));
    }

    #[tokio::test]
    async fn does_not_retry_permanent_errors() {
        let connecting = Connecting::default();
        let calls = &AtomicU32::new(0);
        let r: AppResult<()> = with_retry(
            &connecting,
            Uuid::new_v4(),
            Duration::ZERO,
            |_| {},
            || async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(AppError::msg("Username is required"))
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(r.unwrap_err().to_string(), "Username is required");
    }

    #[tokio::test]
    async fn cancel_stops_a_hanging_attempt() {
        let connecting = Arc::new(Connecting::default());
        let id = Uuid::new_v4();
        let c = connecting.clone();
        let task = tokio::spawn(async move {
            let hang = std::future::pending::<AppResult<()>>;
            with_retry(&c, id, Duration::ZERO, |_| {}, hang).await
        });
        while !connecting.cancel(id) {
            tokio::task::yield_now().await;
        }
        let r = task.await.unwrap();
        assert!(matches!(r, Err(AppError::Cancelled)));
        assert!(!connecting.cancel(id), "cancelled connect is unregistered");
    }

    #[test]
    fn permanent_vs_transient() {
        assert!(is_retryable(&io_err()));
        assert!(!is_retryable(&AppError::Keychain("denied".into())));
        assert!(!is_retryable(&AppError::UnknownProfile));
    }
}
