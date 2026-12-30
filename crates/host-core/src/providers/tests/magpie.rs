use super::*;
use serde_json::Value;

fn seed(db: &Database, id: &str, config: Value) {
    db.conn()
        .execute(
            "INSERT INTO providers (id, name, default_model_id, config_json, created_at, updated_at)
             VALUES (?1, 'Renamed', 'auto/old', ?2, 1, 1)",
            params![id, config.to_string()],
        )
        .unwrap();
}

fn stored(db: &Database, id: &str) -> (Value, Option<String>) {
    db.conn()
        .query_row(
            "SELECT config_json, default_model_id FROM providers WHERE id = ?1",
            params![id],
            |row| {
                let raw: String = row.get(0)?;
                Ok((serde_json::from_str(&raw).unwrap(), row.get(1)?))
            },
        )
        .unwrap()
}

// Simulate the external writer: its visible routes replace the entire compatibility
// list, including the metadata on existing routes, but not unrelated config keys.
fn sync_visible_routes(db: &Database) {
    let visible = json!([
        {"id":"auto/new", "availableForSubagents":true},
        {"id":"auto/shared", "availableForSubagents":true, "contextWindow":2048},
        {"id":"any/shared", "availableForSubagents":false}
    ]);
    db.conn()
        .execute(
            "UPDATE providers SET config_json = json_set(config_json, '$.models', json(?1)),
             default_model_id = 'auto/new' WHERE id = 'magpie'",
            params![visible.to_string()],
        )
        .unwrap();
}

#[test]
fn settings_save_survives_refresh_restart_and_an_unrelated_edit() {
    let (dir, db, secrets) = test_context();
    let config = json!({"models":[{"id":"auto/old"}], "other":42});
    seed(&db, "magpie", config);
    let edit = serde_json::from_value(json!({
        "id":"magpie", "maxConcurrentRequests":3,
        "models":[
            {"id":"any/shared", "alias":"First", "availableForSubagents":true},
            {"id":"group/offline", "maxTokens":4096, "maxTokensSource":"user",
             "thinkingLevels":["high"], "defaultThinkingLevel":"high", "fastModeAllowed":true},
            {"id":"auto/shared", "availableForSubagents":false, "supportsImages":false,
             "contextWindow":64000, "contextWindowSource":"user"}
        ]
    }))
    .unwrap();
    update_provider(&db, &secrets, edit).unwrap().unwrap();
    sync_visible_routes(&db);
    drop(db);
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let listed = list_providers(&db, &secrets, true).unwrap().remove(0);
    let ids: Vec<_> = listed.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["any/shared", "group/offline", "auto/shared"]);
    assert_eq!(listed.default_model_id.as_deref(), Some("any/shared"));
    assert_eq!(listed.max_concurrent_requests, Some(3));
    assert_eq!(listed.models[0].alias.as_deref(), Some("First"));
    assert_eq!(listed.models[0].available_for_subagents, Some(true));
    assert_eq!(listed.models[1].max_tokens, 4096);
    assert_eq!(listed.models[1].max_tokens_source.as_deref(), Some("user"));
    assert_eq!(
        listed.models[1].default_thinking_level.as_deref(),
        Some("high")
    );
    assert_eq!(listed.models[1].fast_mode_allowed, Some(true));
    assert_eq!(listed.models[2].available_for_subagents, Some(false));
    assert_eq!(listed.models[2].supports_images, Some(false));
    assert_eq!(listed.models[2].context_window, 64000);
    assert_eq!(
        listed.models[2].context_window_source.as_deref(),
        Some("user")
    );

    let unrelated = serde_json::from_value(json!({"id":"magpie", "temperature":0.2})).unwrap();
    let edited = update_provider(&db, &secrets, unrelated).unwrap().unwrap();
    assert_eq!(edited.models, listed.models);
    let (config, _) = stored(&db, "magpie");
    assert_eq!(config["other"], 42);
    assert_eq!(config["limits"]["temperature"], 0.2);
    assert_eq!(config["models"][0]["id"], "auto/new");
}

#[test]
fn deselect_all_clears_the_legacy_default_and_stays_empty_after_sync() {
    let (_dir, db, secrets) = test_context();
    let config = json!({"modelId":"auto/old", "models":[{"id":"auto/old"}]});
    seed(&db, "magpie", config);
    let clear = serde_json::from_value(json!({"id":"magpie", "models":[]})).unwrap();
    let edited = update_provider(&db, &secrets, clear).unwrap().unwrap();
    assert!(edited.models.is_empty());
    assert_eq!(edited.default_model_id, None);
    assert_eq!(stored(&db, "magpie").1, None);
    sync_visible_routes(&db);
    let listed = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert!(listed.models.is_empty());
    assert_eq!(listed.default_model_id, None);
}

#[test]
fn importing_a_stable_id_protects_its_selection_before_sync() {
    let (_dir, db, secrets) = test_context();
    let imported = serde_json::from_value(json!({
        "name":"Renamed", "models":[{"id":"group/saved"}], "defaultModelId":"outdated"
    }))
    .unwrap();
    create_provider_with_id(&db, &secrets, "magpie", imported).unwrap();
    assert_eq!(stored(&db, "magpie").1.as_deref(), Some("group/saved"));
    sync_visible_routes(&db);
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.models.len(), 1);
    assert_eq!(restored.models[0].id, "group/saved");
}

#[test]
fn first_list_protects_legacy_bindings_without_rewriting_their_data_or_revision() {
    let (_dir, db, secrets) = test_context();
    let models = json!([{"id":"auto/shared", "alias":"Existing", "future":17}]);
    seed(&db, "magpie", json!({"models": models, "other":42}));
    let first = list_providers(&db, &secrets, true).unwrap().remove(0);
    assert_eq!(first.updated_at, ms_to_ts(1));
    let (config, _) = stored(&db, "magpie");
    assert_eq!(config["models"], models);
    assert_eq!(config["other"], 42);
    assert_eq!(config["piSelectedModelIds"], json!(["auto/shared"]));
    sync_visible_routes(&db);
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.models.len(), 1);
    assert_eq!(restored.models[0].alias.as_deref(), Some("Existing"));
    assert_eq!(restored.updated_at, first.updated_at);
}

#[test]
fn first_get_protects_a_legacy_default_without_an_array() {
    let (_dir, db, secrets) = test_context();
    seed(&db, "magpie", json!({}));
    let first = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(first.default_model_id.as_deref(), Some("auto/old"));
    sync_visible_routes(&db);
    let restored = list_providers(&db, &secrets, false).unwrap().remove(0);
    assert_eq!(restored.models.len(), 1);
    assert_eq!(restored.models[0].id, "auto/old");
}

#[test]
fn an_ids_only_selection_never_widens_or_matches_a_different_route() {
    let (_dir, db, secrets) = test_context();
    let raw = json!({
        "piSelectedModelIds":["group/offline", "any/shared"],
        "models":[{"id":"auto/shared", "availableForSubagents":true},
                  {"id":"any/shared", "alias":"Selected"}]
    });
    seed(&db, "magpie", raw.clone());
    let models = config_model_bindings(&raw.to_string(), None, "magpie");
    assert_eq!(models[0].id, "group/offline");
    assert_eq!(models[0].available_for_subagents, None);
    assert_eq!(models[1].id, "any/shared");
    assert_eq!(models[1].alias.as_deref(), Some("Selected"));
    let first = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(first.models, models);
    sync_visible_routes(&db);
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.models, models);
}

#[test]
fn malformed_selection_cannot_select_all_or_be_silently_overwritten() {
    let (_dir, db, secrets) = test_context();
    let raw = json!({"piSelectedModelIds":true, "models":[{"id":"auto/new"}]});
    seed(&db, "magpie", raw.clone());
    let first = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert!(first.models.is_empty());
    assert_eq!(first.default_model_id, None);
    let clear = serde_json::from_value(json!({"id":"magpie", "models":[]})).unwrap();
    let err = update_provider(&db, &secrets, clear).unwrap_err();
    assert!(err.to_string().contains("MODEL_BINDINGS_DEGRADED"));
    assert_eq!(stored(&db, "magpie").0, raw);
}

#[test]
fn an_unreadable_legacy_binding_prevents_backfill_and_replacement() {
    let (_dir, db, secrets) = test_context();
    let raw = json!({"models":[{"id":"ok"}, {"id":"bad", "maxTokens":"?"}]});
    seed(&db, "magpie", raw.clone());
    let first = list_providers(&db, &secrets, true).unwrap().remove(0);
    assert_eq!(first.models.len(), 1);
    assert_eq!(first.models[0].id, "ok");
    let clear = serde_json::from_value(json!({"id":"magpie", "models":[]})).unwrap();
    assert!(update_provider(&db, &secrets, clear).is_err());
    assert_eq!(stored(&db, "magpie").0, raw);
}

#[test]
fn a_custom_id_named_magpie_keeps_ordinary_model_semantics() {
    let (_dir, db, secrets) = test_context();
    let config = json!({"models":[{"id":"ordinary"}], "piSelectedModelIds":[]});
    seed(&db, "custom", config);
    let edit = serde_json::from_value(json!({
        "id":"custom", "name":"Magpie", "baseUrl":"http://127.0.0.1:3425/v1",
        "models":[{"id":"changed"}]
    }))
    .unwrap();
    let edited = update_provider(&db, &secrets, edit).unwrap().unwrap();
    assert_eq!(edited.default_model_id.as_deref(), Some("changed"));
    assert_eq!(stored(&db, "custom").0["piSelectedModelIds"], json!([]));
}

#[test]
fn a_damaged_saved_binding_cannot_hide_siblings_or_import_the_gateway_default() {
    let (_dir, db, secrets) = test_context();
    let raw = json!({
        "piSelectedModelIds":["bad", "ok"],
        "piSelectedModelBindings":[{"id":"bad", "maxTokens":"?"}, {"id":"ok"}],
        "models":[{"id":"auto/new"}]
    });
    seed(&db, "magpie", raw.clone());
    let first = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(first.models.len(), 1);
    assert_eq!(first.default_model_id.as_deref(), Some("ok"));
    let clear = serde_json::from_value(json!({"id":"magpie", "models":[]})).unwrap();
    let error = update_provider(&db, &secrets, clear).unwrap_err();
    assert!(error.to_string().contains("MODEL_BINDINGS_DEGRADED"));
    assert_eq!(stored(&db, "magpie").0, raw);
}

#[test]
fn an_ids_only_selection_is_captured_once_even_without_visible_routes() {
    let (_dir, db, secrets) = test_context();
    seed(&db, "magpie", json!({"piSelectedModelIds":["auto/shared"]}));
    let before = db.conn().total_changes();
    let first = list_providers(&db, &secrets, true).unwrap().remove(0);
    assert_eq!(first.models.len(), 1);
    assert_eq!(first.models[0].available_for_subagents, None);
    assert_eq!(db.conn().total_changes(), before + 1);
    sync_visible_routes(&db);
    let after = db.conn().total_changes();
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.default_model_id.as_deref(), Some("auto/shared"));
    assert_eq!(restored.models[0].available_for_subagents, None);
    list_providers(&db, &secrets, true).unwrap();
    assert_eq!(db.conn().total_changes(), after);
}

#[test]
fn mismatched_or_invalid_selection_entries_do_not_grant_other_routes_or_erase_data() {
    let (_dir, db, secrets) = test_context();
    let raw = json!({
        "piSelectedModelIds":["any/shared", null, "ok"],
        "piSelectedModelBindings":[
            {"id":"auto/shared", "availableForSubagents":true}, {"id":"extra"}, {"id":"ok"}
        ],
        "models":[{"id":"any/shared", "availableForSubagents":true}]
    });
    seed(&db, "magpie", raw.clone());
    let unrelated = serde_json::from_value(json!({"id":"magpie", "temperature":0.1})).unwrap();
    let edited = update_provider(&db, &secrets, unrelated).unwrap().unwrap();
    assert_eq!(edited.default_model_id.as_deref(), Some("ok"));
    assert_eq!(edited.models.len(), 1);
    let clear = serde_json::from_value(json!({"id":"magpie", "models":[]})).unwrap();
    let error = update_provider(&db, &secrets, clear).unwrap_err();
    assert!(error.to_string().contains("MODEL_BINDINGS_DEGRADED"));
    let (config, _) = stored(&db, "magpie");
    for field in ["piSelectedModelIds", "piSelectedModelBindings", "models"] {
        assert_eq!(config[field], raw[field]);
    }
}

#[test]
fn refreshed_limits_apply_independently_without_replacing_pins_or_offline_fallbacks() {
    let (_dir, db, secrets) = test_context();
    let saved = json!([
        {"id":"any/shared", "contextWindow":111000, "contextWindowSource":"catalog",
         "maxTokens":3000, "maxTokensSource":"user"},
        {"id":"auto/shared", "contextWindow":64000, "contextWindowSource":"user",
         "maxTokens":4000, "maxTokensSource":"catalog"}
    ]);
    let raw = json!({
        "piSelectedModelIds":["any/shared", "auto/shared"],
        "piSelectedModelBindings":saved,
        "models":[
            {"id":"auto/shared", "contextWindow":9000, "maxTokens":8000},
            {"id":"any/shared", "contextWindow":312000, "maxTokens":12000,
             "nativeWebSearch":true, "fastModeAllowed":true, "availableForSubagents":true}
        ]
    });
    seed(&db, "magpie", raw.clone());
    let first = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(first.models[0].context_window, 312000);
    assert_eq!(first.models[0].max_tokens, 3000);
    assert_eq!(first.models[0].native_web_search, None);
    assert_eq!(first.models[0].fast_mode_allowed, None);
    assert_eq!(first.models[0].available_for_subagents, None);
    assert_eq!(first.models[1].context_window, 64000);
    assert_eq!(first.models[1].max_tokens, 8000);
    assert_eq!(stored(&db, "magpie").0, raw);
    sync_visible_routes(&db);
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.models[0].context_window, 111000);
    assert_eq!(restored.models[1].max_tokens, 4000);
}

#[test]
fn an_explicit_edit_does_not_persist_an_intermediate_selection() {
    let (_dir, db, secrets) = test_context();
    let original = json!({"models":[{"id":"old"}], "other":17});
    seed(&db, "magpie", original.clone());
    let rejected = serde_json::from_value(json!({
        "id":"magpie", "models":[{"id":"new", "alias":"x".repeat(MAX_MODEL_ALIAS_CHARS + 1)}]
    }))
    .unwrap();
    assert!(update_provider(&db, &secrets, rejected).is_err());
    assert_eq!(stored(&db, "magpie").0, original);
    let edit = serde_json::from_value(json!({"id":"magpie", "models":[{"id":"new"}]})).unwrap();
    let before = db.conn().total_changes();
    update_provider(&db, &secrets, edit).unwrap();
    assert_eq!(db.conn().total_changes(), before + 1);
    sync_visible_routes(&db);
    let restored = get_provider(&db, &secrets, "magpie").unwrap().unwrap();
    assert_eq!(restored.default_model_id.as_deref(), Some("new"));
}

#[test]
fn magpie_reports_follow_exact_user_rows_without_replacing_their_settings() {
    let (_dir, db, _secrets) = test_context();
    let mut user = Vec::new();
    for provider in ["magpie", "custom"] {
        seed(&db, provider, json!({"models":[{"id":"any/shared"}]}));
        for id in ["any/shared", "Any/shared", "auto/shared"] {
            db.conn()
                .execute(
                    "INSERT INTO models (provider_id, model_id, display_name, source,
                     capabilities_json, context_window, updated_at)
                     VALUES (?1, ?2, 'Personal label', 'user', '[\"tools\"]', 64000, 1)",
                    params![provider, id],
                )
                .unwrap();
        }
        user.push(list_models(&db, Some(provider)).unwrap());
    }
    let answer = |id: &str, report: Option<u32>| {
        [DiscoveredModelInput {
            model_id: id.into(),
            display_name: "Gateway label".into(),
            capabilities: vec!["vision".into()],
            context_window: Some(999_000),
            reported_context_window: report,
        }]
    };
    let exact = answer("any/shared", Some(312_000));
    cache_discovered_models(&db, "custom", &exact, true).unwrap();
    assert_eq!(list_models(&db, Some("custom")).unwrap(), user[1]);
    assert_eq!(
        cache_discovered_models(&db, "magpie", &exact, true).unwrap(),
        1
    );
    sync_visible_routes(&db);
    let mut expected = user.remove(0);
    let row = |id: &str| {
        expected
            .iter()
            .position(|item| item.model_id == id)
            .unwrap()
    };
    let selected = row("any/shared");
    let other = row("auto/shared");
    expected[selected].discovery_state = Some("published".into());
    expected[selected].reported_context_window = Some(312_000);
    let read = || list_models(&db, Some("magpie")).unwrap();
    assert_eq!(read(), expected);

    let page = answer("auto/shared", None);
    cache_discovered_models(&db, "magpie", &page, false).unwrap();
    expected[other].discovery_state = Some("published".into());
    assert_eq!(read(), expected);
    cache_discovered_models(&db, "magpie", &page, true).unwrap();
    expected[selected].discovery_state = Some("unlisted".into());
    expected[selected].reported_context_window = None;
    assert_eq!(read(), expected);
    cache_discovered_models(&db, "magpie", &answer("any/shared", None), false).unwrap();
    expected[selected].discovery_state = Some("published".into());
    assert_eq!(read(), expected);
}
