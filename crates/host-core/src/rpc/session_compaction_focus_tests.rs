use super::*;

fn setup(path: &std::path::Path) -> Arc<Mutex<AppState>> {
    let mut app = AppState::open(path).unwrap();
    app.handshook = true;
    Arc::new(Mutex::new(app))
}

async fn request(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

#[tokio::test]
async fn session_compaction_focus_is_local_durable_and_clearable() {
    let dir = tempfile::tempdir().unwrap();
    let state = setup(dir.path());
    let created = request(&state, "session.create", json!({})).await.unwrap();
    let id = &created["session"]["id"];
    let target = json!({"sessionId": id});
    let get = "session.getCompactionFocus";
    let set = "session.setCompactionFocus";
    assert_eq!(
        request(&state, get, target.clone()).await.unwrap(),
        json!({"focus":""})
    );
    let focus = "Preserve API decisions\nand outstanding work";
    let saved = request(
        &state,
        set,
        json!({"sessionId": id, "focus":format!(" {focus} ")}),
    )
    .await
    .unwrap();
    assert_eq!(saved, json!({"focus":focus}));
    assert!(!request(&state, "session.get", json!({"id": id}))
        .await
        .unwrap()
        .to_string()
        .contains("Preserve API"));
    let branch = request(
        &state,
        "session.fork",
        json!({"sessionId": id,"displayWindow":true}),
    )
    .await
    .unwrap();
    let child = &branch["session"]["id"];
    assert_eq!(
        request(&state, get, json!({"sessionId":child}))
            .await
            .unwrap()["focus"],
        ""
    );
    drop(state);
    let reopened = setup(dir.path());
    assert_eq!(
        request(&reopened, get, target.clone()).await.unwrap(),
        saved
    );
    for invalid in [
        json!(null),
        json!(true),
        json!("a\0b"),
        json!("🙂".repeat(1_001)),
    ] {
        let error = request(&reopened, set, json!({"sessionId": id,"focus":invalid}))
            .await
            .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }
    assert!(request(&reopened, set, target.clone()).await.is_err());
    assert_eq!(
        request(&reopened, get, target.clone()).await.unwrap(),
        saved
    );
    request(&reopened, set, json!({"sessionId":id,"focus":" \n"}))
        .await
        .unwrap();
    assert_eq!(request(&reopened, get, target).await.unwrap()["focus"], "");
    request(
        &reopened,
        set,
        json!({"sessionId":child,"focus":"priority"}),
    )
    .await
    .unwrap();
    request(&reopened, "session.delete", json!({"id":child}))
        .await
        .unwrap();
    assert!(request(
        &reopened,
        set,
        json!({"sessionId":child,"focus":"late write"})
    )
    .await
    .is_err());
    assert!(reopened
        .lock()
        .await
        .db
        .kv_get("host.compaction-focus.v1", child.as_str().unwrap())
        .unwrap()
        .is_none());
}
