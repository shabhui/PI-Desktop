//! The external Magpie writer owns the visible `models` list on this one row.
//! Keep PI's ordered selection and complete bindings outside that list. Discovery
//! still owns live route metadata, never opt-ins or offline fallbacks.
use super::*;
use serde_json::{json, Value};

pub(super) const ID: &str = "magpie";
const IDS: &str = "piSelectedModelIds";
const BINDINGS: &str = "piSelectedModelBindings";

pub(super) fn save_selection(raw: &str, models: &[ModelBinding]) -> Result<String> {
    let mut config = ensure_config_object(raw)?;
    config[IDS] = json!(models.iter().map(|m| &m.id).collect::<Vec<_>>());
    config[BINDINGS] = serde_json::to_value(models)?;
    Ok(config.to_string())
}

pub(super) enum SelectionMode {
    Read,
    RequireComplete,
}

/// `None` means an older row, not a user who unchecked every model. Read each
/// pair independently, but never write a partial result back over damaged data.
pub(super) fn selection(raw: &str, mode: SelectionMode) -> Result<Option<Vec<ModelBinding>>> {
    let Some(config) = config_value(raw) else {
        return Ok(None);
    };
    if config.get(IDS).is_none() && config.get(BINDINGS).is_none() {
        return Ok(None);
    }
    let degraded = || anyhow!("MODEL_BINDINGS_DEGRADED: invalid Magpie selection");
    let ids = config[IDS].as_array().ok_or_else(degraded)?;
    let saved = config
        .get(BINDINGS)
        .map(|rows| rows.as_array().ok_or_else(degraded))
        .transpose()?;
    let visible: BTreeMap<_, _> = config["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row.get("id")?.as_str()?, row)))
        .collect();
    let mut bindings = Vec::with_capacity(ids.len());
    for index in 0..ids.len().max(saved.map_or(0, Vec::len)) {
        let binding = ids.get(index).and_then(Value::as_str).and_then(|id| {
            if id.is_empty() || id != id.trim() {
                return None;
            }
            let row = match saved {
                Some(rows) => rows.get(index)?,
                // An IDs-only selection can use only the identical visible
                // route. A missing route has no implicit permissions.
                None => match visible.get(id) {
                    Some(row) => row,
                    None => return serde_json::from_value(json!({"id":id})).ok(),
                },
            };
            ModelBinding::deserialize(row).ok().filter(|m| m.id == id)
        });
        if let Some(binding) = binding {
            bindings.push(binding);
        } else if matches!(mode, SelectionMode::RequireComplete) {
            bail!("MODEL_BINDINGS_DEGRADED: invalid Magpie selection at index {index}");
        } else {
            tracing::warn!(
                provider_id = ID,
                index,
                "skipping an invalid selection entry"
            );
        }
    }
    let mut bindings = normalize_model_bindings(&bindings);
    for binding in &mut bindings {
        if let Some(route) = visible.get(binding.id.as_str()) {
            apply_route_limits(binding, route);
        }
    }
    Ok(Some(bindings))
}

/// Refresh only limits reported for this exact route. Keep independent user
/// overrides and the saved fallback when a field is missing or malformed.
fn apply_route_limits(binding: &mut ModelBinding, route: &Value) {
    let positive = |field: &str| {
        route[field]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| n > 0)
    };
    if binding.context_window_source.as_deref() != Some("user") {
        binding.context_window = positive("contextWindow").unwrap_or(binding.context_window);
    }
    if binding.max_tokens_source.as_deref() != Some("user") {
        binding.max_tokens = positive("maxTokens").unwrap_or(binding.max_tokens);
    }
}

/// Capture readable pre-upgrade settings once, before a gateway refresh can
/// replace them. The compare-and-swap avoids overwriting a concurrent edit.
/// Bookkeeping must not bump the user's revision or make reads require writes.
pub(super) fn protect_legacy(db: &Database) {
    if let Err(error) = try_protect_legacy(db) {
        tracing::warn!(%error, "could not preserve legacy Magpie selection");
    }
}

fn try_protect_legacy(db: &Database) -> Result<()> {
    let row: Option<(String, Option<String>)> = db
        .conn()
        .prepare_cached(
            "SELECT config_json, default_model_id FROM providers
             WHERE id = ?1 AND owner_plugin_id IS NULL AND json_valid(config_json)
             AND json_type(config_json, '$.piSelectedModelBindings') IS NULL",
        )?
        .query_row([ID], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let Some((raw, default_id)) = row else {
        return Ok(());
    };
    ensure_model_bindings_update_safe(&raw)?;
    let models = match selection(&raw, SelectionMode::RequireComplete)? {
        Some(selected) => selected,
        None => {
            let models = config_model_bindings(&raw, default_id.clone(), ID);
            if models.is_empty() && config_value(&raw).is_none_or(|cfg| cfg.get("models").is_none())
            {
                return Ok(());
            }
            models
        }
    };
    let next = save_selection(&raw, &models)?;
    db.conn().execute(
        "UPDATE providers SET config_json = ?1 WHERE id = ?2 AND owner_plugin_id IS NULL
         AND config_json = ?3 AND default_model_id IS ?4",
        params![next, ID, raw, default_id],
    )?;
    Ok(())
}
