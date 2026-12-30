use super::{
    AdmissionError, ToolBudget, ToolPermit, MAX_IN_FLIGHT_MUTATIONS, MAX_IN_FLIGHT_READS,
    MAX_IN_FLIGHT_TOOLS, MAX_QUEUED_TOOLS,
};
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

// A first poll is the synchronization point: the request has entered the
// admission queue, but no executor timing or wall-clock delay is involved.
fn poll_once<F: Future>(future: Pin<&mut F>) -> Poll<F::Output> {
    future.poll(&mut Context::from_waker(Waker::noop()))
}

fn admitted<F>(future: Pin<&mut F>) -> ToolPermit
where
    F: Future<Output = Result<ToolPermit, AdmissionError>>,
{
    match poll_once(future) {
        Poll::Ready(Ok(permit)) => permit,
        Poll::Ready(Err(error)) => panic!("unexpected admission failure: {error:?}"),
        Poll::Pending => panic!("request with available capacity must be admitted"),
    }
}

// Aggregate-only fixture occupancy isolates the defensive global gate from
// class and session limits.
struct GlobalCapacityFixture {
    budget: ToolBudget,
    slots: usize,
}

impl GlobalCapacityFixture {
    fn fill(budget: &ToolBudget) -> Self {
        let mut state = budget.lock();
        assert_eq!(state.active, state.classes.iter().sum::<usize>());
        let slots = MAX_IN_FLIGHT_TOOLS - state.active;
        assert!(slots > 0);
        state.active += slots;
        Self {
            budget: budget.clone(),
            slots,
        }
    }
}

impl Drop for GlobalCapacityFixture {
    fn drop(&mut self) {
        let mut state = self.budget.lock();
        state.active -= self.slots;
        state.dispatch();
        drop(state);
        self.budget.released.notify_waiters();
    }
}

#[tokio::test]
async fn limits_shell_concurrency_and_reports_active_work() {
    let budget = ToolBudget::new();
    let mut permits = Vec::new();
    for index in 0..4 {
        permits.push(
            budget
                .acquire(&format!("session-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let snapshot = budget.snapshot();
    assert_eq!(snapshot.active, 4);
    assert_eq!(snapshot.shell, 4);
    assert_eq!(snapshot.queued, 0);

    let mut waiter = Box::pin(budget.acquire("session-waiter", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    drop(permits);
    drop(admitted(waiter.as_mut()));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn one_session_can_use_all_read_slots_for_delegated_work() {
    let budget = ToolBudget::new();
    let mut reads = Vec::new();
    for _ in 0..MAX_IN_FLIGHT_READS {
        reads.push(admitted(
            Box::pin(budget.acquire("parent-session", "Read")).as_mut(),
        ));
    }
    let interactive_shell =
        admitted(Box::pin(budget.acquire("interactive-session", "Bash")).as_mut());

    assert_eq!(budget.snapshot().reads, MAX_IN_FLIGHT_READS);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_READS + 1);
    assert_eq!(budget.snapshot().queued, 0);

    drop((interactive_shell, reads));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn search_flood_leaves_read_and_interactive_capacity_and_recovers_on_cancel() {
    use crate::file_resources::FileResources;

    let budget = ToolBudget::new();
    let search = |session, name| {
        Box::pin(budget.acquire_files(session, name, false, FileResources::fence(false), None))
    };
    let mut running = vec![
        admitted(search("parent", "Glob").as_mut()),
        admitted(search("parent", "Grep").as_mut()),
    ];
    let mut third = search("parent", "Glob");
    assert!(poll_once(third.as_mut()).is_pending());
    let shell = admitted(Box::pin(budget.acquire("parent", "Bash")).as_mut());
    let plugin = admitted(Box::pin(budget.acquire("parent", "custom")).as_mut());
    running.push(admitted(search("a", "Grep").as_mut()));
    running.push(admitted(search("b", "Glob").as_mut()));
    let mut overflow = search("c", "Grep");
    assert!(poll_once(overflow.as_mut()).is_pending());
    let mut reads = Vec::new();
    for _ in 0..4 {
        reads.push(admitted(search("parent", "Read").as_mut()));
    }
    assert_eq!(budget.snapshot().reads, 8);
    assert_eq!(budget.snapshot().queued, 2);
    let mut waiting_read = search("other", "Read");
    assert!(poll_once(waiting_read.as_mut()).is_pending());
    drop(running.pop());
    // Cancel after grant, before claiming the search permit. Both the search
    // and aggregate read slots must become available in this same dispatch.
    drop(overflow);
    let read = admitted(waiting_read.as_mut());
    drop(running.remove(0));
    let next = admitted(third.as_mut());
    drop((next, read, reads, plugin, shell, running));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn separates_session_capacity() {
    let budget = ToolBudget::new();
    let mut first = Vec::new();
    // Eight tools exhaust one session's share while leaving read capacity open.
    for tool in [
        "Read",
        "Glob",
        "custom_tool",
        "Bash",
        "Read",
        "Read",
        "Read",
        "Read",
    ] {
        first.push(budget.acquire("session-a", tool).await.unwrap());
    }
    let second = admitted(Box::pin(budget.acquire("session-b", "Read")).as_mut());
    let mut waiter = Box::pin(budget.acquire("session-a", "Write"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().reads, 7);
    assert_eq!(budget.snapshot().active, 9);
    assert_eq!(budget.snapshot().queued, 1);

    // Another session keeps using spare capacity; one released slot admits the wait.
    drop(first.pop());
    let next = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().reads, 6);
    assert_eq!(budget.snapshot().active, 9);
    assert_eq!(budget.snapshot().queued, 0);
    drop((next, second, first));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn file_work_can_borrow_after_four_shells_without_skipping_write_exclusion() {
    let budget = ToolBudget::new();
    let mut shells = Vec::new();
    for _ in 0..4 {
        shells.push(admitted(
            Box::pin(budget.acquire("parent", "Bash")).as_mut(),
        ));
    }
    let read = admitted(Box::pin(budget.acquire("parent", "Read")).as_mut());
    let write = admitted(Box::pin(budget.acquire("parent", "Write")).as_mut());
    let mut edit = Box::pin(budget.acquire("parent", "Edit"));
    assert!(poll_once(edit.as_mut()).is_pending());
    drop(write);
    drop(admitted(edit.as_mut()));
    drop((read, shells));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn borrowed_file_slots_drain_for_a_session_waiting_on_interactive_work() {
    for tool in ["Bash", "plugin"] {
        let budget = ToolBudget::new();
        let mut held = Vec::new();
        for _ in 0..8 {
            held.push(admitted(Box::pin(budget.acquire("s", "Read")).as_mut()));
        }
        let mut interactive = Box::pin(budget.acquire("s", tool));
        let mut search = Box::pin(budget.acquire("s", "Grep"));
        assert!(poll_once(interactive.as_mut()).is_pending());
        assert!(poll_once(search.as_mut()).is_pending());
        drop(held.pop());
        assert!(poll_once(search.as_mut()).is_pending());
        let mut read = Box::pin(budget.acquire("s", "Read"));
        assert!(poll_once(read.as_mut()).is_pending());
        let other = admitted(Box::pin(budget.acquire("other", "Read")).as_mut());
        held.truncate(3);
        let interactive = admitted(interactive.as_mut());
        let next = admitted(search.as_mut());
        let later = admitted(read.as_mut());
        drop((held, interactive, next, later, other));
        assert_eq!(budget.snapshot().active, 0);
        assert_eq!(budget.snapshot().queued, 0);
    }
}

#[tokio::test]
async fn a_class_blocked_shell_does_not_prevent_borrowing_and_cancel_restores_it() {
    let budget = ToolBudget::new();
    let mut shells = Vec::new();
    for _ in 0..4 {
        shells.push(admitted(Box::pin(budget.acquire("other", "Bash")).as_mut()));
    }
    let mut held = Vec::new();
    for _ in 0..4 {
        held.push(admitted(Box::pin(budget.acquire("s", "Read")).as_mut()));
    }
    let mut shell = Box::pin(budget.acquire("s", "Bash"));
    assert!(poll_once(shell.as_mut()).is_pending());
    let read = admitted(Box::pin(budget.acquire("s", "Read")).as_mut());
    drop(shells.pop());
    let mut another = Box::pin(budget.acquire("s", "Write"));
    assert!(poll_once(another.as_mut()).is_pending());
    drop(shell);
    drop(admitted(another.as_mut()));
    drop((held, read, shells));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn an_under_share_reader_gets_the_next_contended_slot_before_a_borrower() {
    let budget = ToolBudget::new();
    let mut reads = Vec::new();
    for session in ["parent", "parent", "parent", "parent", "a", "b", "c", "d"] {
        reads.push(admitted(Box::pin(budget.acquire(session, "Read")).as_mut()));
    }
    let mut borrower = Box::pin(budget.acquire("parent", "Read"));
    let mut interactive = Box::pin(budget.acquire("interactive", "Read"));
    assert!(poll_once(borrower.as_mut()).is_pending());
    assert!(poll_once(interactive.as_mut()).is_pending());
    drop(reads.pop());
    let interactive = admitted(interactive.as_mut());
    assert!(poll_once(borrower.as_mut()).is_pending());
    drop(interactive);
    drop(admitted(borrower.as_mut()));
    drop(reads);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn serializes_mutations_within_a_session() {
    let budget = ToolBudget::new();
    let first = budget.acquire("session-a", "Edit").await.unwrap();
    let mut waiter = Box::pin(budget.acquire("session-a", "Write"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().mutations, 1);

    drop(first);
    drop(admitted(waiter.as_mut()));
    assert_eq!(budget.snapshot().mutations, 0);
}

#[tokio::test]
async fn shell_backlog_does_not_reserve_global_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("running-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut waiting = Vec::new();
    for _ in 0..12 {
        let mut request = Box::pin(budget.acquire("shell-backlog", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    let snapshot = budget.snapshot();
    assert_eq!(snapshot.active, 4);
    assert_eq!(snapshot.shell, 4);
    assert_eq!(snapshot.queued, 12);

    let read = admitted(Box::pin(budget.acquire("interactive", "Read")).as_mut());
    let write = admitted(Box::pin(budget.acquire("interactive", "Write")).as_mut());
    assert_eq!(budget.snapshot().active, 6);
    assert_eq!(budget.snapshot().queued, 12);
    drop((read, write, waiting, running));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn session_backlog_does_not_reserve_read_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    // The backlog must be session-blocked, not blocked by the read class cap.
    for tool in [
        "Read",
        "Glob",
        "custom_tool",
        "Bash",
        "Read",
        "Read",
        "Read",
        "Read",
    ] {
        running.push(budget.acquire("busy", tool).await.unwrap());
    }
    let mut waiting = Vec::new();
    for _ in 0..4 {
        let mut request = Box::pin(budget.acquire("busy", "Read"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    assert_eq!(budget.snapshot().reads, 6);
    assert_eq!(budget.snapshot().active, 8);
    assert_eq!(budget.snapshot().queued, 4);
    let read = admitted(Box::pin(budget.acquire("other", "Read")).as_mut());
    assert_eq!(budget.snapshot().reads, 7);
    assert_eq!(budget.snapshot().active, 9);
    assert_eq!(budget.snapshot().queued, 4);
    drop((read, waiting, running));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn caps_global_read_concurrency_and_queues_additional_reads() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..MAX_IN_FLIGHT_READS {
        running.push(
            budget
                .acquire(&format!("reader-{index}"), "Read")
                .await
                .unwrap(),
        );
    }

    let mut waiter = Box::pin(budget.acquire("reader-overflow", "Read"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().reads, MAX_IN_FLIGHT_READS);
    assert_eq!(budget.snapshot().queued, 1);

    drop(running);
    drop(admitted(waiter.as_mut()));
    assert_eq!(budget.snapshot().reads, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn class_backlog_does_not_reserve_session_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("shell-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut waiting = Vec::new();
    for _ in 0..4 {
        let mut request = Box::pin(budget.acquire("busy", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    let read = admitted(Box::pin(budget.acquire("busy", "Read")).as_mut());
    assert_eq!(budget.snapshot().active, 5);
    assert_eq!(budget.snapshot().queued, 4);
    drop((read, waiting, running));
}

#[tokio::test]
async fn cancelling_waiter_removes_queue_entry_and_releases_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("shell-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut waiter = Box::pin(budget.acquire("cancelled", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().queued, 1);
    drop(waiter);
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().active, 4);
    drop(running);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn cancelling_notified_waiter_returns_reserved_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("shell-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut waiter = Box::pin(budget.acquire("cancelled", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    drop(running);
    // Cancellation must also work after a release has notified the waiter,
    // before the executor polls it to return the admitted permit.
    drop(waiter);
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().shell, 0);

    let mut recovered = Vec::new();
    for index in 0..4 {
        recovered.push(admitted(
            Box::pin(budget.acquire(&format!("recovered-{index}"), "Bash")).as_mut(),
        ));
    }
    assert_eq!(budget.snapshot().active, 4);
}

#[tokio::test]
async fn global_capacity_is_released_without_reserving_waiting_class() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for (session, tool, count) in [
        ("reads", "Read", 4),
        ("shells", "Bash", 4),
        ("plugins", "custom_tool", 4),
    ] {
        for _ in 0..count {
            running.push(budget.acquire(session, tool).await.unwrap());
        }
    }
    assert_eq!(budget.snapshot().active, 12);
    let global_capacity = GlobalCapacityFixture::fill(&budget);
    assert_eq!(budget.snapshot().active, 16);
    let mut waiter = Box::pin(budget.acquire("mutator", "Write"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().active, 16);
    assert_eq!(budget.snapshot().mutations, 0);
    assert_eq!(budget.snapshot().queued, 1);
    drop(running.pop());
    let admitted = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().active, 16);
    assert_eq!(budget.snapshot().mutations, 1);
    assert_eq!(budget.snapshot().queued, 0);
    drop((admitted, running));
    drop(global_capacity);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn all_tool_classes_enforce_shared_alias_limits() {
    for (tool, alias, limit) in [
        ("Read", "Grep", MAX_IN_FLIGHT_READS),
        ("Glob", "Grep", super::MAX_IN_FLIGHT_SEARCHES),
        ("Write", "Edit", MAX_IN_FLIGHT_MUTATIONS),
        ("Bash", "Bash", 4),
        ("plugin_first", "plugin_second", 4),
    ] {
        let budget = ToolBudget::new();
        let mut running = Vec::new();
        for index in 0..limit {
            running.push(
                budget
                    .acquire(&format!("session-{index}"), tool)
                    .await
                    .unwrap(),
            );
        }
        let mut waiter = Box::pin(budget.acquire("waiting", alias));
        assert!(poll_once(waiter.as_mut()).is_pending());
        assert_eq!(budget.snapshot().active, limit);
        assert_eq!(budget.snapshot().queued, 1);
        drop(running.pop());
        let next = admitted(waiter.as_mut());
        assert_eq!(budget.snapshot().active, limit);
        assert_eq!(budget.snapshot().queued, 0);
        drop((next, running));
    }
}

#[tokio::test]
async fn session_capacity_applies_across_classes() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for _ in 0..4 {
        running.push(budget.acquire("busy", "Read").await.unwrap());
    }
    let mut waiter = Box::pin(budget.acquire("busy", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().shell, 0);
    let other = admitted(Box::pin(budget.acquire("other", "Bash")).as_mut());
    drop(running.pop());
    let next = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().active, 5);
    drop((next, other, running));
}

#[tokio::test]
async fn mutation_backlog_does_not_reserve_other_sessions_mutation_capacity() {
    let budget = ToolBudget::new();
    let first = budget.acquire("busy", "Write").await.unwrap();
    let mut waiter = Box::pin(budget.acquire("busy", "Edit"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    let other = admitted(Box::pin(budget.acquire("other", "Write")).as_mut());
    assert_eq!(budget.snapshot().mutations, 2);
    drop(first);
    let next = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().mutations, 2);
    drop((next, other));
}

#[tokio::test]
async fn search_backlog_preserves_waiting_room_for_contended_reads_and_writes() {
    use crate::file_resources::FileResources;

    let budget = ToolBudget::new();
    let file = |tool, write| {
        Box::pin(budget.acquire_files("s", tool, false, FileResources::fence(write), None))
    };
    let held = admitted(file("Write", true).as_mut());
    let mut searches = Vec::new();
    for tool in ["Glob", "Grep"].into_iter().cycle().take(48) {
        let mut search = file(tool, false);
        assert!(poll_once(search.as_mut()).is_pending());
        searches.push(search);
    }
    assert!(matches!(
        poll_once(file("Grep", false).as_mut()),
        Poll::Ready(Err(AdmissionError::QueueFull { .. }))
    ));
    drop(searches.pop());
    let mut replacement = file("Glob", false);
    assert!(poll_once(replacement.as_mut()).is_pending());
    let mut read = file("Read", false);
    let mut write = file("Write", true);
    assert!(poll_once(read.as_mut()).is_pending());
    assert!(poll_once(write.as_mut()).is_pending());
    assert_eq!(budget.snapshot().queued, 50);
    drop((searches, replacement, held));
    let read = admitted(read.as_mut());
    assert!(poll_once(write.as_mut()).is_pending());
    drop(read);
    drop(admitted(write.as_mut()));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn bounded_queue_rejects_overflow_and_recovers_after_cancellation() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("running-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut waiting = Vec::new();
    for _ in 0..MAX_QUEUED_TOOLS {
        let mut request = Box::pin(budget.acquire("waiting", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    let mut overflow = Box::pin(budget.acquire("overflow", "Bash"));
    match poll_once(overflow.as_mut()) {
        Poll::Ready(Err(error @ AdmissionError::QueueFull { queue_depth })) => {
            assert_eq!(queue_depth, MAX_QUEUED_TOOLS + 1);
            assert_eq!(error.code(), "HOST_OVERLOADED");
        }
        _ => panic!("queue overflow must reject admission immediately"),
    }
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    drop(waiting.pop());
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS - 1);
    let mut replacement = Box::pin(budget.acquire("replacement", "Bash"));
    assert!(poll_once(replacement.as_mut()).is_pending());
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    drop((replacement, waiting, running));
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn older_eligible_waiter_is_admitted_before_new_requests() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("running-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut older = Box::pin(budget.acquire("older", "Bash"));
    assert!(poll_once(older.as_mut()).is_pending());
    drop(running.pop());
    let mut newer = Box::pin(budget.acquire("newer", "Bash"));
    assert!(poll_once(newer.as_mut()).is_pending());
    let old_permit = admitted(older.as_mut());
    assert_eq!(budget.snapshot().queued, 1);
    drop(old_permit);
    let new_permit = admitted(newer.as_mut());
    assert_eq!(budget.snapshot().queued, 0);
    drop((new_permit, running));
}

#[tokio::test]
async fn timeout_removes_only_its_queue_entry_and_preserves_running_capacity() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for index in 0..4 {
        running.push(
            budget
                .acquire(&format!("running-{index}"), "Bash")
                .await
                .unwrap(),
        );
    }
    let mut older = Box::pin(budget.acquire("older", "Bash"));
    assert!(poll_once(older.as_mut()).is_pending());
    let result = budget
        .acquire_with_timeout("timed-out", "Bash", false, Duration::ZERO)
        .await;
    match result {
        Err(error @ AdmissionError::QueueWaitTimeout) => {
            assert_eq!(error.code(), "HOST_OVERLOADED");
        }
        _ => panic!("exhausted capacity must time out without admission"),
    }
    assert_eq!(budget.snapshot().queued, 1);
    assert_eq!(budget.snapshot().active, 4);
    assert_eq!(budget.snapshot().shell, 4);
    drop(running.pop());
    let permit = admitted(older.as_mut());
    assert_eq!(budget.snapshot().queued, 0);
    drop((permit, running));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn dispatch_skips_a_blocked_class_for_the_oldest_runnable_request() {
    let budget = ToolBudget::new();
    let mut running = Vec::new();
    for (session, tool) in [
        ("reads", "Read"),
        ("shells", "Bash"),
        ("plugins", "plugin_tool"),
    ] {
        for _ in 0..4 {
            running.push(budget.acquire(session, tool).await.unwrap());
        }
    }
    assert_eq!(budget.snapshot().active, 12);
    let global_capacity = GlobalCapacityFixture::fill(&budget);
    let mut shell = Box::pin(budget.acquire("queued-shell", "Bash"));
    let mut write = Box::pin(budget.acquire("queued-write", "Write"));
    assert!(poll_once(shell.as_mut()).is_pending());
    assert!(poll_once(write.as_mut()).is_pending());
    assert_eq!(budget.snapshot().active, 16);
    assert_eq!(budget.snapshot().queued, 2);
    drop(running.pop());
    let write_permit = admitted(write.as_mut());
    assert!(poll_once(shell.as_mut()).is_pending());
    assert_eq!(budget.snapshot().active, 16);
    assert_eq!(budget.snapshot().queued, 1);
    assert_eq!(budget.snapshot().mutations, 1);
    // Release a shell, rather than another plugin, to unblock the older call.
    drop(running.remove(4));
    let shell_permit = admitted(shell.as_mut());
    assert_eq!(budget.snapshot().active, 16);
    assert_eq!(budget.snapshot().queued, 0);
    drop((write_permit, shell_permit, running));
    drop(global_capacity);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn session_exclusive_waits_for_in_flight_tools_and_holds_new_ones() {
    let budget = ToolBudget::new();
    let bash = budget.acquire("session-a", "Bash").await.unwrap();
    let other = budget.acquire("session-b", "Write").await.unwrap();

    let mut exclusive =
        Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(exclusive.as_mut()).is_pending());
    drop(bash);
    let held = match poll_once(exclusive.as_mut()) {
        Poll::Ready(Some(permit)) => permit,
        _ => panic!("the session became quiet, so the permit must be granted"),
    };

    // The held session's new tools queue; other sessions are unaffected.
    let mut queued = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(queued.as_mut()).is_pending());
    drop(budget.acquire("session-b", "Read").await.unwrap());
    drop(held);
    drop(admitted(queued.as_mut()));
    drop(other);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn session_exclusive_gives_up_while_a_long_tool_runs() {
    let budget = ToolBudget::new();
    let _long = budget.acquire("session-a", "Bash").await.unwrap();
    assert!(budget
        .acquire_session_exclusive("session-a", Duration::from_millis(20))
        .await
        .is_none());
    // Giving up holds nothing: the session still admits tools.
    drop(budget.acquire("session-a", "Read").await.unwrap());
}

#[tokio::test]
async fn a_session_hold_spares_calls_in_a_subagents_own_worktree() {
    let budget = ToolBudget::new();
    // A subagent tool already running in its own worktree does not delay it.
    let delegate = budget
        .acquire_in_own_worktree("session-a", "Bash")
        .await
        .unwrap();
    let held = budget
        .acquire_session_exclusive("session-a", Duration::from_millis(20))
        .await
        .expect("own-worktree calls do not keep the session busy");
    drop(
        budget
            .acquire_in_own_worktree("session-a", "Write")
            .await
            .unwrap(),
    );
    let mut parent = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(parent.as_mut()).is_pending());
    drop(held);
    drop(admitted(parent.as_mut()));
    drop(delegate);
}

#[tokio::test]
async fn new_session_calls_wait_while_a_hold_is_pending() {
    let budget = ToolBudget::new();
    let running = budget.acquire("session-a", "Bash").await.unwrap();
    let mut hold = Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(hold.as_mut()).is_pending());
    // Steady traffic cannot keep the session from going quiet.
    let mut late = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(late.as_mut()).is_pending());
    drop(running);
    let held = match poll_once(hold.as_mut()) {
        Poll::Ready(Some(permit)) => permit,
        _ => panic!("the hold must be granted once the session is quiet"),
    };
    assert!(poll_once(late.as_mut()).is_pending());
    drop(held);
    drop(admitted(late.as_mut()));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn an_abandoned_hold_releases_waiting_calls() {
    let budget = ToolBudget::new();
    let running = budget.acquire("session-a", "Bash").await.unwrap();
    let mut hold = Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(hold.as_mut()).is_pending());
    let mut late = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(late.as_mut()).is_pending());
    drop(hold);
    drop(admitted(late.as_mut()));
    drop(running);
}
