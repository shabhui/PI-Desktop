use super::{json, truncate_display_text, Value};

const METADATA_BUDGET: usize = 64 * 1024;

fn fits(value: &Value, budget: &mut usize) -> bool {
    let size = match value {
        Value::String(text) => text.len().saturating_add(2),
        Value::Number(_) => 24,
        _ => 5,
    };
    let Some(remaining) = budget.checked_sub(size) else {
        return false;
    };
    *budget = remaining;
    match value {
        Value::Array(items) => items.iter().all(|item| fits(item, budget)),
        Value::Object(items) => items.iter().all(|(key, item)| {
            *budget = budget.saturating_sub(key.len() + 3);
            fits(item, budget)
        }),
        _ => true,
    }
}

pub(super) fn bound_metadata(record: &mut super::MessageRecord) {
    if let Some(fields) = record.meta.as_mut().and_then(Value::as_object_mut) {
        for key in ["providerReplay", "modelSystem"] {
            let mut budget = METADATA_BUDGET;
            if fields
                .get(key)
                .is_some_and(|value| !fits(value, &mut budget))
            {
                if key == "modelSystem" {
                    fields.insert(key.to_string(), json!({"version":1}));
                } else {
                    fields.remove(key);
                }
            }
        }
    }
}

pub(super) fn bound_checkpoint(record: &mut super::CompactionRecord) {
    record.retained_tail = None;
    record.summary = truncate_display_text(std::mem::take(&mut record.summary), METADATA_BUDGET).0;
    for field in [&mut record.details, &mut record.usage] {
        let mut budget = METADATA_BUDGET;
        if field
            .as_ref()
            .is_some_and(|value| !fits(value, &mut budget))
        {
            *field = None;
        }
    }
}

fn identifier(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 128)
}

fn source_details(details: &Value) -> Option<Value> {
    let mut compact = if details["automaticBackgroundCompletion"] == true {
        json!({"automaticBackgroundCompletion": true, "sourceTurnId": identifier(&details["sourceTurnId"])?})
    } else if details["automaticSubagentCompletion"] == true {
        let source = if let Some(items) = details["delegations"].as_array() {
            let first = identifier(&items.first()?["originTurnId"])?;
            if !items
                .iter()
                .all(|item| identifier(&item["originTurnId"]) == Some(first))
            {
                return None;
            }
            first
        } else {
            identifier(&details["sourceTurnId"])?
        };
        json!({"automaticSubagentCompletion": true, "sourceTurnId":source})
    } else {
        return None;
    };
    if let Some(root) = identifier(&details["requestId"]) {
        compact["requestId"] = json!(root);
    }
    Some(compact)
}

pub(super) fn preview_result(value: Value, limit: usize) -> Value {
    let compact = source_details(&value["details"]);
    let mut preview = preview_value(value, limit);
    if let Some(source) = compact {
        let details = &mut preview["details"];
        if !details.is_object() {
            *details = source;
        } else {
            if let Some(items) = details["delegations"].as_array() {
                if items.iter().any(|item| {
                    identifier(&item["originTurnId"]) != identifier(&source["sourceTurnId"])
                }) {
                    if let Some(object) = details.as_object_mut() {
                        object.remove("delegations");
                    }
                }
            }
            for key in [
                "sourceTurnId",
                "requestId",
                "automaticBackgroundCompletion",
                "automaticSubagentCompletion",
            ] {
                if let Some(value) = source.get(key) {
                    details[key] = value.clone();
                }
            }
        }
    }
    preview
}

pub(super) fn preview_value(value: Value, limit: usize) -> Value {
    fn walk(value: Value, budget: &mut usize) -> Value {
        if *budget == 0 {
            return Value::String("[truncated for display]".into());
        }
        match value {
            Value::String(text) => {
                let (clipped, _) = truncate_display_text(text, *budget);
                *budget = (*budget).saturating_sub(clipped.chars().count());
                Value::String(clipped)
            }
            Value::Array(items) => {
                let mut output = Vec::with_capacity(items.len().min(32));
                for item in items {
                    if *budget == 0 || output.len() >= 256 {
                        output.push(Value::String("[truncated for display]".into()));
                        break;
                    }
                    output.push(walk(item, budget));
                }
                Value::Array(output)
            }
            Value::Object(object) => {
                let mut output = serde_json::Map::new();
                for (key, item) in object {
                    if *budget == 0 || output.len() >= 256 {
                        output.insert("_truncated".into(), Value::Bool(true));
                        break;
                    }
                    output.insert(key, walk(item, budget));
                }
                Value::Object(output)
            }
            other => other,
        }
    }

    let mut budget = limit.max(1);
    walk(value, &mut budget)
}
