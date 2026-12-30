use super::restore::{check_generation, PageRead};
use super::*;
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::NamedTempFile;

pub(crate) struct Source {
    layout: Arc<TranscriptLayout>,
    reader: Option<PageRead>,
    reviews: HashMap<String, Vec<ToolReviewStateRecord>>,
    count: usize,
}

impl Source {
    pub(crate) fn open(
        data_dir: &Path,
        session_id: &str,
        anchor: Option<&str>,
    ) -> Result<Option<Self>> {
        let path = transcript_path(data_dir, session_id)?;
        binary_migration::validate_header(&path)?;
        let layout = layout::fork_layout(data_dir, session_id)?;
        let positions = layout.canonical_positions();
        let count = match anchor {
            Some(id) => match positions
                .iter()
                .position(|&position| layout.message_ids[position].as_deref() == Some(id))
            {
                Some(index) => index + 1,
                None => return Ok(None),
            },
            None => positions.len(),
        };
        let mut reviews = HashMap::<String, Vec<ToolReviewStateRecord>>::new();
        let reader = if layout.file_len == 0 {
            None
        } else {
            let file = File::open(&path)?;
            check_generation(&file, &path, &layout)?;
            let mut read = PageRead {
                reader: file,
                bytes_read: 0,
            };
            for &offset in &layout.tool_review_state_offsets {
                let (line, invalid) = read.line(&layout, offset, "tool_review_state")?;
                if let Some(state) = parse_tool_review_state(line.trim_end(), invalid)? {
                    reviews
                        .entry(state.message_id.clone())
                        .or_default()
                        .push(state);
                }
            }
            Some(read)
        };
        Ok(Some(Self {
            layout,
            reader,
            reviews,
            count,
        }))
    }

    pub(crate) fn ids(&self) -> impl Iterator<Item = &str> {
        self.layout.canonical_positions()[..self.count]
            .iter()
            .filter_map(|&position| self.layout.message_ids[position].as_deref())
    }

    pub(crate) fn message_at(&mut self, seq: usize) -> Result<Option<MessageRecord>> {
        let Some(position) = self.layout.canonical_positions()[..self.count].get(seq) else {
            return Ok(None);
        };
        let Some(reader) = self.reader.as_mut() else {
            return Ok(None);
        };
        reader.message(&self.layout, *position)
    }

    pub(crate) fn messages(
        &mut self,
        mut visit: impl FnMut(MessageRecord) -> Result<()>,
    ) -> Result<()> {
        for seq in 0..self.count {
            let Some(mut record) = self.message_at(seq)? else {
                continue;
            };
            if let Some(states) = self.reviews.get(&record.id) {
                apply_tool_review_states(std::slice::from_mut(&mut record), states);
            }
            visit(record)?;
        }
        Ok(())
    }

    pub(crate) fn checkpoints(
        &mut self,
        mut visit: impl FnMut(CompactionRecord) -> Result<()>,
    ) -> Result<()> {
        let Some(reader) = self.reader.as_mut() else {
            return Ok(());
        };
        for &offset in &self.layout.compaction_offsets {
            if let Some(record) = reader.record(&self.layout, offset, "compaction")? {
                visit(record)?;
            }
        }
        Ok(())
    }

    pub(crate) fn is_current(
        &self,
        data_dir: &Path,
        session_id: &str,
        allow_append: bool,
    ) -> Result<bool> {
        layout::fork_is_current(data_dir, session_id, &self.layout, allow_append)
    }
}

pub(crate) struct Writer {
    file: BufWriter<NamedTempFile>,
    layout: TranscriptLayout,
}

impl Writer {
    pub(crate) fn create(data_dir: &Path, id: &str, created_at: &str) -> Result<Self> {
        let parent = base_dir(data_dir);
        fs::create_dir_all(&parent)?;
        let mut writer = Self {
            file: BufWriter::new(NamedTempFile::new_in(parent)?),
            layout: TranscriptLayout::default(),
        };
        writer.line(header_line(id, created_at)?)?;
        Ok(writer)
    }

    fn line(&mut self, line: String) -> Result<()> {
        self.file.write_all(line.as_bytes())?;
        self.file.write_all(b"\n")?;
        self.layout.file_len += line.len() as u64 + 1;
        Ok(())
    }

    pub(crate) fn message(&mut self, record: &MessageRecord) -> Result<()> {
        self.layout.message_offsets.push(self.layout.file_len);
        self.layout.message_ids.push(Some(record.id.clone()));
        self.line(tagged("message", record)?)
    }

    pub(crate) fn checkpoint(&mut self, record: &CompactionRecord) -> Result<()> {
        self.layout.compaction_offsets.push(self.layout.file_len);
        self.line(tagged("compaction", record)?)
    }

    pub(crate) fn finish(mut self) -> Result<StagedFile> {
        self.file.flush()?;
        let file = self.file.into_inner().map_err(|error| error.into_error())?;
        file.as_file().sync_data()?;
        Ok(StagedFile {
            file,
            layout: self.layout,
        })
    }
}

pub(crate) struct StagedFile {
    file: NamedTempFile,
    layout: TranscriptLayout,
}

impl StagedFile {
    pub(crate) fn publish(self, data_dir: &Path, id: &str) -> Result<()> {
        let path = transcript_path(data_dir, id)?;
        drop(self.file.persist_noclobber(path)?);
        if let Err(error) = layout::install_written_layout(data_dir, id, self.layout) {
            tracing::warn!(%error, "fork layout could not be retained");
        }
        Ok(())
    }
}
