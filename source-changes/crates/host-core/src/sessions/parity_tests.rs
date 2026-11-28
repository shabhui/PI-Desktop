use super::*;

fn message(id: &str, role: &str, content: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": role, "content": content,
        "createdAt": "2025-05-01T00:00:01Z"
    }))
    .unwrap()
}

fn task_snapshots() -> (UiMessage, UiMessage) {
    let mut running = message("task-call", "tool", "delegation started");
    running.tool_name = Some("Task".into());
    running.tool_call_id = Some("task-call".into());
    running.tool_status = Some("success".into());
    running.tool_args = Some(json!({"agent": "explorer", "task": "inspect"}));
    running.tool_result = Some(json!({
        "content": [{"type": "text", "text": "Delegation delegate-1 started"}],
        "details": {"delegationId": "delegate-1", "status": "running"}
    }));
    running.tool_completed_at = Some("2025-05-01T00:00:02Z".into());
    running.tool_duration_ms = Some(1_000);
    running.parent_tool_call_id = Some("parent-call".into());
    running.nested_parent_tool_call_id = Some("nested-call".into());
    running.agent_name = Some("explorer".into());
    running.output_truncated = Some(true);
    running.response_model_id = Some("retained-model".into());
    let mut settled = running.clone();
    settled.content = "Delegation delegate-1: completed.".into();
    settled.tool_result = Some(json!({
        "content": [{"type": "text", "text": "Delegation delegate-1: completed."}],
        "details": {"delegationId": "delegate-1", "status": "completed", "report": "Found the requested result."}
    }));
    settled.tool_completed_at = Some("2025-05-01T00:00:04Z".into());
    settled.tool_duration_ms = Some(3_000);
    (running, settled)
}

#[test]
fn append_message_refreshes_settled_tool_snapshot_without_changing_metadata() {
    let temporary = tempfile::tempdir().unwrap();
    let db = Database::open(&temporary.path().join("test.sqlite")).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let (running, settled) = task_snapshots();
    append_message(&db, &session.id, &running, None).unwrap();
    assert!(
        append_message_with_receipt(&db, &session.id, &settled, None)
            .unwrap()
            .is_none()
    );
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.summary.message_count, 1);
    assert_eq!(detail.messages.len(), 1);
    let actual = &detail.messages[0];
    assert_eq!(actual.tool_result, settled.tool_result);
    assert_eq!(actual.content, "Delegation delegate-1: completed.");
    // .24 updates only the result and display text, not the original call timing.
    assert_eq!(actual.tool_duration_ms, Some(1_000));
    assert_eq!(actual.tool_completed_at, running.tool_completed_at);
    assert_eq!(actual.created_at, running.created_at);
    assert_eq!(actual.output_truncated, Some(true));
    assert_eq!(actual.response_model_id.as_deref(), Some("retained-model"));
    assert_eq!(actual.parent_tool_call_id, running.parent_tool_call_id);
    assert_eq!(
        actual.nested_parent_tool_call_id,
        running.nested_parent_tool_call_id
    );
    assert_eq!(actual.agent_name, running.agent_name);
    append_message(&db, &session.id, &running, None).unwrap();
    assert_eq!(
        get_session(&db, &session.id).unwrap().unwrap().messages[0].tool_result,
        settled.tool_result
    );
}

#[test]
fn append_message_refreshes_task_after_duplicate_physical_line() {
    let temporary = tempfile::tempdir().unwrap();
    let db = Database::open(&temporary.path().join("test.sqlite")).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let root = message("root", "user", "first");
    append_message(&db, &session.id, &root, None).unwrap();
    let (duplicate, _) = ui_to_record(&root);
    transcripts::append_message(db.data_dir(), &session.id, &session.created_at, &duplicate)
        .unwrap();
    let (running, settled) = task_snapshots();
    append_message(&db, &session.id, &running, None).unwrap();
    append_message(&db, &session.id, &message("tail", "user", "last"), None).unwrap();
    assert_eq!(session_layout(&db, &session.id).unwrap().message_count(), 4);
    append_message(&db, &session.id, &settled, None).unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.summary.message_count, 3);
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["root", "task-call", "tail"]
    );
    assert_eq!(detail.messages[1].tool_result, settled.tool_result);
    assert_eq!(session_layout(&db, &session.id).unwrap().message_count(), 4);
}

#[test]
fn append_message_ignores_nonmatching_task_settlement_snapshots() {
    let (running, settled) = task_snapshots();
    let base = serde_json::to_value(&settled).unwrap();
    for (field, value) in [
        ("toolCallId", json!("other-call")),
        ("toolCallId", Value::Null),
        ("toolCallId", json!("")),
        ("toolArgs", json!({"agent": "wrong", "task": "inspect"})),
        ("toolArgs", Value::Null),
        ("createdAt", json!("2025-05-01T00:00:09Z")),
        ("parentToolCallId", json!("other-parent")),
        ("nestedParentToolCallId", json!("other-nested-parent")),
        ("agentName", json!("other-agent")),
        ("outputTruncated", json!(false)),
        ("responseModelId", json!("other-model")),
        ("isError", json!(true)),
        ("toolName", json!("Write")),
        (
            "toolResult",
            json!({"details": {"delegationId": "other-delegation", "status": "completed"}}),
        ),
        (
            "toolResult",
            json!({"details": {"delegationId": "delegate-1", "status": "unknown"}}),
        ),
        (
            "toolResult",
            json!({"details": {"delegationId": "delegate-1", "status": "running"}}),
        ),
    ] {
        // Both native and namespaced duplicate branches must apply the same guards.
        for namespaced in [false, true] {
            let temporary = tempfile::tempdir().unwrap();
            let db = Database::open(&temporary.path().join("test.sqlite")).unwrap();
            if namespaced {
                let first = create_session(&db, None, None, None, None, None).unwrap();
                append_message(&db, &first.id, &running, None).unwrap();
            }
            let session = create_session(&db, None, None, None, None, None).unwrap();
            append_message(&db, &session.id, &running, None).unwrap();
            let mut invalid = base.clone();
            invalid[field] = value.clone();
            append_message(
                &db,
                &session.id,
                &serde_json::from_value(invalid).unwrap(),
                None,
            )
            .unwrap();
            let detail = get_session(&db, &session.id).unwrap().unwrap();
            assert_eq!(detail.summary.message_count, 1);
            assert_eq!(
                detail.messages[0].tool_result, running.tool_result,
                "field {field}, namespaced={namespaced}"
            );
            assert_eq!(detail.messages[0].tool_args, running.tool_args);
            assert_eq!(detail.messages[0].created_at, running.created_at);
        }
    }
}

#[test]
fn terminal_task_statuses_survive_reopen_and_never_reopen() {
    for status in [
        "completed",
        "failed",
        "aborted",
        "timed_out",
        "stopped",
        "interrupted",
    ] {
        for namespaced in [false, true] {
            let temporary = tempfile::tempdir().unwrap();
            let path = temporary.path().join("test.sqlite");
            let db = Database::open(&path).unwrap();
            let (running, mut settled) = task_snapshots();
            if namespaced {
                let first = create_session(&db, None, None, None, None, None).unwrap();
                append_message(&db, &first.id, &running, None).unwrap();
            }
            let session = create_session(&db, None, None, None, None, None).unwrap();
            append_message(&db, &session.id, &running, None).unwrap();
            settled.tool_result.as_mut().unwrap()["details"]["status"] = json!(status);
            append_message(&db, &session.id, &settled, None).unwrap();
            drop(db);
            let db = Database::open(&path).unwrap();
            let mut later_terminal = settled.clone();
            later_terminal.tool_result.as_mut().unwrap()["details"]["report"] =
                json!("wrong late result");
            append_message(&db, &session.id, &later_terminal, None).unwrap();
            append_message(&db, &session.id, &running, None).unwrap();
            let detail = get_session(&db, &session.id).unwrap().unwrap();
            assert_eq!(detail.messages.len(), 1);
            assert_eq!(
                detail.messages[0].tool_result, settled.tool_result,
                "{status}, namespaced={namespaced}"
            );
            assert_eq!(
                detail.messages[0].tool_call_id.as_deref(),
                Some("task-call")
            );
            assert_eq!(
                detail.messages[0].id,
                if namespaced {
                    format!("{}:task-call", session.id)
                } else {
                    "task-call".into()
                }
            );
        }
    }
}
