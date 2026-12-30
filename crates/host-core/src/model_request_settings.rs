use serde_json::{Map, Value};

const EFFORT: &str = "compactionThinkingLevel";
const TIMEOUT: &str = "streamIdleTimeoutSeconds";

fn valid_effort(value: &Value) -> bool {
    value.as_str().is_some_and(|level| {
        level == "auto" || (level != "omit" && crate::sessions::is_valid_thinking_level(level))
    })
}

fn valid_timeout(value: &Value) -> bool {
    matches!(value.as_u64(), Some(0 | 30..=3600))
}

pub(crate) fn invalid_field(settings: &Map<String, Value>) -> Option<&'static str> {
    if !crate::provider_retry::valid(settings) {
        return Some("providerRetryRules");
    }
    if settings
        .get(EFFORT)
        .is_some_and(|value| !valid_effort(value))
    {
        return Some(EFFORT);
    }
    if settings
        .get(TIMEOUT)
        .is_some_and(|value| !valid_timeout(value))
    {
        return Some(TIMEOUT);
    }
    None
}

pub(crate) fn normalize(settings: &mut Map<String, Value>) {
    if settings
        .get(EFFORT)
        .is_some_and(|value| !valid_effort(value))
    {
        settings.remove(EFFORT);
    }
    if settings
        .get(TIMEOUT)
        .is_some_and(|value| !valid_timeout(value))
    {
        settings.remove(TIMEOUT);
    }
}
