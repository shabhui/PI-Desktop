use super::*;
use crate::session_worktrees::test_support::link_dir;
use test_support::{drained, set_modified};

fn write_tree(base: &Path, name: &str) -> PathBuf {
    let path = base.join(name);
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("keep"), name).unwrap();
    path
}

#[tokio::test]
async fn startup_preserves_age_policy_and_reused_paths_for_all_roots() {
    let data = tempfile::tempdir().unwrap();
    let slot = REMOVAL_SLOT.lock().await;
    let live = HashSet::from(["active".into(), "expired".into(), "future".into()]);
    for (name, age) in [
        ("scratch", Some(Duration::from_secs(7 * 86400))),
        ("visualizations", None),
        ("review-changes", None),
    ] {
        let base = data.path().join(name);
        let active = write_tree(&base, "active");
        let expired = write_tree(&base, "expired");
        let future = write_tree(&base, "future");
        let orphan = write_tree(&base, "orphan");
        let invalid = write_tree(&base, "important documents");
        set_modified(&expired, SystemTime::now() - Duration::from_secs(8 * 86400));
        set_modified(&future, SystemTime::now() + Duration::from_secs(86400));
        sweep(&base, &live, age);
        assert!(active.join("keep").is_file());
        assert!(future.join("keep").is_file());
        assert!(invalid.join("keep").is_file());
        assert_eq!(expired.exists(), age.is_none());
        assert!(!orphan.exists());
        // The worker must only see the detached name, never revisit selection.
        write_tree(&base, "orphan");
        write_tree(&base, "created-after-snapshot");
        if age.is_some() {
            write_tree(&base, "expired");
        }
    }
    drop(slot);
    drained().await;
    for name in ["scratch", "visualizations", "review-changes"] {
        let base = data.path().join(name);
        assert_eq!(
            fs::read_to_string(base.join("orphan/keep")).unwrap(),
            "orphan"
        );
        assert!(base.join("expired/keep").is_file());
        assert!(base.join("created-after-snapshot/keep").is_file());
        assert!(fs::read_dir(base)
            .unwrap()
            .all(|entry| !is_pending_removal(&entry.unwrap().file_name().to_string_lossy())));
    }
}

#[tokio::test]
async fn redirected_bases_and_session_entries_preserve_external_files() {
    for name in ["scratch", "visualizations", "review-changes"] {
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let important = write_tree(outside.path(), "orphan");
        let base = data.path().join(name);
        link_dir(outside.path(), &base);
        sweep(&base, &HashSet::new(), None);
        retire(&base, "orphan");
        assert_eq!(
            fs::read_to_string(important.join("keep")).unwrap(),
            "orphan"
        );

        let data2 = tempfile::tempdir().unwrap();
        let base2 = data2.path().join(name);
        fs::create_dir(&base2).unwrap();
        let linked = base2.join("orphan");
        link_dir(&important, &linked);
        sweep(&base2, &HashSet::new(), None);
        retire(&base2, "orphan");
        assert!(linked.exists());
        assert!(important.join("keep").is_file());
    }
}

#[tokio::test]
async fn worker_rechecks_redirected_base_and_pending_entry_before_removal() {
    for replace_base in [true, false] {
        let data = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let base = data.path().join("scratch");
        let slot = REMOVAL_SLOT.lock().await;
        write_tree(&base, "orphan");
        sweep(&base, &HashSet::new(), None);
        let pending = fs::read_dir(&base).unwrap().next().unwrap().unwrap().path();
        let detached = data.path().join("moved");
        let important;
        if replace_base {
            fs::rename(&base, &detached).unwrap();
            important = write_tree(
                outside.path(),
                pending.file_name().unwrap().to_str().unwrap(),
            );
            link_dir(outside.path(), &base);
        } else {
            fs::rename(&pending, &detached).unwrap();
            important = write_tree(outside.path(), "external");
            link_dir(&important, &pending);
        }
        drop(slot);
        drained().await;
        assert!(important.join("keep").is_file());
        assert!(detached.exists());
    }
}

#[tokio::test]
async fn nested_links_are_not_followed_during_recursive_removal() {
    let data = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let important = write_tree(outside.path(), "external");
    let base = data.path().join("scratch");
    let orphan = write_tree(&base, "orphan");
    link_dir(&important, &orphan.join("redirect"));
    sweep(&base, &HashSet::new(), None);
    drained().await;
    assert!(!orphan.exists());
    assert_eq!(
        fs::read_to_string(important.join("keep")).unwrap(),
        "external"
    );
}

#[test]
fn interrupted_runtime_resumes_reserved_trees_on_restart() {
    let data = tempfile::tempdir().unwrap();
    let base = data.path().join("scratch");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let _slot = REMOVAL_SLOT.lock().await;
        write_tree(&base, "orphan");
        sweep(&base, &HashSet::new(), None);
        tokio::task::yield_now().await;
    });
    // No worker can run on this runtime after dropping it. The detached tree
    // is a durable retry token, including partially deleted trees.
    drop(rt);
    assert!(!base.join("orphan").exists());
    let pending = fs::read_dir(&base).unwrap().next().unwrap().unwrap().path();
    assert!(pending.join("keep").is_file());
    fs::remove_file(pending.join("keep")).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        sweep(&base, &HashSet::new(), None);
        drained().await;
    });
    assert!(!pending.exists());
}

#[tokio::test]
async fn failed_session_snapshot_never_retires_live_data() {
    let data = tempfile::tempdir().unwrap();
    let state = crate::state::AppState::open(data.path()).unwrap();
    state
        .db
        .conn()
        .execute_batch("ALTER TABLE sessions RENAME TO unavailable_sessions;")
        .unwrap();
    for base in ["scratch", "visualizations", "review-changes"] {
        write_tree(&data.path().join(base), "live");
    }
    prepare_startup(&state);
    drained().await;
    for base in ["scratch", "visualizations", "review-changes"] {
        assert!(data.path().join(base).join("live/keep").is_file());
    }
}

#[tokio::test]
async fn failed_detach_keeps_original_for_a_later_startup() {
    let data = tempfile::tempdir().unwrap();
    let base = data.path().join("scratch");
    let original = write_tree(&base, "orphan");
    // Replacing the owned base with a non-directory fails closed without a
    // destructive fallback; after restoration the ordinary sweep retries it.
    let moved = data.path().join("moved");
    fs::rename(&base, &moved).unwrap();
    fs::write(&base, "blocked").unwrap();
    sweep(&base, &HashSet::new(), None);
    assert!(moved.join("orphan/keep").is_file());
    fs::remove_file(&base).unwrap();
    fs::rename(&moved, &base).unwrap();
    sweep(&base, &HashSet::new(), None);
    drained().await;
    assert!(!original.exists());
}
