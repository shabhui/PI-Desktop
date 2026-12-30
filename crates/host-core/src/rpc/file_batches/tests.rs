use super::super::handle_request;
use crate::{sessions, state::AppState};
use serde_json::{json, Value};
use std::future::{poll_fn, Future};
use std::sync::Arc;
use std::task::Poll;
use tokio::sync::{mpsc, Mutex};

async fn setup() -> (tempfile::TempDir, Arc<Mutex<AppState>>, String) {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("actual"), "before").unwrap();
    std::fs::hard_link(project.join("actual"), project.join("alias")).unwrap();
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

async fn request(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, super::super::JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

#[tokio::test]
async fn file_batch_rpc_orders_real_hard_link_tools_despite_reversed_arrival() {
    for write_first in [false, true] {
        let (dir, state, session) = setup().await;
        assert_eq!(
            request(
                &state,
                "tools.fileBatchCapabilities",
                json!({"sessionId":session})
            )
            .await
            .unwrap()["supported"],
            true
        );
        let names = if write_first {
            ["Write", "Read"]
        } else {
            ["Read", "Write"]
        };
        let args = [
            json!({"path":"alias","content":"after"}),
            json!({"path":"actual","content":"after"}),
        ];
        let mut tickets = Vec::new();
        for i in 0..2 {
            let response=request(&state,"tools.fileBatchRegister",json!({
                "sessionId":session,"batchId":"batch","ordinal":i,"toolCallId":i.to_string(),"toolName":names[i],"args":args[i]
            })).await.unwrap();
            tickets.push(response["ticket"].as_str().unwrap().to_owned());
        }
        request(
            &state,
            "tools.fileBatchSeal",
            json!({"sessionId":session,"batchId":"batch"}),
        )
        .await
        .unwrap();
        let budget = state.lock().await.tool_budget.clone();
        let later_params = json!({"sessionId":session,"mode":"agent","toolCallId":"1","toolName":names[1],"args":args[1],"fileBatchTicket":tickets[1]});
        let mut later = Box::pin(request(&state, "tools.execute", later_params));
        // Poll through actual permission and blocking-pool identity resolution,
        // stopping exactly when the later call is queued behind its predecessor.
        poll_fn(|cx| {
            assert!(
                later.as_mut().poll(cx).is_pending(),
                "later RPC executed before its registered predecessor"
            );
            if budget.snapshot().queued == 1 {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
        assert_eq!(budget.snapshot().active, 0);
        let first=request(&state,"tools.execute",json!({"sessionId":session,"mode":"agent","toolCallId":"0","toolName":names[0],"args":args[0],"fileBatchTicket":tickets[0]})).await.unwrap();
        let second = later.await.unwrap();
        assert_eq!(first["ok"], true, "{first}");
        assert_eq!(second["ok"], true, "{second}");
        let read = if write_first { &second } else { &first };
        assert!(
            read["content"]
                .to_string()
                .contains(if write_first { "after" } else { "before" }),
            "{read}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("project/actual")).unwrap(),
            "after"
        );
        request(
            &state,
            "tools.fileBatchClose",
            json!({"sessionId":session,"batchId":"batch"}),
        )
        .await
        .unwrap();
        assert_eq!(budget.snapshot().active, 0);
        assert_eq!(budget.snapshot().queued, 0);
    }
}

#[tokio::test]
async fn file_batch_rpc_rejects_changed_arguments_and_replay_without_writing() {
    let (dir, state, session) = setup().await;
    let registration = json!({"sessionId":session,"batchId":"batch","ordinal":0,"toolCallId":"w","toolName":"Write","args":{"path":"actual","content":"allowed"}});
    let ticket = request(&state, "tools.fileBatchRegister", registration)
        .await
        .unwrap()["ticket"]
        .clone();
    request(
        &state,
        "tools.fileBatchSeal",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
    let call = json!({"sessionId":session,"mode":"agent","toolCallId":"w","toolName":"Write","args":{"path":"actual","content":"allowed"},"fileBatchTicket":ticket});
    let mut changed = call.clone();
    changed["args"]["content"] = json!("tampered");
    assert!(request(&state, "tools.execute", changed).await.is_err());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("project/actual")).unwrap(),
        "before"
    );
    assert_eq!(
        request(&state, "tools.execute", call.clone())
            .await
            .unwrap()["ok"],
        true
    );
    assert!(request(&state, "tools.execute", call).await.is_err());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("project/actual")).unwrap(),
        "allowed"
    );
    request(
        &state,
        "tools.fileBatchClose",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn file_batch_rpc_executes_calls_with_long_provider_tool_call_ids() {
    let (_dir, state, session) = setup().await;
    // OpenAI Responses-style composite id observed in #2870 (458 bytes).
    let id = format!("call_{}|{}", "c".repeat(32), "i".repeat(420));
    let args = json!({"path":"actual"});
    let ticket = request(
        &state,
        "tools.fileBatchRegister",
        json!({"sessionId":session,"batchId":"batch","ordinal":0,"toolCallId":id,"toolName":"Read","args":args}),
    )
    .await
    .unwrap()["ticket"]
        .clone();
    request(
        &state,
        "tools.fileBatchSeal",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
    let result = request(
        &state,
        "tools.execute",
        json!({"sessionId":session,"mode":"agent","toolCallId":id,"toolName":"Read","args":args,"fileBatchTicket":ticket}),
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["content"].to_string().contains("before"), "{result}");
    assert!(request(
        &state,
        "tools.fileBatchRegister",
        json!({"sessionId":session,"batchId":"other","ordinal":0,"toolCallId":"","toolName":"Read","args":args}),
    )
    .await
    .is_err());
    request(
        &state,
        "tools.fileBatchClose",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn file_batch_registration_does_not_grant_permission_to_write_in_plan_mode() {
    let (dir, state, session) = setup().await;
    sessions::configure_session_with_thinking(
        &state.lock().await.db,
        &session,
        "plan",
        None,
        None,
        None,
        Some("auto"),
    )
    .unwrap();
    let ticket=request(&state,"tools.fileBatchRegister",json!({"sessionId":session,"batchId":"batch","ordinal":0,"toolCallId":"w","toolName":"Write","args":{"path":"actual","content":"forbidden"}})).await.unwrap()["ticket"].clone();
    request(
        &state,
        "tools.fileBatchSeal",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
    let result=request(&state,"tools.execute",json!({"sessionId":session,"mode":"agent","toolCallId":"w","toolName":"Write","args":{"path":"actual","content":"forbidden"},"fileBatchTicket":ticket})).await.unwrap();
    assert_eq!(result["ok"], false);
    assert_eq!(result["errorCode"], "WRITE_DISABLED_IN_PLAN");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("project/actual")).unwrap(),
        "before"
    );
    request(
        &state,
        "tools.fileBatchClose",
        json!({"sessionId":session,"batchId":"batch"}),
    )
    .await
    .unwrap();
}

// The test executable doubles as an rg-shaped child. Its TCP connection is a
// deterministic start/cleanup gate; dropping the parent socket also unblocks it
// on assertion failure, so a red regression cannot strand a blocking worker.
#[test]
#[ignore = "subprocess fixture, invoked only by the cancellation regression"]
fn blocked_rg_child() {
    use std::io::{Read, Write};
    let args: Vec<_> = std::env::args().collect();
    let pattern = args.iter().position(|arg| arg == "-e").unwrap();
    let mut gate = std::net::TcpStream::connect(&args[pattern + 1]).unwrap();
    if args.iter().any(|arg| arg == "fixture-close-stdout") {
        std::io::stdout().flush().unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            assert_ne!(
                unsafe {
                    windows_sys::Win32::Foundation::CloseHandle(std::io::stdout().as_raw_handle())
                },
                0
            );
        }
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            assert_eq!(unsafe { libc::close(std::io::stdout().as_raw_fd()) }, 0);
        }
    }
    gate.write_all(&std::process::id().to_be_bytes()).unwrap();
    let _ = gate.read(&mut [0]);
}

#[tokio::test]
async fn cancelled_grep_reaps_child_and_unblocks_real_file_mutations() {
    use tokio::io::AsyncReadExt;
    use tokio::time::{timeout, Duration};

    for (typed_abort, close_stdout) in [(true, false), (false, false), (true, true), (false, true)]
    {
        let (dir, state, session) = setup().await;
        let budget = state.lock().await.tool_budget.clone();
        let before = request(
            &state,
            "tools.execute",
            json!({
                "sessionId": session, "mode": "agent", "toolCallId": "read-before",
                "toolName": "Read", "args": { "path": "actual" }
            }),
        )
        .await
        .unwrap();
        assert_eq!(before["ok"], true, "{before}");
        let tag = before["content"]["tag"].as_str().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (eof_tx, mut eof_rx) = mpsc::unbounded_channel();
        let _rg = crate::tools::install_test_rg_command(crate::tools::TestRg {
            path: std::env::current_exe().unwrap(),
            args: vec![
                "--exact".into(),
                "rpc::file_batches::tests::blocked_rg_child".into(),
                "--ignored".into(),
                "--nocapture".into(),
                "--".into(),
                if close_stdout {
                    "fixture-close-stdout"
                } else {
                    "fixture-open-stdout"
                }
                .into(),
            ],
            stdout_eof: Some(eof_tx),
        });
        let params = json!({"sessionId": session, "mode": "agent",
            "toolCallId": "blocked-grep", "toolName": "Grep",
            "args": {"path": ".", "pattern": listener.local_addr().unwrap().to_string()}});
        let mut grep = Box::pin(request(&state, "tools.execute", params));
        let (mut gate, _) = timeout(Duration::from_secs(10), async {
            tokio::select! {
                result = &mut grep => panic!("Grep returned before the child gate: {result:?}"),
                accepted = listener.accept() => accepted.unwrap(),
            }
        })
        .await
        .expect("rg fixture did not start");
        let pid = timeout(Duration::from_secs(5), gate.read_u32())
            .await
            .unwrap()
            .unwrap();
        assert_ne!(pid, std::process::id());
        assert_eq!(budget.snapshot().active, 1);
        #[cfg(windows)]
        let child_handle = {
            use std::os::windows::io::{FromRawHandle, OwnedHandle};
            use windows_sys::Win32::System::Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            };
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            assert!(!handle.is_null());
            unsafe { OwnedHandle::from_raw_handle(handle) }
        };
        if close_stdout {
            timeout(Duration::from_secs(5), eof_rx.recv())
                .await
                .unwrap()
                .unwrap();
        }
        if typed_abort {
            request(
                &state,
                "tools.abort",
                json!({
                    "sessionId": session, "toolCallId": "blocked-grep", "toolName": "Grep"
                }),
            )
            .await
            .unwrap();
            let result = timeout(Duration::from_secs(5), &mut grep)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(result["errorCode"], "TOOL_ABORTED", "{result}");
        }
        drop(grep); // Also covers a transport timeout/disconnect without typed abort.
        let mut byte = [0];
        let child_closed = timeout(Duration::from_secs(5), gate.read(&mut byte)).await;
        assert!(
            matches!(child_closed, Ok(Ok(0)) | Ok(Err(_))),
            "cancelled Grep retained its child and global file fence: {child_closed:?}"
        );
        let edit = timeout(Duration::from_secs(5), request(&state, "tools.execute", json!({
            "sessionId": session, "mode": "agent", "toolCallId": "edit-after",
            "toolName": "Edit", "args": {"path": "actual", "tag": tag, "ops": "PUT 1.=1:\n+after"}
        }))).await.expect("Edit stayed blocked after Grep cancellation").unwrap();
        assert_eq!(edit["ok"], true, "{edit}");
        let write = timeout(
            Duration::from_secs(5),
            request(
                &state,
                "tools.execute",
                json!({
                    "sessionId": session, "mode": "agent", "toolCallId": "write-after",
                    "toolName": "Write", "args": {"path": "second", "content": "independent"}
                }),
            ),
        )
        .await
        .expect("Write stayed blocked after Grep cancellation")
        .unwrap();
        assert_eq!(write["ok"], true, "{write}");
        assert!(std::fs::read_to_string(dir.path().join("project/actual"))
            .unwrap()
            .contains("after"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("project/second")).unwrap(),
            "independent"
        );
        assert_eq!(budget.snapshot().active, 0);
        assert_eq!(budget.snapshot().queued, 0);
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::STILL_ACTIVE;
            use windows_sys::Win32::System::Threading::GetExitCodeProcess;
            let mut code = 0;
            assert_ne!(
                unsafe { GetExitCodeProcess(child_handle.as_raw_handle(), &mut code) },
                0
            );
            assert_ne!(
                code, STILL_ACTIVE as u32,
                "Grep lease released before its child exited"
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(
                unsafe { libc::waitpid(pid as i32, std::ptr::null_mut(), libc::WNOHANG) },
                -1
            );
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ECHILD)
            );
        }
    }
}
