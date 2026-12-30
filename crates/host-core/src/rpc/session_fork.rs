use super::{remote_tools, rpc_err, AppState, JsonRpcError};
use crate::sessions::{fork, fork_search, ForkSessionResult};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{Mutex, Semaphore};

static FORK_WORKERS: Semaphore = Semaphore::const_new(2);

fn internal(error: impl std::fmt::Display) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?
        .to_owned();
    let anchor = params
        .get("throughMessageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let title = params.get("title").and_then(Value::as_str);
    let display = params.get("displayWindow").and_then(Value::as_bool) == Some(true);
    let permit = FORK_WORKERS.acquire().await.map_err(internal)?;
    let (data_dir, rejection) = {
        let current = state.lock().await;
        let rejection =
            fork::rejection(&current.db, &session_id, anchor.as_deref()).map_err(internal)?;
        (current.db.data_dir().to_owned(), rejection)
    };
    let mut remote = None;
    let result = if let Some(rejected) = rejection {
        rejected
    } else {
        let source = session_id.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            fork::prepare(&data_dir, &source, anchor.as_deref(), display)
        })
        .await
        .map_err(internal)?
        .map_err(internal)?;
        match prepared {
            None => ForkSessionResult::NotFound,
            Some(prepared) => {
                let current = state.lock().await;
                remote = remote_tools::session_remote_workspace_optional(&current, &session_id)?;
                let deferred = prepared.pending_search();
                let result = prepared.publish(&current.db, title).map_err(internal)?;
                if let ForkSessionResult::Created(child) = &result {
                    if deferred {
                        fork_search::schedule(state, child.summary.id.clone());
                    }
                }
                result
            }
        }
    };
    let detail = match result {
        ForkSessionResult::Created(detail) => detail,
        ForkSessionResult::NotFound => return Err(rpc_err(1007, "session not found", "NOT_FOUND")),
        ForkSessionResult::Busy => {
            return Err(rpc_err(1008, "session is running or changed", "CONFLICT"))
        }
    };
    let mut session = serde_json::to_value(detail).map_err(internal)?;
    if let Some(binding) = remote {
        session["remoteWorkspace"] = serde_json::to_value(binding).map_err(internal)?;
    }
    Ok(Value::Object(serde_json::Map::from_iter([(
        "session".to_owned(),
        session,
    )])))
}
