use super::*;

fn finish(st: &AppState, run: &Value) {
    handle(
        st,
        "scheduled.finishRun",
        json!({"runId": run["runId"].as_str().unwrap(), "status": "completed"}),
    )
    .unwrap();
}

#[tokio::test]
async fn target_session_persists_routes_without_creating_extra_session_and_stays_in_sidebar() {
    let dir = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let workspace = st.workspace.set(project.path()).path;

    let user_session = sessions::create_session(
        &st.db,
        Some("Working chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(workspace.clone()),
    )
    .unwrap();

    let created = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Hourly check",
            "prompt": "Check status",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": workspace,
            "sessionMode": "reuse",
            "targetSessionId": user_session.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let task_id = created["id"].as_str().unwrap();
    assert_eq!(created["targetSessionId"], json!(user_session.id));

    let listed = handle(&st, "scheduled.list", json!({})).unwrap();
    let found = listed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(task_id))
        .unwrap();
    assert_eq!(found["targetSessionId"], json!(user_session.id));

    let before_count = sessions::list_sessions(&st.db).unwrap().len();
    let run1 = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(run1["sessionId"], json!(user_session.id));
    assert_eq!(
        sessions::list_sessions(&st.db).unwrap().len(),
        before_count,
        "targeting an existing session must not create a spare scheduler session"
    );
    finish(&st, &run1);

    let run2 = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(run2["sessionId"], json!(user_session.id));
    finish(&st, &run2);

    // Targeted user session remains visible in sidebar and search (not hidden as scheduled_run).
    let summary = sessions::list_sessions(&st.db)
        .unwrap()
        .into_iter()
        .find(|s| s.id == user_session.id)
        .unwrap();
    assert!(
        !summary.scheduled_run,
        "a targeted existing user session must stay visible in the sidebar"
    );
    let search = crate::session_search::search(&st.db, "Working chat", 0, 20).unwrap();
    let hit = search
        .hits
        .iter()
        .find(|h| h.session.id == user_session.id)
        .expect("search finds targeted user session");
    assert!(!hit.session.scheduled_run);

    // Run history still links to the targeted session.
    let runs = scheduled::list_runs(&st.db, Some(task_id), 10).unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(
        runs[0].session_id.as_deref(),
        Some(user_session.id.as_str())
    );

    // Clearing targetSessionId persists removal and returns to Auto (scheduler-owned session).
    let cleared = handle(
        &st,
        "scheduled.update",
        json!({"id": task_id, "targetSessionId": null}),
    )
    .unwrap()["task"]
        .clone();
    assert!(cleared.get("targetSessionId").is_none());

    let auto_run = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_ne!(
        auto_run["sessionId"],
        json!(user_session.id),
        "clearing targetSessionId returns to a scheduler-owned session instead of reusing the user chat"
    );
    finish(&st, &auto_run);

    let auto_summary = sessions::list_sessions(&st.db)
        .unwrap()
        .into_iter()
        .find(|s| s.id == auto_run["sessionId"].as_str().unwrap())
        .unwrap();
    assert!(auto_summary.scheduled_run);
}

#[tokio::test]
async fn target_session_fallback_on_delete_workspace_mismatch_per_run_and_scoped_rpc() {
    let dir = tempfile::tempdir().unwrap();
    let project_a = tempfile::tempdir().unwrap();
    let project_b = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let path_a = st.workspace.set(project_a.path()).path;
    let path_b = st.workspace.set(project_b.path()).path;

    let session_a = sessions::create_session(
        &st.db,
        Some("Project A chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(path_a.clone()),
    )
    .unwrap();
    let session_b = sessions::create_session(
        &st.db,
        Some("Project B chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(path_b.clone()),
    )
    .unwrap();

    // Invalid targetSessionId values are refused.
    assert!(handle(
        &st,
        "scheduled.create",
        json!({"title":"Bad","prompt":"Check","cadence":"manual","schedule":null,"targetSessionId":""}),
    )
    .is_err());
    assert!(handle(
        &st,
        "scheduled.create",
        json!({"title":"Bad","prompt":"Check","cadence":"manual","schedule":null,"targetSessionId":123}),
    )
    .is_err());

    // Workspace-scoped RPC (mobile/LAN/tools) cannot target a session in another workspace.
    assert!(handle_in_workspace(
        &st,
        "scheduled.create",
        json!({
            "title": "Cross workspace",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "sessionMode": "reuse",
            "targetSessionId": session_b.id
        }),
        Some(path_a.clone()),
    )
    .is_err());

    // perRun ignores targetSessionId and opens a fresh session.
    let per_run = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Per run",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "perRun",
            "targetSessionId": session_a.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let per_run_exec = handle(&st, "scheduled.run", json!({"id": per_run["id"]})).unwrap();
    assert_ne!(per_run_exec["sessionId"], json!(session_a.id));
    finish(&st, &per_run_exec);

    // Cross-workspace target in reuse mode falls back to Auto in task's workspace.
    let cross_task = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Workspace A task",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "reuse",
            "targetSessionId": session_b.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let cross_run = handle(&st, "scheduled.run", json!({"id": cross_task["id"]})).unwrap();
    assert_ne!(
        cross_run["sessionId"],
        json!(session_b.id),
        "must never deliver a run into a session from another workspace"
    );
    let fallback_session =
        sessions::session_summary(&st.db, cross_run["sessionId"].as_str().unwrap())
            .unwrap()
            .unwrap();
    assert_eq!(
        fallback_session
            .project_path
            .as_deref()
            .and_then(crate::db::canonical_project_path),
        crate::db::canonical_project_path(&path_a)
    );
    finish(&st, &cross_run);

    // Deleting the target session falls back safely to Auto.
    let task = handle(
        &st,
        "scheduled.create",
        json!({
            "title": "Delete fallback",
            "prompt": "Check",
            "cadence": "manual",
            "schedule": null,
            "workspacePath": path_a,
            "sessionMode": "reuse",
            "targetSessionId": session_a.id
        }),
    )
    .unwrap()["task"]
        .clone();
    let task_id = task["id"].as_str().unwrap();
    let first = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_eq!(first["sessionId"], json!(session_a.id));
    finish(&st, &first);

    sessions::delete_session(&st.db, &session_a.id).unwrap();
    let after_delete = handle(&st, "scheduled.run", json!({"id": task_id})).unwrap();
    assert_ne!(after_delete["sessionId"], json!(session_a.id));
    finish(&st, &after_delete);
}

fn stop_task(st: &AppState, workspace: &str, session_id: &str, extra: Value) -> Value {
    let mut params = json!({
        "title": "Stop follow-up",
        "prompt": "Check the result",
        "cadence": "daily",
        "schedule": {"hour": 9, "minute": 0, "weekday": 0},
        "workspacePath": workspace,
        "sessionMode": "reuse",
        "targetSessionId": session_id,
        "runOnSessionStop": true
    });
    if let (Some(base), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            base.insert(key.clone(), value.clone());
        }
    }
    handle(st, "scheduled.create", params).unwrap()["task"].clone()
}

fn stop_run(st: &AppState, task_id: &str, session_id: &str) -> Result<Value, JsonRpcError> {
    handle(
        st,
        "scheduled.run",
        json!({"id": task_id, "trigger": "sessionStop", "sessionId": session_id}),
    )
}

fn stop_error(result: Result<Value, JsonRpcError>) -> String {
    result.unwrap_err().data.unwrap()["errorCode"]
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn stop_trigger_requires_exact_idle_target_and_never_falls_back() {
    let dir = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other_project = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let workspace = st.workspace.set(project.path()).path;
    let other =
        crate::db::canonical_project_path(&st.workspace.set(other_project.path()).path).unwrap();
    let chat = |name: &str, mode: &str, path: &str| {
        sessions::create_session(
            &st.db,
            Some(name.into()),
            Some(mode.into()),
            None,
            None,
            Some(path.into()),
        )
        .unwrap()
    };
    let target = chat("Work chat", "agent", &workspace);
    let bystander = chat("Other chat", "agent", &workspace);
    let ptc_chat = chat("Ptc chat", "ptc", &workspace);
    let elsewhere = chat("Elsewhere", "agent", &other);

    let timed = stop_task(&st, &workspace, &target.id, json!({}));
    let timed_id = timed["id"].as_str().unwrap();
    let manual = stop_task(
        &st,
        &workspace,
        &target.id,
        json!({"title": "Manual stop", "cadence": "manual", "schedule": null}),
    );
    assert!(timed["nextRunAt"].is_string());
    assert!(manual.get("nextRunAt").is_none());

    for rejected in [
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"reuse","targetSessionId":"missing","runOnSessionStop":true}),
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"reuse","runOnSessionStop":true}),
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"perRun","targetSessionId":target.id,"runOnSessionStop":true}),
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"reuse","targetSessionId":ptc_chat.id,"runOnSessionStop":true}),
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"reuse","targetSessionId":elsewhere.id,"runOnSessionStop":true}),
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":other,
               "sessionMode":"reuse","targetSessionId":target.id,"runOnSessionStop":true}),
    ] {
        assert!(handle(&st, "scheduled.create", rejected).is_err());
    }

    let owner = handle(
        &st,
        "scheduled.create",
        json!({"title":"Owner","prompt":"Own","cadence":"manual","workspacePath":workspace,
               "sessionMode":"reuse"}),
    )
    .unwrap()["task"]
        .clone();
    let owned_run = handle(&st, "scheduled.run", json!({"id": owner["id"]})).unwrap();
    let owned_id = owned_run["sessionId"].as_str().unwrap().to_string();
    finish(&st, &owned_run);
    assert!(handle(
        &st,
        "scheduled.create",
        json!({"prompt":"Check","cadence":"manual","schedule":null,"workspacePath":workspace,
               "sessionMode":"reuse","targetSessionId":owned_id,"runOnSessionStop":true}),
    )
    .is_err());
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": owned_id})
        )
        .unwrap()["ids"],
        json!([])
    );

    let listed = handle(
        &st,
        "scheduled.sessionStopped",
        json!({"sessionId": target.id}),
    )
    .unwrap();
    let ids = listed["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&timed["id"]) && ids.contains(&manual["id"]));
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": bystander.id})
        )
        .unwrap()["ids"],
        json!([])
    );
    for missing in [
        json!({}),
        json!({"sessionId": " "}),
        json!({"sessionId": 7}),
    ] {
        assert_eq!(
            stop_error(handle(&st, "scheduled.sessionStopped", missing)),
            "INVALID_PARAMS"
        );
    }

    for invalid in [
        json!({"id":timed_id,"automatic":true,"trigger":"sessionStop","sessionId":target.id}),
        json!({"id":timed_id,"trigger":"interval","sessionId":target.id}),
        json!({"id":timed_id,"trigger":"sessionStop"}),
        json!({"id":timed_id,"trigger":"sessionStop","sessionId":""}),
    ] {
        assert_eq!(
            stop_error(handle(&st, "scheduled.run", invalid)),
            "INVALID_PARAMS"
        );
    }
    assert_eq!(
        stop_error(stop_run(&st, timed_id, &bystander.id)),
        "SCHEDULE_NOT_DUE"
    );

    let turn = sessions::begin_turn(&st.db, &target.id, None, None).unwrap();
    assert_eq!(
        stop_error(stop_run(&st, timed_id, &target.id)),
        "SCHEDULE_TARGET_BUSY"
    );
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([])
    );
    sessions::end_turn(&st.db, &turn, "completed", None, None, false).unwrap();

    crate::turn_queue::push(
        &st.db,
        crate::turn_queue::QueuedTurnInput {
            id: None,
            session_id: target.id.clone(),
            principal: "desktop".into(),
            idempotency_key: None,
            input_hash: "hash:next".into(),
            content: "next".into(),
            start_goal: false,
            session_message_id: None,
            user_message_id: None,
            voice_origin: None,
            attachments: None,
            permission_mode: "ask".into(),
            permission_ceiling: None,
        },
    )
    .unwrap();
    assert_eq!(
        stop_error(stop_run(&st, timed_id, &target.id)),
        "SCHEDULE_TARGET_BUSY"
    );
    st.db
        .conn()
        .execute("DELETE FROM turn_queue WHERE session_id = ?1", [&target.id])
        .unwrap();

    let session_count = sessions::list_sessions(&st.db).unwrap().len();
    let launch = stop_run(&st, timed_id, &target.id).unwrap();
    assert_eq!(launch["sessionId"], json!(target.id));
    assert_eq!(launch["prompt"], json!("Check the result"));
    assert_eq!(launch["task"]["nextRunAt"], timed["nextRunAt"]);
    assert_eq!(
        sessions::list_sessions(&st.db).unwrap().len(),
        session_count
    );
    let runs = scheduled::list_runs(&st.db, Some(timed_id), 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].session_id.as_deref(), Some(target.id.as_str()));
    let owns: i64 = st
        .db
        .conn()
        .query_row(
            "SELECT owns_session FROM task_runs WHERE id = ?1",
            [launch["runId"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owns, 0);
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([manual["id"].clone()])
    );
    assert_eq!(
        stop_error(stop_run(&st, timed_id, &target.id)),
        "SCHEDULE_ALREADY_RUNNING"
    );
    finish(&st, &launch);
    let after = scheduled::get_task(&st.db, timed_id).unwrap().unwrap();
    assert_eq!(after.next_run_at.as_deref(), timed["nextRunAt"].as_str());

    sessions::delete_session(&st.db, &target.id).unwrap();
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([])
    );
    assert_eq!(
        stop_error(stop_run(&st, timed_id, &target.id)),
        "SESSION_NOT_FOUND"
    );
    assert!(
        scheduled::update_task(&st.db, &json!({"id": timed_id, "title": "Renamed"}))
            .unwrap()
            .is_some()
    );
    assert!(
        !scheduled::update_task(&st.db, &json!({"id": timed_id, "enabled": false}))
            .unwrap()
            .unwrap()
            .enabled
    );
    assert!(scheduled::update_task(&st.db, &json!({"id": timed_id, "enabled": true})).is_err());
    let disarmed =
        scheduled::update_task(&st.db, &json!({"id": timed_id, "runOnSessionStop": false}))
            .unwrap()
            .unwrap();
    assert!(!disarmed.run_on_session_stop);
    let fallback = handle(&st, "scheduled.run", json!({"id": timed_id})).unwrap();
    assert_ne!(fallback["sessionId"], json!(target.id));
    finish(&st, &fallback);
}

#[tokio::test]
async fn stop_trigger_rechecks_mode_and_workspace_drift() {
    let dir = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let workspace = st.workspace.set(project.path()).path;
    let target = sessions::create_session(
        &st.db,
        Some("Work chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(workspace.clone()),
    )
    .unwrap();
    let task = stop_task(
        &st,
        &workspace,
        &target.id,
        json!({"cadence": "manual", "schedule": null}),
    );
    let task_id = task["id"].as_str().unwrap();
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([task_id])
    );
    sessions::configure_session(&st.db, &target.id, "ptc", None, None).unwrap();
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([])
    );
    assert_eq!(
        stop_error(stop_run(&st, task_id, &target.id)),
        "SCHEDULE_NOT_DUE"
    );
    sessions::configure_session(&st.db, &target.id, "agent", None, None).unwrap();
    st.db
        .conn()
        .execute(
            "UPDATE scheduled_tasks SET config_json = json_set(config_json, '$.workspacePath', ?1)
             WHERE id = ?2",
            rusqlite::params![
                std::env::temp_dir()
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .to_string(),
                task_id
            ],
        )
        .unwrap();
    assert_eq!(
        handle(
            &st,
            "scheduled.sessionStopped",
            json!({"sessionId": target.id})
        )
        .unwrap()["ids"],
        json!([])
    );
    assert_eq!(
        stop_error(stop_run(&st, task_id, &target.id)),
        "SCHEDULE_NOT_DUE"
    );
    assert!(scheduled::list_runs(&st.db, Some(task_id), 10)
        .unwrap()
        .is_empty());
    assert_eq!(sessions::list_sessions(&st.db).unwrap().len(), 1);
}
