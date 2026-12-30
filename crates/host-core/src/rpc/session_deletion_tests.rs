//! Deletion owns scratch retirement at the RPC lifecycle boundary, not the
//! synchronous session repository. Exercise the user path with real side data.

use super::*;
use std::fs;

async fn session_with_files(state: &Arc<Mutex<AppState>>) -> (String, [PathBuf; 2]) {
    let created = handle_request(
        state.clone(),
        "session.create",
        json!({}),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let id = created["session"]["id"].as_str().unwrap().to_string();
    let message = json!({
        "id": "m1", "role": "user", "content": "x", "createdAt": "2025-05-01T00:00:00Z"
    });
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({ "sessionId": id, "message": message }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap();
    let app = state.lock().await;
    let scratch = scratch::session_dir(&app.data_dir, &id).unwrap();
    fs::create_dir_all(scratch.join("tool-output")).unwrap();
    fs::write(scratch.join("tool-output/result.log"), "temporary").unwrap();
    let files = [
        transcripts::transcript_path(&app.data_dir, &id).unwrap(),
        scratch.join("tool-output/result.log"),
    ];
    (id, files)
}

#[tokio::test]
async fn delete_session_removes_transcript_and_scratch_files() {
    let data = tempfile::tempdir().unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (id, files) = session_with_files(&state).await;
    let (retained_id, retained_files) = session_with_files(&state).await;
    let before = files.each_ref().map(|path| fs::read(path).unwrap());
    let retained_before = retained_files
        .each_ref()
        .map(|path| fs::read(path).unwrap());
    let [transcript, _] = &files;
    let scratch = scratch::session_dir(data.path(), &id).unwrap();
    assert!(transcript.exists());
    assert!(scratch.exists());

    // A rejected database deletion must not start irreversible side-data cleanup.
    state
        .lock()
        .await
        .db
        .conn()
        .execute_batch(
            "CREATE TRIGGER reject_session_delete BEFORE DELETE ON sessions
             BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;",
        )
        .unwrap();
    let rejected = handle_request(
        state.clone(),
        "session.delete",
        json!({ "id": id }),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err();
    assert_eq!(rejected.code, 1000);
    assert_eq!(files.each_ref().map(|path| fs::read(path).unwrap()), before);
    {
        let app = state.lock().await;
        assert!(sessions::get_session(&app.db, &id).unwrap().is_some());
        app.db
            .conn()
            .execute_batch("DROP TRIGGER reject_session_delete;")
            .unwrap();
    }

    for expected in [true, false] {
        let deleted = handle_request(
            state.clone(),
            "session.delete",
            json!({ "id": id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(deleted, json!({ "ok": expected }));
    }
    assert!(!transcript.exists());
    assert!(!scratch.exists());
    {
        let app = state.lock().await;
        assert!(sessions::get_session(&app.db, &id).unwrap().is_none());
        assert!(sessions::get_session(&app.db, &retained_id)
            .unwrap()
            .is_some());
    }
    // Retirement must also finish removing the detached tree, not just hide it.
    tokio::time::timeout(Duration::from_secs(5), async {
        while fs::read_dir(scratch::base_dir(data.path()))
            .unwrap()
            .count()
            != 1
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("detached scratch tree must be removed");
    assert_eq!(
        retained_files
            .each_ref()
            .map(|path| fs::read(path).unwrap()),
        retained_before
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn startup_cleanup_does_not_block_handshake_and_settings() {
    for root in ["scratch", "visualizations", "review-changes"] {
        let data = tempfile::tempdir().unwrap();
        let orphan = data.path().join(root).join("orphan");
        fs::create_dir_all(orphan.join("nested")).unwrap();
        fs::write(orphan.join("nested/old"), "old").unwrap();
        let state = Arc::new(Mutex::new(AppState::open(data.path()).unwrap()));
        let (release, entered) =
            crate::session_cleanup::test_support::gate(orphan.parent().unwrap());
        let mut boot = tokio::spawn(async move {
            let preparing = state.clone();
            tokio::task::spawn_blocking(move || {
                crate::session_cleanup::prepare_startup(&preparing.blocking_lock());
            })
            .await
            .unwrap();
            let handshake = handle_request(
                state.clone(),
                "app.handshake",
                json!({"protocolVersion": PROTOCOL_VERSION}),
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap();
            let settings = handle_request(
                state,
                "settings.get",
                json!({}),
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap();
            (handshake, settings)
        });
        tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .unwrap()
            .unwrap();
        // The filesystem boundary is gated, not a speed-dependent large-tree fixture.
        // Startup must serve both RPCs before recursive removal can finish.
        let ready = tokio::time::timeout(Duration::from_secs(2), &mut boot).await;
        drop(release);
        crate::session_cleanup::test_support::drained().await;
        let responded_while_cleanup_blocked = ready.is_ok();
        let (handshake, settings) = match ready {
            Ok(result) => result.unwrap(),
            Err(_) => boot.await.unwrap(),
        };
        assert_eq!(handshake["protocolVersion"], PROTOCOL_VERSION);
        assert!(settings.is_object());
        assert!(
            responded_while_cleanup_blocked,
            "recursive startup cleanup blocked app.handshake and settings.get"
        );
    }
}
