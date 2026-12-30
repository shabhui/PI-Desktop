use super::*;
use crate::file_resources::listings::{ListingCache, ListingSession};

async fn search(root: &Path, tool: &str, args: Value) -> Value {
    let result = execute_tool(Some(root), None, tool, &args, 5000).await;
    assert!(result.ok, "{}", result.content);
    result.content
}

#[tokio::test]
async fn exact_name_treats_metacharacters_literally_and_rejects_escape() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::write(root.join("a[1].ts"), "hit").unwrap();
    std::fs::write(root.join("a1.ts"), "decoy").unwrap();
    let result = search(root, "Glob", json!({"mode":"exact","pattern":"a[1].ts"})).await;
    assert_eq!(result["matches"], json!(["a[1].ts"]));
    for name in ["../outside", "sub/file", "..", "C:elsewhere", "a\\b", ""] {
        assert!(
            !execute_tool(
                Some(root),
                None,
                "Glob",
                &json!({"mode":"exact","pattern":name}),
                5000
            )
            .await
            .ok
        );
    }
    std::fs::write(root.join(".env"), "fixture").unwrap();
    assert_eq!(
        search(root, "Glob", json!({"mode":"exact","pattern":".env"})).await["count"],
        0
    );
}

#[tokio::test]
async fn listing_pages_only_direct_children_and_includes_directories() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join("sub")).unwrap();
    for name in ["sub/a.txt", "a.txt", "b.txt", ".env"] {
        std::fs::write(root.join(name), "fixture").unwrap();
    }
    let mut rows = vec![];
    let mut offset = 0;
    for _ in 0..4 {
        let page = search(
            root,
            "Glob",
            json!({"mode":"list","pattern":"*","limit":1,"offset":offset}),
        )
        .await;
        rows.extend(
            page["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_str().unwrap().to_string()),
        );
        if page["truncated"] == false {
            break;
        }
        let next = page["nextOffset"].as_u64().unwrap();
        assert!(next > offset);
        offset = next;
    }
    rows.sort();
    assert_eq!(rows, ["a.txt", "b.txt", "sub/"]);
}

#[tokio::test]
async fn listing_keeps_workspace_labels_relative_and_scratch_labels_absolute() {
    let workspace = tempfile::tempdir().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    for (root, scoped) in [(workspace.path(), "nested"), (scratch.path(), "private")] {
        let dir = root.join(scoped);
        std::fs::create_dir_all(dir.join("folder")).unwrap();
        std::fs::write(dir.join("\u{6587}[1].txt"), "fixture").unwrap();
        let (path, file, child) = if root == workspace.path() {
            (
                scoped.to_owned(),
                "nested/\u{6587}[1].txt".to_owned(),
                "nested/folder/".to_owned(),
            )
        } else {
            let absolute = simple_canonicalize(&dir).unwrap();
            (
                absolute.to_string_lossy().into_owned(),
                absolute
                    .join("\u{6587}[1].txt")
                    .to_string_lossy()
                    .into_owned(),
                format!("{}/", absolute.join("folder").display()),
            )
        };
        let result = execute_tool(
            Some(workspace.path()),
            Some(scratch.path()),
            "Glob",
            &json!({"mode":"list", "path":path, "pattern":"*"}),
            5000,
        )
        .await;
        assert!(result.ok, "{}", result.content);
        let rows = result.content["matches"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.contains(&json!(file)));
        assert!(rows.contains(&json!(child)));
    }
}

fn listing_fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for n in 0..9 {
        std::fs::write(dir.path().join(format!("{n}.txt")), "").unwrap();
    }
    std::fs::write(dir.path().join(".env"), "fixture").unwrap();
    dir
}

fn list_page(
    root: &Path,
    session: ListingSession<'_>,
    offset: usize,
    limit: usize,
) -> (Value, usize) {
    let directory = search_pages::Directory {
        root,
        workspace: root,
        kind: ToolRoot::Workspace,
        scoped: true,
    };
    let (_sender, receiver) = watch::channel(());
    let mut budget = SearchBudget::new(receiver, None);
    search_pages::REPLAYED.set(0);
    let page = directory
        .list(
            "*",
            &json!({"offset":offset}),
            limit,
            Some(session),
            &mut budget,
        )
        .unwrap();
    (page, search_pages::REPLAYED.get())
}

#[tokio::test]
async fn adjacent_listing_pages_do_not_replay_the_prefix() {
    let dir = listing_fixture();
    let root = dir.path();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "a",
    };
    let (reference, _) = list_page(root, session, 0, 20);
    assert_eq!(reference["count"], 9);
    let mut offset = 0;
    let mut rows = vec![];
    for _ in 0..3 {
        let (page, replayed) = list_page(root, session, offset, 3);
        assert_eq!(replayed, 0, "replayed entries at offset {offset}");
        rows.extend_from_slice(page["matches"].as_array().unwrap());
        if page["truncated"] == false {
            break;
        }
        offset = page["nextOffset"].as_u64().unwrap() as usize;
    }
    assert_eq!(json!(rows), reference["matches"]);
}

#[tokio::test]
async fn listing_retries_jumps_and_other_sessions_replay_only_the_requested_offset() {
    let dir = listing_fixture();
    let root = dir.path();
    let cache = ListingCache::default();
    let a = ListingSession {
        cache: &cache,
        id: "a",
    };
    let b = ListingSession {
        cache: &cache,
        id: "b",
    };
    let (reference, _) = list_page(root, a, 0, 20);
    let rows = reference["matches"].as_array().unwrap();
    for (session, offset, expected) in [
        (a, 0, 0),
        (b, 2, 2),
        (a, 2, 0),
        (a, 2, 2),
        (a, 6, 6),
        (b, 4, 0),
    ] {
        let (page, replayed) = list_page(root, session, offset, 2);
        assert_eq!(replayed, expected);
        assert_eq!(page["matches"], json!(&rows[offset..offset + 2]));
    }
    cache.drop_session("a");
    assert_eq!(list_page(root, a, 8, 2).1, 8);
    assert_eq!(list_page(root, b, 6, 2).1, 0);
    cache.clear();
    assert_eq!(list_page(root, b, 8, 2).1, 8);
}

#[tokio::test]
async fn listing_rechecks_the_directory_identity_and_local_ignores() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("list");
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "s",
    };
    let populate = |prefix: &str| {
        std::fs::create_dir(&root).unwrap();
        for n in 0..6 {
            std::fs::write(root.join(format!("{prefix}{n}.txt")), "").unwrap();
        }
    };
    populate("old");
    list_page(&root, session, 0, 2);
    std::fs::rename(&root, parent.path().join("moved")).unwrap();
    populate("new");
    let (page, replayed) = list_page(&root, session, 2, 2);
    assert_eq!(replayed, 2);
    assert!(page["matches"]
        .as_array()
        .unwrap()
        .iter()
        .all(|v| v.as_str().unwrap().starts_with("new")));
    std::fs::write(root.join(".ignore"), "*.txt\n").unwrap();
    let (changed, _) = list_page(&root, session, 4, 2);
    assert_eq!(changed["count"], 0);
    std::fs::write(root.join(".ignore"), "\n").unwrap();
    list_page(&root, session, 0, 2);
    std::fs::write(root.join(".ignore"), "*.txt\n").unwrap();
    assert_eq!(list_page(&root, session, 2, 2).0["count"], 0);
}

#[tokio::test]
async fn listing_jumps_match_the_rule_aware_walk_including_filtered_offsets() {
    let dir = listing_fixture();
    let root = dir.path();
    for name in [
        ".hidden",
        ".ENV.test",
        ".env.sample",
        "test.KEY",
        "\u{6587}.txt",
        "id_rsa",
    ] {
        std::fs::write(root.join(name), "").unwrap();
    }
    for name in ["node_modules", "nested.txt", ".env.local"] {
        std::fs::create_dir(root.join(name)).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink("1.txt", root.join("link")).unwrap();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "jump",
    };
    let directory = search_pages::Directory {
        root,
        workspace: root,
        kind: ToolRoot::Workspace,
        scoped: true,
    };
    let (_sender, receiver) = watch::channel(());
    for pattern in ["*", "*.txt", "missing*"] {
        for offset in [0, 9, 3, 12, 1, 16, 100_001] {
            let args = json!({"offset": offset});
            let page = |session| {
                let mut budget = SearchBudget::new(receiver.clone(), None);
                directory
                    .list(pattern, &args, 3, session, &mut budget)
                    .unwrap()
            };
            // Seed a native cursor at the beginning, so small fixtures exercise
            // the same filtered offsets as a seek past the traversal limit.
            let position = session.position(root).unwrap();
            let native = position.take(search::WALK_LIMIT + 1).unwrap();
            position.save(offset, native);
            assert_eq!(page(Some(session)), page(None), "{pattern} at {offset}");
        }
    }
}

#[tokio::test]
async fn expired_listing_seek_reports_an_unreached_offset_without_skipping_entries() {
    let dir = listing_fixture();
    let root = dir.path();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "jump",
    };
    let directory = search_pages::Directory {
        root,
        workspace: root,
        kind: ToolRoot::Workspace,
        scoped: true,
    };
    let (_sender, receiver) = watch::channel(());
    let mut budget = SearchBudget::new(receiver, Some(0));
    let out = directory
        .list("*", &json!({"offset": 8}), 3, Some(session), &mut budget)
        .unwrap();
    assert_eq!(out["count"], 0);
    assert_eq!(out["truncated"], true);
    assert!(out.get("nextOffset").is_none());
    assert!(out["notice"].as_str().unwrap().contains("offset"), "{out}");
    assert_eq!(list_page(root, session, 8, 3).0["count"], 1);
}

#[tokio::test]
async fn timed_out_listing_resumes_the_seek_and_preserves_the_next_unreported_entry() {
    let dir = listing_fixture();
    let root = dir.path();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "seek",
    };
    let (reference, _) = list_page(root, session, 0, 20);
    for index in [2, 4, 6] {
        search_pages::EXPIRE_AT.set(Some(index));
        let (page, replayed) = list_page(root, session, 6, 3);
        assert_eq!(page["count"], 0);
        assert_eq!(page["truncated"], true);
        assert!(page["notice"].as_str().unwrap().contains("same offset"));
        assert!(page.get("nextOffset").is_none());
        assert_eq!(replayed, 2, "lost progress at entry {index}");
    }
    search_pages::EXPIRE_AT.set(Some(7));
    let (first, replayed) = list_page(root, session, 6, 3);
    assert_eq!(replayed, 0);
    assert_eq!(first["matches"], json!([reference["matches"][6]]));
    assert_eq!(first["nextOffset"], 7);
    let (last, replayed) = list_page(root, session, 7, 3);
    assert_eq!(replayed, 0);
    assert_eq!(
        last["matches"],
        json!(&reference["matches"].as_array().unwrap()[7..])
    );
    assert_eq!(last["truncated"], false);
}

#[tokio::test]
async fn cancelled_listing_does_not_save_a_position() {
    let dir = listing_fixture();
    let root = dir.path();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "s",
    };
    let directory = search_pages::Directory {
        root,
        workspace: root,
        kind: ToolRoot::Workspace,
        scoped: true,
    };
    let (sender, receiver) = watch::channel(());
    drop(sender);
    let mut budget = SearchBudget::new(receiver, None);
    let error = directory
        .list("*", &json!({}), 2, Some(session), &mut budget)
        .unwrap_err();
    assert_eq!(error.0, "TOOL_ABORTED");
    assert_eq!(list_page(root, session, 2, 2).1, 2);
}

#[tokio::test]
async fn grep_literal_pages_reach_every_small_file_once() {
    let dir = tempfile::tempdir().unwrap();
    for n in 0..7 {
        std::fs::write(dir.path().join(format!("{n}.txt")), "xA1\nx[1].\n").unwrap();
    }
    let mut rows = vec![];
    let mut offset = 0;
    for _ in 0..5 {
        let page = search(
            dir.path(),
            "Grep",
            json!({"pattern":"x[1].", "literal":true, "scanOffset":offset, "scanLimit":2}),
        )
        .await;
        assert!(page["count"].as_u64().unwrap() <= 2);
        for hit in page["matches"].as_array().unwrap() {
            assert_eq!(hit["line"], 2);
            rows.push(hit["path"].as_str().unwrap().to_string());
        }
        if page["truncated"] == false {
            break;
        }
        offset = page["nextScanOffset"].as_u64().unwrap();
    }
    rows.sort();
    assert_eq!(rows, (0..7).map(|n| format!("{n}.txt")).collect::<Vec<_>>());
}

#[tokio::test]
async fn grep_resumes_inside_a_file_without_repeating_hits() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["one.txt", "two.txt"] {
        std::fs::write(dir.path().join(name), "hit\nother\nhit\nhit\n").unwrap();
    }
    for path in [".", "one.txt"] {
        let mut args = json!({"pattern":"hit", "path":path, "headLimit":2, "scanLimit":2});
        let mut rows = Vec::new();
        for _ in 0..5 {
            let page = search(dir.path(), "Grep", args.clone()).await;
            for hit in page["matches"].as_array().unwrap() {
                rows.push((
                    hit["path"].as_str().unwrap().to_owned(),
                    hit["line"].as_u64().unwrap(),
                ));
            }
            assert_eq!(
                page["files"],
                page["matches"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["path"].as_str().unwrap())
                    .collect::<std::collections::HashSet<_>>()
                    .len()
            );
            if page["truncated"] == false {
                break;
            }
            args["scanOffset"] = json!(page["nextScanOffset"].as_u64().unwrap());
            args["scanLine"] = json!(page["nextScanLine"].as_u64().unwrap_or(1));
        }
        rows.sort();
        let names = if path == "." {
            vec!["one.txt", "two.txt"]
        } else {
            vec!["one.txt"]
        };
        let expected = names
            .into_iter()
            .flat_map(|name| [1, 3, 4].map(|n| (name.to_owned(), n)))
            .collect::<Vec<_>>();
        assert_eq!(rows, expected);
    }
}

#[cfg(windows)]
#[tokio::test]
async fn grep_reports_locked_files_without_losing_readable_hits() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempfile::tempdir().unwrap();
    let locked = dir.path().join("locked.txt");
    std::fs::write(&locked, "target").unwrap();
    std::fs::write(dir.path().join("open.txt"), "target").unwrap();
    let _lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(locked)
        .unwrap();
    let result = search(
        dir.path(),
        "Grep",
        json!({"pattern":"target", "scanLimit":10}),
    )
    .await;
    assert_eq!(result["matches"][0]["path"], "open.txt");
    assert_eq!(result["count"], 1);
    assert_eq!(result["skippedEntries"], 1);
    assert_eq!(result["truncated"], true);
    assert!(result["notice"].as_str().unwrap().contains("incomplete"));
}

#[tokio::test]
async fn paged_search_respects_scopes_and_single_file_filters() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join("node_modules")).unwrap();
    for name in ["node_modules/hit.txt", "node_modules/.env", "visible.txt"] {
        std::fs::write(root.join(name), "target").unwrap();
    }
    let default = search(root, "Grep", json!({"pattern":"target", "scanLimit":10})).await;
    assert_eq!(default["count"], 1);
    assert_eq!(default["matches"][0]["path"], "visible.txt");
    let scoped = search(
        root,
        "Grep",
        json!({"pattern":"target", "path":"node_modules", "scanLimit":10}),
    )
    .await;
    assert_eq!(scoped["count"], 1);
    assert_eq!(scoped["matches"][0]["path"], "node_modules/hit.txt");
    for (filter, expected) in [("*.txt", 1), ("*.rs", 0)] {
        let result = search(
            root,
            "Grep",
            json!({"pattern":"target", "path":"visible.txt", "scanLimit":1, "include":filter}),
        )
        .await;
        assert_eq!(result["count"], expected);
    }
}

#[test]
#[ignore = "subprocess fixture for rg output limits"]
fn noisy_rg() {
    use std::io::Write;
    let mut stdout = std::io::stdout().lock();
    writeln!(
        stdout,
        "\n{}",
        json!({"type":"match", "data":{
            "path":{"text":"hit.txt"}, "line_number":1, "lines":{"text":"needle"}
        }})
    )
    .unwrap();
    let block = [b'x'; 65536];
    for _ in 0..160 {
        stdout.write_all(&block).unwrap();
    }
    writeln!(stdout).unwrap();
    stdout.flush().unwrap();
    std::process::exit(2);
}

#[tokio::test]
async fn capped_rg_keeps_partial_hits_without_a_second_walk() {
    let root = tempfile::tempdir().unwrap();
    for name in ["hit.txt", "fallback.txt"] {
        std::fs::write(root.path().join(name), "needle").unwrap();
    }
    let _guard = install_test_rg_command(TestRg {
        path: std::env::current_exe().unwrap(),
        args: [
            "--exact",
            "tools::search_tests::noisy_rg",
            "--ignored",
            "--nocapture",
            "--",
        ]
        .map(str::to_owned)
        .to_vec(),
        stdout_eof: None,
    });
    let result = execute_tool(
        Some(root.path()),
        None,
        "Grep",
        &json!({"pattern":"needle"}),
        15000,
    )
    .await;
    assert!(result.ok);
    assert_eq!(result.content["count"], 1, "{}", result.content);
    assert_eq!(result.content["matches"][0]["path"], "hit.txt");
    assert_eq!(result.content["truncated"], true);
}

#[tokio::test]
async fn large_hit_does_not_require_a_whole_file_tag_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let mut text = vec![b'a'; 9 * 1024 * 1024];
    text[..7].copy_from_slice(b"needle\n");
    std::fs::write(root.path().join("large.txt"), text).unwrap();
    std::fs::write(root.path().join("small.txt"), "needle\n").unwrap();
    let result = execute_tool(
        Some(root.path()),
        None,
        "Grep",
        &json!({"pattern":"needle", "outputMode":"filesWithMatches"}),
        15000,
    )
    .await;
    assert!(result.ok);
    assert_eq!(result.content["count"], 2);
    assert!(result.content["tags"]["small.txt"].is_string());
    assert!(result.content["tags"]["large.txt"].is_null());
    assert!(result.content["notice"].as_str().unwrap().contains("Read"));
}

#[tokio::test]
async fn expired_search_does_not_report_a_complete_zero_hit_walk() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("input.txt"), "plain").unwrap();
    for tool in ["Glob", "Grep"] {
        let result = execute_tool(
            Some(root.path()),
            None,
            tool,
            &json!({"pattern":"absent"}),
            0,
        )
        .await;
        assert!(result.ok, "{}", result.content);
        assert_eq!(result.content["count"], 0);
        assert_eq!(
            result.content["truncated"], true,
            "{tool}: {}",
            result.content
        );
        assert!(result.content["notice"]
            .as_str()
            .unwrap()
            .contains("incomplete"));
    }
}

#[tokio::test]
async fn listing_preserves_the_first_unreturned_entry_at_the_byte_limit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut expected = vec![];
    for n in 0..800 {
        let name = format!("{n:03}{}.txt", "x".repeat(170));
        std::fs::write(root.join(&name), "").unwrap();
        expected.push(name);
    }
    let cache = ListingCache::default();
    let s = ListingSession {
        cache: &cache,
        id: "a",
    };
    let (first, _) = list_page(root, s, 0, 1000);
    let offset = first["nextOffset"].as_u64().unwrap() as usize;
    assert!(offset > 0 && offset < 800);
    let (last, replayed) = list_page(root, s, offset, 1000);
    assert_eq!(replayed, 0);
    assert_eq!(last["truncated"], false);
    let mut actual: Vec<String> = serde_json::from_value(first["matches"].clone()).unwrap();
    actual.extend(serde_json::from_value::<Vec<String>>(last["matches"].clone()).unwrap());
    actual.sort();
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn concurrent_listing_retries_use_a_saved_walk_only_once() {
    let dir = listing_fixture();
    let root = dir.path().to_owned();
    let cache = ListingCache::default();
    let session = ListingSession {
        cache: &cache,
        id: "a",
    };
    list_page(&root, session, 0, 3);
    let retry = || {
        let root = root.clone();
        let cache = cache.clone();
        tokio::task::spawn_blocking(move || {
            list_page(
                &root,
                ListingSession {
                    cache: &cache,
                    id: "a",
                },
                3,
                3,
            )
        })
    };
    let (left, right) = tokio::join!(retry(), retry());
    let (page_a, replay_a) = left.unwrap();
    let (page_b, replay_b) = right.unwrap();
    assert_eq!(page_a, page_b);
    assert_eq!(replay_a + replay_b, 3);
    assert_eq!(list_page(&root, session, 6, 3).1, 0);
}
