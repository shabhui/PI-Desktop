use super::index_row::IndexRow;
use super::{record_index_text, Database, MessageRecord};
use crate::db::SESSION_FORK_SEARCH as PENDING;
use crate::state::AppState;
use crate::transcripts::fork::Source;
use anyhow::Result;
use rusqlite::params;
use serde_json::json;
use std::sync::Arc;
use tokio::sync::{Mutex, Semaphore};

#[cfg(test)]
mod tests;

const INLINE_BYTES: usize = 256 * 1024;
const BATCH_BYTES: usize = 96 * 1024;
const BATCH_ROWS: usize = 128;
static INDEXER: Semaphore = Semaphore::const_new(1);

pub(super) struct Index {
    rows: Vec<(IndexRow, Option<String>)>,
    remaining: usize,
    deferred: bool,
}

impl Index {
    pub(super) fn new(count: usize) -> Self {
        Self {
            rows: Vec::with_capacity(count),
            remaining: INLINE_BYTES,
            deferred: false,
        }
    }

    pub(super) fn len(&self) -> usize {
        self.rows.len()
    }

    pub(super) fn deferred(&self) -> bool {
        self.deferred
    }

    pub(super) fn push(&mut self, record: &MessageRecord) {
        let text = record_index_text(record).filter(|text| {
            if text.len() > self.remaining {
                self.deferred = true;
                return false;
            }
            self.remaining -= text.len();
            true
        });
        self.rows.push((IndexRow::new(record), text));
    }

    pub(super) fn insert(self, db: &Database, id: &str) -> Result<()> {
        if self.deferred {
            db.kv_set(PENDING, id, &json!(self.rows.len()))?;
        }
        for (seq, (row, text)) in self.rows.into_iter().enumerate() {
            row.insert(db.conn(), id, seq as i64, None, text.as_deref())?;
        }
        Ok(())
    }
}

struct Backfill {
    source: Source,
    missing: Vec<(i64, String)>,
}

fn missing_rows(db: &Database, id: &str) -> Result<Vec<(i64, String)>> {
    let Some(end) = db.kv_get(PENDING, id)?.and_then(|value| value.as_i64()) else {
        return Ok(Vec::new());
    };
    let mut query = db.conn().prepare_cached(
        "SELECT seq, id FROM messages WHERE session_id=?1 AND seq < ?2
         AND text IS NULL AND turn_id IS NULL AND role != 'tool' ORDER BY seq",
    )?;
    let rows = query.query_map(params![id, end], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

impl Backfill {
    fn open(state: &Mutex<AppState>, id: &str) -> Result<Option<Self>> {
        let (data_dir, missing) = {
            let current = state.blocking_lock();
            let missing = missing_rows(&current.db, id)?;
            if missing.is_empty() {
                current.db.kv_delete(PENDING, id)?;
                return Ok(None);
            }
            (current.db.data_dir().to_owned(), missing)
        };
        let source = Source::open(&data_dir, id, None)?
            .ok_or_else(|| anyhow::anyhow!("missing fork transcript"))?;
        Ok(Some(Self { source, missing }))
    }

    fn step(&mut self, state: &Mutex<AppState>, id: &str) -> Result<()> {
        let mut updates = Vec::new();
        let mut bytes = 0;
        for _ in 0..BATCH_ROWS {
            let Some((seq, expected)) = self.missing.pop() else {
                break;
            };
            let Some(record) = self.source.message_at(usize::try_from(seq)?)? else {
                anyhow::bail!("fork index position changed");
            };
            anyhow::ensure!(record.id == expected, "fork index message changed");
            if let Some(text) = record_index_text(&record) {
                bytes += text.len();
                updates.push((seq, expected, text));
                if bytes >= BATCH_BYTES {
                    break;
                }
            }
        }
        let current = state.blocking_lock();
        let db = &current.db;
        if db.kv_get(PENDING, id)?.is_none() {
            self.missing.clear();
            return Ok(());
        }
        anyhow::ensure!(
            self.source.is_current(db.data_dir(), id, true)?,
            "fork changed during search indexing"
        );
        let transaction = db.conn().unchecked_transaction()?;
        {
            let mut update = transaction.prepare_cached(
                "UPDATE messages SET text=?4 WHERE session_id=?1 AND seq=?2 AND id=?3
                 AND text IS NULL AND turn_id IS NULL",
            )?;
            for (seq, message_id, text) in updates {
                update.execute(params![id, seq, message_id, text])?;
            }
        }
        if self.missing.is_empty() {
            db.kv_delete(PENDING, id)?;
        }
        transaction.commit()?;
        Ok(())
    }
}

async fn drain(state: &Arc<Mutex<AppState>>, id: &str) -> Result<()> {
    let owner = state.clone();
    let key = id.to_owned();
    let Some(mut work) =
        tokio::task::spawn_blocking(move || Backfill::open(&owner, &key)).await??
    else {
        return Ok(());
    };
    while !work.missing.is_empty() {
        let owner = state.clone();
        let key = id.to_owned();
        work = tokio::task::spawn_blocking(move || -> Result<Backfill> {
            work.step(&owner, &key)?;
            Ok(work)
        })
        .await??;
        tokio::task::yield_now().await;
    }
    Ok(())
}

pub(crate) fn schedule(state: &Arc<Mutex<AppState>>, id: String) {
    let state = state.clone();
    tokio::spawn(async move {
        let Ok(_permit) = INDEXER.acquire().await else {
            return;
        };
        if drain(&state, &id).await.is_err() {
            if let Err(error) = drain(&state, &id).await {
                tracing::warn!(%error, "deferred branch search will resume on restart");
            }
        }
    });
}

fn pending(db: &Database) -> Result<Vec<String>> {
    let mut query = db.conn().prepare_cached("SELECT key FROM kv WHERE ns=?1")?;
    let rows = query.query_map([PENDING], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub(crate) async fn resume(state: Arc<Mutex<AppState>>) {
    let sessions = pending(&state.lock().await.db);
    match sessions {
        Ok(sessions) => {
            for id in sessions {
                schedule(&state, id);
            }
        }
        Err(error) => tracing::warn!(%error, "could not list pending branch search indexes"),
    }
}
