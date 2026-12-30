use super::{record_is_streaming, rounds, ts_to_ms, MessageRecord};
use anyhow::Result;
use rusqlite::{params, Connection};

pub(super) struct IndexRow {
    id: String,
    role: String,
    tool_name: Option<String>,
    is_error: bool,
    created_at: i64,
    streaming: bool,
    user_round: bool,
}

impl IndexRow {
    pub(super) fn new(record: &MessageRecord) -> Self {
        Self {
            id: record.id.clone(),
            role: record.role.clone(),
            tool_name: record.tool_name.clone(),
            is_error: record.is_error,
            created_at: ts_to_ms(&record.created_at),
            streaming: record_is_streaming(record),
            user_round: rounds::is_user_round(record),
        }
    }

    pub(super) fn insert(
        &self,
        conn: &Connection,
        session_id: &str,
        seq: i64,
        turn_id: Option<&str>,
        text: Option<&str>,
    ) -> Result<()> {
        let mut stmt = conn.prepare_cached(
        "INSERT INTO messages (
            id, session_id, turn_id, seq, role, tool_name, is_error, text, created_at, streaming, user_round
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
    )?;
        stmt.execute(params![
            self.id,
            session_id,
            turn_id,
            seq,
            self.role,
            self.tool_name,
            self.is_error,
            text,
            self.created_at,
            self.streaming,
            self.user_round,
        ])?;
        Ok(())
    }
}

/// Insert one search/index row for a message whose content lives in the
/// transcript file.
pub(crate) fn insert_index_row(
    conn: &rusqlite::Connection,
    session_id: &str,
    seq: i64,
    turn_id: Option<&str>,
    record: &MessageRecord,
    text: Option<&str>,
) -> Result<()> {
    IndexRow::new(record).insert(conn, session_id, seq, turn_id, text)
}
