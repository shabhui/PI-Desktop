use super::*;
use std::time::Duration;

async fn setup() -> (tempfile::TempDir, Arc<Mutex<AppState>>, String) {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("read.txt"), "content").unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(
        &app.db,
        None,
        Some("agent".into()),
        None,
        None,
        Some(project.to_string_lossy().into_owned()),
    )
    .unwrap();
    sessions::configure_session_with_thinking(
        &app.db,
        &session.id,
        "agent",
        None,
        None,
        None,
        Some("auto"),
    )
    .unwrap();
    (dir, Arc::new(Mutex::new(app)), session.id)
}

fn request(id: &str, method: &str, params: Value) -> JsonRpcRequest {
    // The same decoded envelope that serve hands to the production dispatcher.
    serde_json::from_value(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
        .unwrap()
}

async fn reply(rx: &mut mpsc::UnboundedReceiver<String>, id: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            if response["id"] == id {
                return response;
            }
            assert!(
                response.get("id").is_none(),
                "unexpected response: {response}"
            );
        }
    })
    .await
    .expect("ingress reply must remain reachable")
}

#[tokio::test]
async fn ten_producers_can_queue_sixty_reads_and_reach_abort_and_batch_cleanup() {
    let (_dir, state, session) = setup().await;
    let budget = state.lock().await.tool_budget.clone();
    // Hold the session's read capacity so the admission queue stays stationary.
    let mut running = Vec::new();
    for _ in 0..crate::tool_budget::MAX_IN_FLIGHT_READS {
        running.push(budget.acquire(&session, "Read").await.unwrap());
    }
    let ingress = Ingress::new();
    let mut tasks = tokio::task::JoinSet::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    ingress.dispatch(
        request(
            "register",
            "tools.fileBatchRegister",
            json!({
                "sessionId":session,"batchId":"cleanup","ordinal":0,
                "toolCallId":"unused","toolName":"Read","args":{"path":"read.txt"}
            }),
        ),
        state.clone(),
        tx.clone(),
        &mut tasks,
    );
    let ticket = reply(&mut rx, "register").await["result"]["ticket"].clone();
    assert!(ticket.is_string());
    let (input, mut inputs) = mpsc::channel(60);
    let barrier = Arc::new(tokio::sync::Barrier::new(10));
    let mut producers = tokio::task::JoinSet::new();
    for producer in 0..10 {
        let (input, barrier, session) = (input.clone(), barrier.clone(), session.clone());
        producers.spawn(async move {
            barrier.wait().await;
            for call in 0..6 {
                let id = format!("read-{producer}-{call}");
                input
                    .send(request(
                        &id,
                        "tools.execute",
                        json!({
                            "sessionId":session,"mode":"agent","toolCallId":id,
                            "toolName":"Read","args":{"path":"read.txt"}
                        }),
                    ))
                    .await
                    .unwrap();
            }
        });
    }
    drop(input);
    while let Some(req) = inputs.recv().await {
        ingress.dispatch(req, state.clone(), tx.clone(), &mut tasks);
    }
    while let Some(result) = producers.join_next().await {
        result.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(message) = rx.try_recv() {
                let response: Value = serde_json::from_str(&message).unwrap();
                assert!(
                    response.get("id").is_none(),
                    "read rejected before tool queue filled: {response}"
                );
            }
            if budget.snapshot().queued == 60 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("all sixty ingress requests must enter the tool queue");
    assert_eq!(
        budget.snapshot().active,
        crate::tool_budget::MAX_IN_FLIGHT_READS
    );
    assert_eq!(
        budget.snapshot().reads,
        crate::tool_budget::MAX_IN_FLIGHT_READS
    );
    for (id, method, params) in [
        (
            "abandon",
            "tools.fileBatchAbandon",
            json!({"sessionId":session,"ticket":ticket}),
        ),
        (
            "close",
            "tools.fileBatchClose",
            json!({"sessionId":session,"batchId":"cleanup"}),
        ),
    ] {
        ingress.dispatch(
            request(id, method, params),
            state.clone(),
            tx.clone(),
            &mut tasks,
        );
        assert_eq!(reply(&mut rx, id).await["result"]["ok"], true);
    }
    // Abort each queued call through the real ingress, not handle_request.
    for producer in 0..10 {
        for call in 0..6 {
            let id = format!("read-{producer}-{call}");
            ingress.dispatch(
                request(
                    "abort",
                    "tools.abort",
                    json!({
                        "sessionId":session,"toolCallId":id,"toolName":"Read"
                    }),
                ),
                state.clone(),
                tx.clone(),
                &mut tasks,
            );
            let mut got_abort = false;
            let mut got_read = false;
            tokio::time::timeout(Duration::from_secs(5), async {
                while !got_abort || !got_read {
                    let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
                    if response["id"] == "abort" {
                        assert_eq!(response["result"]["found"], true);
                        got_abort = true;
                    } else if response["id"] == id {
                        assert_eq!(response["result"]["errorCode"], "TOOL_ABORTED");
                        got_read = true;
                    } else {
                        assert!(response.get("id").is_none(), "{response}");
                    }
                }
            })
            .await
            .unwrap();
        }
    }
    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
    assert_eq!(budget.snapshot().queued, 0);
    assert!(state.lock().await.active_tool_cancellations.is_empty());
    drop(running);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn saturated_tool_ingress_cannot_reject_abort_or_batch_cleanup() {
    let (_dir, state, session) = setup().await;
    let ingress = Ingress::new();
    let mut tasks = tokio::task::JoinSet::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    // Hold AppState so every admitted task retains its ingress slot.
    let held = state.lock().await;
    for index in 0..80 {
        ingress.dispatch(
            request(&format!("held-{index}"), "tools.execute", json!({})),
            state.clone(),
            tx.clone(),
            &mut tasks,
        );
    }
    ingress.dispatch(
        request(
            "cancel",
            "tools.abort",
            json!({
                "sessionId":session,"toolCallId":"not-started","toolName":"Read"
            }),
        ),
        state.clone(),
        tx.clone(),
        &mut tasks,
    );
    drop(held);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            if response["id"] == "cancel" {
                assert_eq!(response["result"]["aborted"], true, "{response}");
                break;
            }
        }
    })
    .await
    .unwrap();
    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
}

#[tokio::test]
async fn dropping_execute_cleans_cancellation_registration_while_state_is_busy() {
    let (_dir, state, session) = setup().await;
    let budget = state.lock().await.tool_budget.clone();
    let mut running = Vec::new();
    for _ in 0..crate::tool_budget::MAX_IN_FLIGHT_READS {
        running.push(budget.acquire(&session, "Read").await.unwrap());
    }
    let mut call = Box::pin(handle_request(
        state.clone(),
        "tools.execute",
        json!({
            "sessionId":session,"mode":"agent","toolCallId":"dropped",
            "toolName":"Read","args":{"path":"read.txt"}
        }),
        mpsc::unbounded_channel().0,
    ));
    tokio::time::timeout(
        Duration::from_secs(5),
        std::future::poll_fn(|cx| {
            use std::future::Future;
            assert!(call.as_mut().poll(cx).is_pending());
            if budget.snapshot().queued == 1 {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        }),
    )
    .await
    .unwrap();
    let held = state.lock().await;
    assert_eq!(held.active_tool_cancellations.len(), 1);
    drop(call);
    assert_eq!(budget.snapshot().queued, 0);
    drop(held);
    // Cleanup may have to acquire AppState after the caller's future is gone.
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if state.lock().await.active_tool_cancellations.is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("dropped execute leaked its cancellation registration");
    drop(running);
}

#[tokio::test]
async fn sixty_four_batch_registrations_queue_without_ingress_overload() {
    let (_dir, state, session) = setup().await;
    let ingress = Ingress::new();
    let mut tasks = tokio::task::JoinSet::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let held = state.lock().await;

    for index in 0..64 {
        let id = format!("register-{index}");
        ingress.dispatch(
            request(
                &id,
                "tools.fileBatchRegister",
                json!({
                    "sessionId":session,
                    "batchId":format!("batch-{index}"),
                    "ordinal":0,
                    "toolCallId":id,
                    "toolName":"Read",
                    "args":{"path":"read.txt"}
                }),
            ),
            state.clone(),
            tx.clone(),
            &mut tasks,
        );
    }

    assert!(
        rx.try_recv().is_err(),
        "64 parallel batch registrations must wait in bounded ingress, not be rejected"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        while ingress.file_batches_active.available_permits() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("32 active batch handlers must be waiting on state");
    assert_eq!(ingress.file_batches.available_permits(), 0);
    assert_eq!(
        ingress.ordinary.available_permits(),
        MAX_ORDINARY_TOTAL_REQUESTS
    );
    assert_eq!(
        ingress.ordinary_active.available_permits(),
        MAX_ORDINARY_REQUESTS
    );
    assert_eq!(ingress.control.available_permits(), MAX_CONTROL_REQUESTS);
    drop(held);

    tokio::time::timeout(Duration::from_secs(5), async {
        let mut replies = 0;
        while replies < 64 {
            let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            if response.get("id").is_none() {
                continue;
            }
            let id = response["id"].as_str().unwrap();
            assert!(
                id.starts_with("register-"),
                "unexpected response: {response}"
            );
            assert!(
                response.get("error").is_none(),
                "registration failed: {response}"
            );
            assert!(
                response["result"]["ticket"].is_string(),
                "missing ticket: {response}"
            );
            replies += 1;
        }
    })
    .await
    .expect("all 64 registrations should drain from the bounded queue");

    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
}

#[tokio::test]
async fn each_ingress_domain_is_bounded_and_recovers_after_task_drop() {
    let (_dir, state, _) = setup().await;
    let ingress = Ingress::new();
    for (method, capacity) in [
        ("tools.execute", 80),
        ("tools.fileBatchRegister", MAX_FILE_BATCH_TOTAL_REQUESTS),
        ("tools.abort", 8),
        ("permissions.resolve", 8),
    ] {
        let held = state.lock().await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut tasks = tokio::task::JoinSet::new();
        for i in 0..capacity {
            ingress.dispatch(
                request(&i.to_string(), method, json!({})),
                state.clone(),
                tx.clone(),
                &mut tasks,
            );
        }
        assert!(rx.try_recv().is_err());
        ingress.dispatch(
            request("overflow", method, json!({})),
            state.clone(),
            tx,
            &mut tasks,
        );
        let response = reply(&mut rx, "overflow").await;
        assert_eq!(response["error"]["data"]["errorCode"], "HOST_OVERLOADED");
        tasks.abort_all();
        drop(held);
        while tasks.join_next().await.is_some() {}
        assert_eq!(ingress.slots(method).available_permits(), capacity);
        assert_eq!(
            ingress.ordinary_active.available_permits(),
            MAX_ORDINARY_REQUESTS
        );
        assert_eq!(
            ingress.file_batches_active.available_permits(),
            MAX_FILE_BATCH_REQUESTS
        );
    }
}

#[tokio::test]
async fn tool_queue_overflow_is_still_bounded_at_sixty_four_after_ingress_admission() {
    let (_dir, state, session) = setup().await;
    let budget = state.lock().await.tool_budget.clone();
    let mut running = Vec::new();
    for _ in 0..crate::tool_budget::MAX_IN_FLIGHT_READS {
        running.push(budget.acquire(&session, "Read").await.unwrap());
    }
    let ingress = Ingress::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..65 {
        let id = format!("queued-{index}");
        ingress.dispatch(
            request(
                &id,
                "tools.execute",
                json!({
                    "sessionId":session,"mode":"agent","toolCallId":id,
                    "toolName":"Read","args":{"path":"read.txt"}
                }),
            ),
            state.clone(),
            tx.clone(),
            &mut tasks,
        );
    }
    let response = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            if response.get("id").is_some() {
                break response;
            }
        }
    })
    .await
    .unwrap();
    assert!(
        response.get("error").is_none(),
        "ingress rejected instead of ToolBudget: {response}"
    );
    assert_eq!(response["result"]["errorCode"], "HOST_OVERLOADED");
    assert_eq!(budget.snapshot().queued, 64);
    assert_eq!(
        budget.snapshot().reads,
        crate::tool_budget::MAX_IN_FLIGHT_READS
    );
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
    assert_eq!(budget.snapshot().queued, 0);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if state.lock().await.active_tool_cancellations.is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    drop(running);
}
#[tokio::test]
async fn batch_metadata_saturation_does_not_reject_ordinary_health() {
    let (_dir, state, session) = setup().await;
    let ingress = Ingress::new();
    let mut tasks = tokio::task::JoinSet::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let held = state.lock().await;

    for index in 0..64 {
        let id = format!("register-{index}");
        ingress.dispatch(
            request(
                &id,
                "tools.fileBatchRegister",
                json!({
                    "sessionId":session,
                    "batchId":format!("batch-{index}"),
                    "ordinal":0,
                    "toolCallId":id,
                    "toolName":"Read",
                    "args":{"path":"read.txt"}
                }),
            ),
            state.clone(),
            tx.clone(),
            &mut tasks,
        );
    }

    ingress.dispatch(
        request("health", "app.health", json!({})),
        state.clone(),
        tx.clone(),
        &mut tasks,
    );
    assert!(
        rx.try_recv().is_err(),
        "batch metadata must not immediately reject ordinary health while waiting on Host state"
    );
    drop(held);

    tokio::time::timeout(Duration::from_secs(10), async {
        let mut replies = 0;
        while replies < 65 {
            let response: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
            if response.get("id").is_none() {
                continue;
            }
            assert!(
                response.get("error").is_none(),
                "request failed: {response}"
            );
            replies += 1;
        }
    })
    .await
    .expect("ordinary health and all 64 batch registrations must drain");

    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
}
