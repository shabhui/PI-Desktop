//! Shared work limits for one search, including fallbacks and edit snapshots.
use super::{glob_matches, ignore_rules};
use ignore::WalkBuilder;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::watch;

const MAX_SEARCH_MS: u64 = 5_000;
pub(super) const WALK_LIMIT: usize = super::SEARCH_WALK_LIMIT;
const MAX_SCAN_BYTES: u64 = 256 * 1024 * 1024;

pub(super) struct SearchBudget {
    pub deadline: Instant,
    pub cancellation: watch::Receiver<()>,
    remaining: u64,
    pub incomplete: bool,
    pub skipped: usize,
}

impl SearchBudget {
    pub fn new(cancellation: watch::Receiver<()>, timeout_ms: Option<u64>) -> Self {
        let ms = timeout_ms.unwrap_or(MAX_SEARCH_MS).min(MAX_SEARCH_MS);
        Self {
            deadline: Instant::now() + Duration::from_millis(ms),
            cancellation,
            remaining: MAX_SCAN_BYTES,
            incomplete: false,
            skipped: 0,
        }
    }

    pub fn scan_exhausted(&self) -> bool {
        self.remaining == 0
    }

    pub fn stopped(&self) -> bool {
        self.cancellation.has_changed().is_err() || Instant::now() >= self.deadline
    }

    pub fn finish(&self, mut out: Value) -> Result<Value, (String, String)> {
        if self.cancellation.has_changed().is_err() {
            return Err(("TOOL_ABORTED".into(), "Tool execution aborted".into()));
        }
        if self.skipped > 0 {
            out["truncated"] = json!(true);
            out["skippedEntries"] = json!(self.skipped);
            let note = out["notice"].as_str().unwrap_or_default();
            out["notice"] = json!(format!(
                "Search incomplete. {} entries could not be read. {note}",
                self.skipped
            )
            .trim());
        }
        if self.incomplete {
            out["truncated"] = json!(true);
            let note = out["notice"].as_str().unwrap_or_default();
            out["notice"] = json!(format!(
                "Search incomplete. Narrow the path or pattern to continue. {note}"
            )
            .trim());
        }
        Ok(out)
    }
}

/// Check between buffer fills, including inside a single very long line.
pub(super) struct SearchReader<'a>(pub File, pub &'a mut SearchBudget);

impl Read for SearchReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.1.stopped() || self.1.remaining == 0 {
            self.1.incomplete = true;
            return Err(io::ErrorKind::TimedOut.into());
        }
        let len = buffer.len().min(self.1.remaining as usize);
        let n = self.0.read(&mut buffer[..len])?;
        self.1.remaining -= n as u64;
        Ok(n)
    }
}

pub(super) fn candidate_files(
    root: &Path,
    ignore_root: &Path,
    scoped: bool,
    include: Option<&globset::GlobSet>,
    prefix: Option<PathBuf>,
    max_files: usize,
    budget: &mut SearchBudget,
) -> (Vec<PathBuf>, bool) {
    if budget.stopped() {
        budget.incomplete = true;
        return (vec![], true);
    }
    if root.is_file() {
        let relative = root.file_name().map(Path::new).unwrap_or(root);
        if ignore_rules::is_sensitive_path(root)
            || include.is_some_and(|set| !glob_matches(set, relative))
        {
            return (vec![], false);
        }
        return (vec![root.to_path_buf()], false);
    }
    let mut walker = WalkBuilder::new(root);
    walker.hidden(false).git_ignore(true);
    if scoped {
        walker.parents(false);
    }
    ignore_rules::configure_walker(&mut walker, ignore_root, scoped, prefix);
    let mut candidates = Vec::new();
    for (visited, item) in walker.build().enumerate() {
        if visited >= WALK_LIMIT || budget.stopped() {
            budget.incomplete = true;
            break;
        }
        let Ok(entry) = item else {
            budget.skipped += 1;
            continue;
        };
        let path = entry.path();
        let Some(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_file() && !(kind.is_symlink() && path.is_file()) {
            continue;
        }
        let relative = path.strip_prefix(root).unwrap_or(path);
        if include.is_some_and(|set| !glob_matches(set, relative)) {
            continue;
        }
        if candidates.len() >= max_files {
            budget.incomplete = true;
            break;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        candidates.push((path.to_path_buf(), mtime));
    }
    candidates.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (
        candidates.into_iter().map(|(path, _)| path).collect(),
        budget.incomplete,
    )
}
