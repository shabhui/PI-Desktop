use super::{rpc_err, JsonRpcError};
use crate::db::{Database, SESSION_COMPACTION_FOCUS};
use crate::sessions;
use serde_json::{json, Value};

const MAX_FOCUS_UNITS: usize = 2_000;

fn internal(error: impl std::fmt::Display) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

fn valid_focus(value: &str) -> bool {
    !value.contains('\0') && value.encode_utf16().count() <= MAX_FOCUS_UNITS
}

pub(super) fn handle(db: &Database, method: &str, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params["sessionId"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.contains('\0'))
        .ok_or_else(|| rpc_err(1002, "invalid sessionId", "INVALID_PARAMS"))?;
    if !sessions::session_exists(db, id).map_err(internal)? {
        return Err(rpc_err(1007, "session not found", "NOT_FOUND"));
    }
    if method == "session.setCompactionFocus" {
        let focus = params["focus"]
            .as_str()
            .filter(|text| valid_focus(text))
            .ok_or_else(|| rpc_err(1002, "invalid compaction focus", "INVALID_PARAMS"))?
            .trim();
        if focus.is_empty() {
            db.kv_delete(SESSION_COMPACTION_FOCUS, id)
                .map_err(internal)?;
        } else {
            db.kv_set(SESSION_COMPACTION_FOCUS, id, &json!(focus))
                .map_err(internal)?;
        }
        return Ok(json!({ "focus": focus }));
    }
    let value = db.kv_get(SESSION_COMPACTION_FOCUS, id).map_err(internal)?;
    let focus = match &value {
        Some(Value::String(text)) if valid_focus(text) => text.as_str(),
        Some(_) => return Err(internal("invalid stored compaction focus")),
        None => "",
    };
    Ok(json!({ "focus": focus }))
}
