use super::fork_search::Index;
use super::*;
use std::collections::HashMap;
use std::path::Path;
use transcripts::fork::{Source, StagedFile, Writer};

const DISPLAY_MESSAGES: usize = 100;
const DISPLAY_CHARS: usize = 64 * 1024;

fn remap_call_id(value: Option<&mut Value>, tool_call_ids: &mut HashMap<String, String>) {
    if let Some(Value::String(id)) = value {
        if !id.is_empty() {
            let replacement = tool_call_ids
                .entry(id.clone())
                .or_insert_with(|| Uuid::new_v4().to_string());
            id.clone_from(replacement);
        }
    }
}

fn remap_record(
    record: &mut MessageRecord,
    message_ids: &HashMap<String, String>,
    tool_call_ids: &mut HashMap<String, String>,
) -> Result<()> {
    record.id = message_ids
        .get(&record.id)
        .cloned()
        .ok_or_else(|| anyhow!("fork message missing from snapshot"))?;
    if let Some(meta) = record.meta.as_mut().and_then(Value::as_object_mut) {
        for key in ["parentToolCallId", "nestedParentToolCallId"] {
            remap_call_id(meta.get_mut(key), tool_call_ids);
        }
        if let Some(system) = meta.get_mut("modelSystem").and_then(Value::as_object_mut) {
            for key in ["beforeMessageId", "afterMessageId"] {
                if let Some(new_id) = system
                    .get(key)
                    .and_then(Value::as_str)
                    .and_then(|id| message_ids.get(id))
                {
                    system.insert(key.into(), json!(new_id));
                } else {
                    system.remove(key);
                }
            }
        }
        if meta.is_empty() {
            record.meta = None;
        }
    }
    if let Some(blocks) = record.blocks.as_array_mut() {
        for block in blocks {
            let Some(object) = block.as_object_mut() else {
                continue;
            };
            for key in ["callId", "toolCallId"] {
                remap_call_id(object.get_mut(key), tool_call_ids);
            }
            // Review snapshots are owned by the source session's
            // workspace. Keep the copied diff evidence visible, but
            // prevent a fork from offering a rollback against a
            // snapshot it does not own.
            if object.get("type").and_then(Value::as_str) == Some("tool_call") {
                if let Some(review) = object
                    .get_mut("result")
                    .and_then(Value::as_object_mut)
                    .and_then(|result| result.get_mut("details"))
                    .and_then(Value::as_object_mut)
                    .and_then(|details| details.get_mut("review"))
                    .and_then(Value::as_object_mut)
                {
                    review.insert("reversible".into(), Value::Bool(false));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn clone_records_for_fork(
    records: Vec<MessageRecord>,
) -> (
    Vec<MessageRecord>,
    HashMap<String, String>,
    HashMap<String, String>,
) {
    let mut records = dedupe_records(records);
    let mut tool_call_ids = HashMap::new();
    let message_ids = records
        .iter()
        .map(|record| (record.id.clone(), Uuid::new_v4().to_string()))
        .collect();
    for record in &mut records {
        remap_record(record, &message_ids, &mut tool_call_ids).unwrap();
    }
    (records, message_ids, tool_call_ids)
}

fn settled_reply(record: &MessageRecord) -> bool {
    let meta = record.meta.as_ref();
    record.role == "assistant"
        && !record.is_error
        && matches!(
            meta.and_then(|value| value.get("status"))
                .and_then(Value::as_str),
            None | Some("complete")
        )
        && meta
            .and_then(|value| value.get("error"))
            .is_none_or(Value::is_null)
}

fn prefix_is_settled(db: &Database, source_id: &str, message_id: &str) -> Result<bool> {
    let settled_prefix: bool = db.conn().query_row(
        "SELECT EXISTS (
            SELECT 1 FROM messages anchor
            WHERE anchor.session_id = ?1 AND anchor.id = ?2
            AND NOT EXISTS (
                SELECT 1 FROM messages m JOIN turns t ON t.id = m.turn_id
                WHERE m.session_id = ?1 AND t.status = 'running'
                  AND m.seq <= anchor.seq
            )
         )",
        params![source_id, message_id],
        |row| row.get(0),
    )?;
    Ok(settled_prefix)
}

pub(crate) fn rejection(
    db: &Database,
    source_id: &str,
    anchor: Option<&str>,
) -> Result<Option<ForkSessionResult>> {
    if !session_exists(db, source_id)? {
        return Ok(Some(ForkSessionResult::NotFound));
    }
    if anchor.is_none() && session_has_running_turn(db, source_id)? {
        return Ok(Some(ForkSessionResult::Busy));
    }
    Ok(None)
}

pub(crate) struct PreparedFork {
    source_id: String,
    snapshot: Source,
    anchor: Option<String>,
    anchor_settled: bool,
    id: String,
    now: i64,
    transcript: StagedFile,
    files: fork_files::ForkFiles,
    visualization_files: fork_files::ForkFiles,
    index: Index,
    display_window: bool,
    messages: Vec<UiMessage>,
    compactions: Vec<CompactionRecord>,
}

pub(crate) fn prepare(
    data_dir: &Path,
    source_id: &str,
    anchor: Option<&str>,
    display_window: bool,
) -> Result<Option<PreparedFork>> {
    let Some(mut snapshot) = Source::open(data_dir, source_id, anchor)? else {
        return Ok(None);
    };
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let mut writer = Writer::create(data_dir, &id, &ms_to_ts(now))?;
    let mut pasted = fork_files::pasted_inputs(data_dir, source_id, &id)?;
    let mut visualizations = fork_files::visualization_inputs(data_dir, source_id, &id)?;
    let message_ids = snapshot
        .ids()
        .map(|old_id| (old_id.to_owned(), Uuid::new_v4().to_string()))
        .collect::<HashMap<_, _>>();
    let mut tool_call_ids = HashMap::new();
    let mut index = Index::new(message_ids.len());
    let start = if display_window {
        message_ids.len().saturating_sub(DISPLAY_MESSAGES)
    } else {
        0
    };
    let mut messages = Vec::with_capacity(message_ids.len() - start);
    let mut anchor_settled = None;
    snapshot.messages(|mut record| {
        if anchor == Some(record.id.as_str()) {
            anchor_settled = Some(settled_reply(&record));
        }
        remap_record(&mut record, &message_ids, &mut tool_call_ids)?;
        pasted.apply(std::slice::from_mut(&mut record), &mut [])?;
        visualizations.apply(source_id, std::slice::from_mut(&mut record), &mut [])?;
        writer.message(&record)?;
        index.push(&record);
        if index.len() > start {
            messages.push(if display_window {
                record_to_ui_for_display(record, DISPLAY_CHARS)
            } else {
                record_to_ui(record)
            });
        }
        Ok(())
    })?;
    if anchor.is_some() && anchor_settled.is_none() {
        return Ok(None);
    }
    let mut compactions = Vec::new();
    snapshot.checkpoints(|record| {
        let Some(mut record) = clone_compaction_for_fork(record, &message_ids, &tool_call_ids)
        else {
            return Ok(());
        };
        pasted.apply(&mut [], std::slice::from_mut(&mut record))?;
        visualizations.apply(source_id, &mut [], std::slice::from_mut(&mut record))?;
        writer.checkpoint(&record)?;
        if display_window {
            display_preview::bound_checkpoint(&mut record);
        }
        compactions.push(record);
        Ok(())
    })?;
    Ok(Some(PreparedFork {
        source_id: source_id.to_owned(),
        snapshot,
        anchor: anchor.map(str::to_owned),
        anchor_settled: anchor_settled.unwrap_or(false),
        id,
        now,
        transcript: writer.finish()?,
        files: pasted.finish(),
        visualization_files: visualizations.finish(),
        index,
        display_window,
        messages,
        compactions,
    }))
}

impl PreparedFork {
    pub(crate) fn pending_search(&self) -> bool {
        self.index.deferred()
    }

    pub(crate) fn publish(self, db: &Database, title: Option<&str>) -> Result<ForkSessionResult> {
        let Self {
            source_id,
            snapshot,
            anchor,
            anchor_settled,
            id,
            now,
            transcript,
            files,
            visualization_files,
            index,
            display_window,
            messages,
            compactions,
        } = self;
        let source_id = source_id.as_str();
        let Some(source) = session_summary(db, source_id)? else {
            return Ok(ForkSessionResult::NotFound);
        };
        if !snapshot.is_current(db.data_dir(), source_id, anchor.is_some())? {
            return Ok(ForkSessionResult::Busy);
        }
        if session_has_running_turn(db, source_id)? {
            let Some(anchor) = anchor.as_deref() else {
                return Ok(ForkSessionResult::Busy);
            };
            if !anchor_settled || !prefix_is_settled(db, source_id, anchor)? {
                return Ok(ForkSessionResult::Busy);
            }
        }
        let count = index.len() as i64;
        let created_at = ms_to_ts(now);
        let requested_title = title.map(str::trim).filter(|value| !value.is_empty());
        let title = requested_title
            .map(|value| value.chars().take(100).collect::<String>())
            .unwrap_or_else(|| format!("{} (branch)", source.title));
        transcript.publish(db.data_dir(), &id)?;
        let indexed = (|| -> Result<()> {
            let tx = db.conn().unchecked_transaction()?;
            let inserted = tx
                .prepare_cached(
                    "INSERT INTO sessions (
                        id, title, project_id, provider_id, model_id, mode, thinking_level,
                        permission_mode, fast_mode, mode_snapshot_hash, source, pinned, last_seq,
                        created_at, updated_at, epoch, base_mode,
                        expert_plugin_id, expert_id, expert_bound_version, task_kind
                     )
                     SELECT ?1, ?2, project_id, provider_id, model_id, base_mode, thinking_level,
                            permission_mode, fast_mode, mode_snapshot_hash, NULL, 0, ?3, ?4, ?4,
                            2, base_mode, expert_plugin_id, expert_id, expert_bound_version, 'none'
                     FROM sessions WHERE id = ?5",
                )?
                .execute(params![id, title, count, now, source_id])?;
            if inserted == 0 {
                return Err(anyhow!("session not found: {source_id}"));
            }
            index.insert(db, &id)?;
            tx.commit()?;
            Ok(())
        })();
        if let Err(error) = indexed {
            transcripts::remove_session_files(db.data_dir(), &id);
            return Err(error);
        }
        if let Err(error) = crate::session_experts::fork_session_state(db, source_id, &id) {
            let _ = delete_session(db, &id);
            return Err(error);
        }
        files.commit();
        visualization_files.commit();
        let base_mode = source.base_mode.clone().unwrap_or_else(|| {
            crate::session_experts::normalize_base_mode(Some(&source.mode)).to_string()
        });
        let summary = SessionSummary {
            id,
            title,
            message_count: count,
            project_path: source.project_path,
            model_id: source.model_id,
            provider_id: source.provider_id,
            mode: base_mode.clone(),
            thinking_level: source.thinking_level,
            permission_mode: source.permission_mode,
            fast_mode: source.fast_mode,
            updated_at: created_at.clone(),
            created_at,
            scheduled_run: false,
            worktree: None,
            epoch: Some(2),
            base_mode: Some(base_mode),
            expert: source.expert,
            task: Some(crate::session_experts::SessionTaskSlot::None),
        };
        let end = count as usize;
        let start = end - messages.len();
        Ok(ForkSessionResult::Created(Box::new(SessionDetail {
            summary,
            plan_history: Vec::new(),
            navigation_parent: None,
            message_start: display_window.then_some(start as i64),
            message_end: display_window.then_some(end as i64),
            has_more_after: display_window.then_some(false),
            has_more_before: display_window.then_some(start > 0),
            messages,
            compaction: compactions.last().cloned(),
            compactions,
        })))
    }
}
