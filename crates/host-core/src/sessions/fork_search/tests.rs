use super::*;
use crate::sessions::{self, fork, ForkSessionResult, UiMessage};

const DATE: &str = "2026-01-01T00:00:00Z";

fn message(id: &str, body: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": "assistant", "content": body, "createdAt": DATE, "status": "complete"
    }))
    .unwrap()
}

fn parent(db: &Database, body: &str) -> String {
    let session = sessions::create_session(db, None, None, None, None, None).unwrap();
    sessions::append_message(db, &session.id, &message("anchor", body), None).unwrap();
    session.id
}

#[test]
fn deferred_search_resumes_after_restart_without_replacing_child_text() {
    let dir = tempfile::tempdir().unwrap();
    let original = format!("{} originalneedle", "x".repeat(INLINE_BYTES));
    let child = {
        let db = Database::open_in_dir(dir.path()).unwrap();
        let id = parent(&db, &original);
        sessions::append_message(&db, &id, &message("small", "searchnow"), None).unwrap();
        let ForkSessionResult::Created(child) =
            sessions::fork_session_projected(&db, &id, None, None, true).unwrap()
        else {
            panic!("missing fork");
        };
        let child_id = child.summary.id;
        assert_eq!(pending(&db).unwrap(), std::slice::from_ref(&child_id));
        assert_eq!(missing_rows(&db, &child_id).unwrap().len(), 1);
        assert_eq!(child.messages.len(), 2);
        assert_eq!(
            sessions::get_session(&db, &child_id)
                .unwrap()
                .unwrap()
                .messages[0]
                .content,
            original
        );
        assert!(sessions::search_messages(&db, "searchnow", 8)
            .unwrap()
            .iter()
            .any(|hit| hit.session_id == child_id));
        sessions::delete_session(&db, &id).unwrap();
        child_id
    };
    let state = Mutex::new(AppState::open(dir.path()).unwrap());
    let mut work = Backfill::open(&state, &child).unwrap().unwrap();
    work.step(&state, &child).unwrap();
    let current = state.blocking_lock();
    assert!(pending(&current.db).unwrap().is_empty());
    let hits = sessions::search_messages(&current.db, "originalneedle", 8).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, child);
}

#[test]
fn interrupted_search_cannot_restore_a_deleted_branch() {
    let dir = tempfile::tempdir().unwrap();
    let state = Mutex::new(AppState::open(dir.path()).unwrap());
    let child_id = {
        let current = state.blocking_lock();
        let id = parent(&current.db, &"x".repeat(INLINE_BYTES + 1));
        let ForkSessionResult::Created(child) =
            sessions::fork_session_projected(&current.db, &id, None, None, true).unwrap()
        else {
            panic!("missing fork");
        };
        child.summary.id
    };
    let mut work = Backfill::open(&state, &child_id).unwrap().unwrap();
    sessions::delete_session(&state.blocking_lock().db, &child_id).unwrap();
    work.step(&state, &child_id).unwrap();
    let current = state.blocking_lock();
    assert!(pending(&current.db).unwrap().is_empty());
    assert!(!sessions::session_exists(&current.db, &child_id).unwrap());
}

#[test]
fn discard_staged_snapshot_on_change_or_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let id = parent(&db, "first");
    let files = || {
        std::fs::read_dir(crate::transcripts::base_dir(dir.path()))
            .unwrap()
            .count()
    };
    let before = files();
    let unclaimed = fork::prepare(dir.path(), &id, Some("anchor"), true)
        .unwrap()
        .unwrap();
    assert!(files() > before);
    drop(unclaimed);
    assert_eq!(files(), before);
    let staged = fork::prepare(dir.path(), &id, None, true).unwrap().unwrap();
    sessions::append_message(&db, &id, &message("later", "later"), None).unwrap();
    assert!(matches!(
        staged.publish(&db, None).unwrap(),
        ForkSessionResult::Busy
    ));
    let anchored = fork::prepare(dir.path(), &id, Some("anchor"), true)
        .unwrap()
        .unwrap();
    sessions::truncate_from(&db, &id, Some("later"), None).unwrap();
    assert!(matches!(
        anchored.publish(&db, None).unwrap(),
        ForkSessionResult::Busy
    ));
    let deleted = fork::prepare(dir.path(), &id, None, true).unwrap().unwrap();
    sessions::delete_session(&db, &id).unwrap();
    assert!(matches!(
        deleted.publish(&db, None).unwrap(),
        ForkSessionResult::NotFound
    ));
    assert!(sessions::list_sessions(&db).unwrap().is_empty());
}

#[test]
fn completed_prefix_can_publish_after_a_verified_append() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    let id = parent(&db, "first");
    sessions::session_layout(&db, &id).unwrap();
    let turn = sessions::begin_turn(&db, &id, None, None).unwrap();
    sessions::append_message(&db, &id, &message("new", "in progress"), Some(&turn)).unwrap();
    let first = fork::prepare(dir.path(), &id, Some("anchor"), true)
        .unwrap()
        .unwrap();
    let live = fork::prepare(dir.path(), &id, Some("new"), true)
        .unwrap()
        .unwrap();
    sessions::append_message(&db, &id, &message("later", "later"), Some(&turn)).unwrap();
    assert!(matches!(
        live.publish(&db, None).unwrap(),
        ForkSessionResult::Busy
    ));
    let ForkSessionResult::Created(branch) = first.publish(&db, None).unwrap() else {
        panic!("settled prefix should be available");
    };
    assert_eq!(branch.messages.len(), 1);
    assert_eq!(branch.messages[0].content, "first");
    assert!(sessions::session_has_running_turn(&db, &id).unwrap());
}
