//! File identity lookup runs before file-lease admission, off async workers.
use super::*;

static SLOTS: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();

pub(super) async fn resolve<T, F>(
    cancellation: Option<tokio::sync::watch::Receiver<bool>>,
    lookup: F,
) -> Result<Option<T>, JsonRpcError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let slots =
        SLOTS.get_or_init(|| Arc::new(Semaphore::new(crate::tool_budget::MAX_IN_FLIGHT_READS)));
    resolve_with_slots(slots.clone(), cancellation, lookup).await
}

async fn resolve_with_slots<T, F>(
    slots: Arc<Semaphore>,
    mut cancellation: Option<tokio::sync::watch::Receiver<bool>>,
    lookup: F,
) -> Result<Option<T>, JsonRpcError>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let permit = tokio::select! {
        biased;
        _ = wait_for_tool_cancellation(&mut cancellation) => return Ok(None),
        permit = slots.acquire_owned() => permit
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?,
    };
    let (_owner, owner_closed) = tokio::sync::watch::channel(());
    let worker = tokio::task::spawn_blocking(move || {
        // A cancelled waiter cannot release capacity while OS lookup still runs.
        // Even repeated aborts leave at most eight outstanding blocking bodies.
        let _permit = permit;
        if owner_closed.has_changed().is_err() {
            return None;
        }
        Some(lookup())
    });
    tokio::select! {
        biased;
        _ = wait_for_tool_cancellation(&mut cancellation) => Ok(None),
        result = worker => result.map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    #[tokio::test]
    async fn cancellation_answers_without_waiting_for_blocked_identity_io() {
        let (cancel, receiver) = tokio::sync::watch::channel(false);
        let (entered, entering) = oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let mut lookup = Box::pin(resolve(Some(receiver), move || {
            let _ = entered.send(());
            let _ = released.recv();
        }));
        poll_fn(|cx| {
            assert!(lookup.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        entering.await.unwrap();
        cancel.send(true).unwrap();
        let result = tokio::time::timeout(Duration::from_millis(250), &mut lookup).await;
        // Always release the blocking fixture before reporting failure.
        drop(release);
        assert!(
            matches!(result, Ok(Ok(None))),
            "identity IO blocked cancellation: {result:?}"
        );
    }
    #[tokio::test]
    async fn cancelled_lookup_retains_its_slot_until_the_worker_exits() {
        let slots = Arc::new(Semaphore::new(1));
        let (entered, entering) = oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let mut lookup = Box::pin(resolve_with_slots(slots.clone(), None, move || {
            let _ = entered.send(());
            let _ = released.recv();
        }));
        poll_fn(|cx| {
            assert!(lookup.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        entering.await.unwrap();
        drop(lookup);
        assert_eq!(slots.available_permits(), 0);
        let (cancel, receiver) = tokio::sync::watch::channel(false);
        let mut waiting = Box::pin(resolve_with_slots(slots.clone(), Some(receiver), || {
            panic!("cancelled queued lookup must never run");
        }));
        poll_fn(|cx| {
            assert!(waiting.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        cancel.send(true).unwrap();
        assert!(waiting.await.unwrap().is_none());
        assert_eq!(slots.available_permits(), 0);
        drop(release);
        let recovered = tokio::time::timeout(Duration::from_secs(5), slots.clone().acquire_owned())
            .await
            .unwrap()
            .unwrap();
        drop(recovered);
        assert_eq!(slots.available_permits(), 1);
    }
}
