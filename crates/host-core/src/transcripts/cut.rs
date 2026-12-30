//! Suffix cuts that keep the retained prefix byte for byte.
//!
//! Regenerating an answer discards the last few lines, so its cost must not
//! grow with the history in front of them. A transcript whose prefix cannot
//! stand on its own yields no plan; the caller then rewrites it in full.
use std::collections::hash_map::{Entry, HashMap};

use super::restore::{check_generation, PageRead};
use super::*;

/// The first discarded message, or the number of messages to keep.
#[derive(Clone, Copy)]
pub(crate) enum CutAt<'a> {
    Message(&'a str),
    PendingPrompt(&'a str),
    Count(usize),
}

pub(crate) struct SuffixCut {
    /// Every message id in canonical order; the first `kept` survive.
    pub ids: Vec<String>,
    pub kept: usize,
    pub pending: Vec<MessageRecord>,
    prefix: TranscriptLayout,
    staged: Option<tempfile::TempDir>,
    end: u64,
    /// Checkpoints stored behind the cut whose anchors are in front of it.
    checkpoints: Vec<CompactionRecord>,
}

impl SuffixCut {
    pub(crate) fn large_prefix(&self) -> bool {
        self.end >= 4 * 1024 * 1024
    }

    pub(crate) fn stage(&mut self, data_dir: &Path, session_id: &str) -> Result<()> {
        let path = transcript_path(data_dir, session_id)?;
        let stage = tempfile::Builder::new()
            .prefix(".cut-")
            .tempdir_in(base_dir(data_dir))?;
        let tmp = stage.path().join("prefix");
        fs::copy(&path, &tmp).with_context(|| format!("copy {}", path.display()))?;
        {
            let mut file = OpenOptions::new().write(true).open(&tmp)?;
            file.set_len(self.end)?;
            anyhow::ensure!(
                ends_with_newline(&tmp)?,
                "transcript cut is not on a line boundary"
            );
            file.seek(SeekFrom::End(0))?;
            for record in &self.checkpoints {
                let line = tagged("compaction", record)?;
                self.prefix.compaction_offsets.push(self.prefix.file_len);
                file.write_all(line.as_bytes())?;
                file.write_all(b"\n")?;
                self.prefix.file_len += line.len() as u64 + 1;
            }
            file.sync_data()?;
        }
        self.staged = Some(stage);
        Ok(())
    }
}

impl CompactionRecord {
    /// Whether both anchors are among the messages `position` knows, in order.
    pub(crate) fn anchored_in(&self, position: impl Fn(&str) -> Option<usize>) -> bool {
        let Some(through) = position(&self.through_message_id) else {
            return false;
        };
        self.first_kept_message_id
            .as_ref()
            .is_none_or(|id| position(id).is_some_and(|index| index <= through))
    }
}

/// An unreadable record leaves the outcome to the full rewrite. Only a stale
/// layout is reported, so that `with_layout_recovery` can rebuild and retry.
fn readable<T>(record: Result<Option<T>>) -> Result<Option<T>> {
    match record {
        Err(error) if !error.is::<layout::InvalidLayoutBoundary>() => {
            tracing::warn!(%error, "transcript record needs a full rewrite");
            Ok(None)
        }
        record => record,
    }
}

/// Locate the cut without decoding the messages in front of it.
pub(crate) fn plan(
    data_dir: &Path,
    session_id: &str,
    session_created_at: &str,
    at: CutAt,
) -> Result<Option<SuffixCut>> {
    let path = transcript_path(data_dir, session_id)?;
    // The gate every append passes: the kept bytes are verified or converted.
    let header = header_line(session_id, session_created_at)?;
    if binary_migration::prepare(&path, Some(&header))? {
        layout::invalidate(data_dir, session_id);
    }
    layout::with_layout_recovery(data_dir, session_id, |layout| {
        // A review state amends an earlier line, which only a rewrite can fold.
        if layout.message_offsets.is_empty()
            || (!matches!(at, CutAt::PendingPrompt(_))
                && !layout.tool_review_state_offsets.is_empty())
        {
            return Ok(None);
        }
        // Each id with its first line, which orders it, and its last, which
        // carries its content.
        let mut rows: Vec<(&str, usize, usize)> = Vec::new();
        let mut by_id: HashMap<&str, usize> = HashMap::new();
        for (position, id) in layout.message_ids.iter().enumerate() {
            let Some(id) = id.as_deref() else {
                return Ok(None);
            };
            match by_id.entry(id) {
                Entry::Occupied(row) => rows[*row.get()].2 = position,
                Entry::Vacant(row) => {
                    row.insert(rows.len());
                    rows.push((id, position, position));
                }
            }
        }
        let kept = match at {
            CutAt::Count(count) => count.min(rows.len()),
            CutAt::Message(id) | CutAt::PendingPrompt(id) => match by_id.get(id) {
                Some(&row) => row,
                None => return Ok(None),
            },
        };
        let cut = rows.get(kept).map_or(layout.message_count(), |row| row.1);
        if rows[..kept].iter().any(|row| row.2 >= cut) {
            return Ok(None);
        }
        let end = *layout.message_offsets.get(cut).unwrap_or(&layout.file_len);
        if layout
            .tool_review_state_offsets
            .last()
            .is_some_and(|&offset| offset >= end)
        {
            return Ok(None);
        }

        let reader = File::open(&path)?;
        check_generation(&reader, &path, layout)?;
        let mut read = PageRead {
            reader,
            bytes_read: 0,
        };
        let mut pending = Vec::new();
        if matches!(at, CutAt::PendingPrompt(_)) {
            if rows.len() - kept > 16 {
                return Ok(None);
            }
            for row in &rows[kept..] {
                let Some(record) = readable(read.message(layout, row.2))? else {
                    return Ok(None);
                };
                pending.push(record);
            }
        } else if let Some(row) = rows.get(kept) {
            let editable = readable(read.message(layout, row.2))?.is_some_and(|record| {
                record
                    .meta
                    .is_none_or(|meta| meta.get("sessionMessage").is_none())
            });
            if !editable {
                return Ok(None);
            }
        }
        let position = |id: &str| by_id.get(id).copied().filter(|&row| row < kept);
        let mut checkpoints = Vec::new();
        for &offset in &layout.compaction_offsets {
            let record = readable(read.record::<CompactionRecord>(layout, offset, "compaction"))?;
            let Some(record) = record else {
                return Ok(None);
            };
            match (offset < end, record.anchored_in(position)) {
                (true, false) => return Ok(None),
                (false, true) => checkpoints.push(record),
                _ => {}
            }
        }
        let mut prefix = TranscriptLayout::default();
        prefix
            .message_offsets
            .extend_from_slice(&layout.message_offsets[..cut]);
        prefix
            .message_ids
            .extend_from_slice(&layout.message_ids[..cut]);
        prefix.compaction_offsets.extend(
            layout
                .compaction_offsets
                .iter()
                .copied()
                .take_while(|&offset| offset < end),
        );
        prefix
            .tool_review_state_offsets
            .clone_from(&layout.tool_review_state_offsets);
        prefix.file_len = end;
        Ok(Some(SuffixCut {
            ids: rows.iter().map(|row| row.0.to_owned()).collect(),
            kept,
            pending,
            prefix,
            staged: None,
            end,
            checkpoints,
        }))
    })
}

/// Atomically replace the transcript with its planned prefix.
///
/// The live file is never shortened in place: readers outside the Host state
/// lock keep the generation they opened, and a crash leaves one whole file.
/// `fs::copy` shares blocks where the filesystem supports it.
pub(crate) fn commit(data_dir: &Path, session_id: &str, mut cut: SuffixCut) -> Result<()> {
    let path = transcript_path(data_dir, session_id)?;
    if cut.staged.is_none() {
        cut.stage(data_dir, session_id)?;
    }
    let stage = cut.staged.as_ref().context("missing prepared transcript")?;
    swap_into_place(&stage.path().join("prefix"), &path)?;
    layout::invalidate(data_dir, session_id);
    binary_integrity::invalidate(&path);
    // `plan` verified the prefix and `tagged` encoded the rest. Losing this
    // proof only costs the next append a scan, so it cannot fail the cut.
    if let Err(error) = layout::install_written_layout(data_dir, session_id, cut.prefix) {
        tracing::warn!(%error, "could not carry the storage proof across a cut");
    }
    Ok(())
}
