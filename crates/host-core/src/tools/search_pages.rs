//! Streaming directory pages. Offsets refer to the same unchanged traversal.
use super::{
    build_glob_set, glob_matches, ignore_rules, tool_path_formatter, SearchBudget, ToolRoot,
    BUDGET_SEARCH,
};
use crate::file_resources::listings::{ListingSession, Walk};
use ignore::WalkBuilder;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, (String, String)>;

#[cfg(test)]
thread_local! {
    pub(super) static REPLAYED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static EXPIRE_AT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

fn invalid(reason: &str) -> (String, String) {
    ("INVALID_ARGUMENT".into(), reason.into())
}

fn number(args: &Value, key: &str, fallback: usize) -> Result<usize> {
    match args.get(key) {
        None => Ok(fallback),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| invalid(&format!("{key} must be a non-negative integer"))),
    }
}

pub(super) struct Directory<'a> {
    pub root: &'a Path,
    pub workspace: &'a Path,
    pub kind: ToolRoot,
    pub scoped: bool,
}

impl Directory<'_> {
    fn walker(&self, prefix: Option<PathBuf>) -> WalkBuilder {
        let mut walk = WalkBuilder::new(self.root);
        walk.hidden(false).git_ignore(true).parents(!self.scoped);
        let ignore_root = if self.kind == ToolRoot::Workspace {
            self.workspace
        } else {
            self.root
        };
        ignore_rules::configure_walker(&mut walk, ignore_root, self.scoped, prefix);
        walk
    }

    fn formatter(&self) -> impl Fn(&Path, bool) -> String + '_ {
        let display = tool_path_formatter(self.kind, self.workspace);
        move |path, directory| {
            let mut shown = display(path);
            if directory {
                shown.push('/');
            }
            shown
        }
    }

    pub fn lookup(&self, name: &str) -> Result<Value> {
        if matches!(name, "" | "." | "..")
            || name.contains(['/', '\\', ':', '\0'])
            || name.ends_with(['.', ' '])
        {
            return Err(invalid(
                "exact needs one literal child name. Put the parent directory in path.",
            ));
        }
        let path = self.root.join(name);
        let mut matches = Vec::new();
        if !ignore_rules::is_sensitive_path(&path) {
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() || meta.is_dir() => {
                    matches.push(self.formatter()(&path, meta.is_dir()))
                }
                Ok(_) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(("TOOL_FAILED".into(), e.to_string())),
            }
        }
        Ok(json!({"matches": matches, "count":matches.len(), "truncated":false}))
    }

    pub fn list(
        &self,
        pattern: &str,
        args: &Value,
        limit: usize,
        session: Option<ListingSession<'_>>,
        budget: &mut SearchBudget,
    ) -> Result<Value> {
        let filter = build_glob_set(pattern)?;
        let offset = number(args, "offset", 0)?;
        let display = self.formatter();
        let mut matches = Vec::new();
        let mut bytes = 0;
        let mut next = None;
        let mut incomplete = false;
        let position = session
            .filter(|_| self.scoped && self.kind == ToolRoot::Workspace && !budget.stopped())
            .and_then(|s| s.position(self.root));
        // Offsets count walker entries before applying the pattern and result limit.
        let mut walk = position
            .as_ref()
            .and_then(|p| p.take(offset))
            .unwrap_or_else(|| {
                let mut walker = self.walker(None);
                walker.max_depth(Some(1));
                Walk::ignored(walker.build())
            });
        while let Some((index, item)) = walk.peek() {
            #[cfg(test)]
            if EXPIRE_AT.get() == Some(index) {
                EXPIRE_AT.set(None);
                budget.deadline = std::time::Instant::now();
            }
            if budget.stopped() || index.saturating_sub(offset) >= super::search::WALK_LIMIT {
                incomplete = true;
                next = (index > offset).then_some(index);
                break;
            }
            if index < offset {
                #[cfg(test)]
                REPLAYED.set(REPLAYED.get() + 1);
            } else {
                let entry = item
                    .as_ref()
                    .map_err(|error| ("TOOL_FAILED".into(), error.clone()))?;
                if (entry.file || entry.directory) && filter.is_match(Path::new(&entry.name)) {
                    let shown = display(&entry.path, entry.directory);
                    bytes += shown.len() + 8;
                    if matches.len() == limit || bytes > BUDGET_SEARCH.max_bytes {
                        next = Some(index);
                        break;
                    }
                    matches.push(shown);
                }
            }
            walk.next();
        }
        let truncated = incomplete || next.is_some();
        let mut out = json!({"matches":matches, "count":matches.len(), "truncated":truncated});
        if let Some(next) = next {
            out["nextOffset"] = json!(next);
            out["notice"] = if incomplete {
                json!("Listing incomplete. Pass nextOffset as offset to continue this listing.")
            } else {
                json!("Pass nextOffset as offset to continue this listing.")
            };
        } else if incomplete {
            out["notice"] = json!("Listing incomplete. Retry with the same offset to continue.");
        }
        // A cancelled request must not publish a cursor. For an expired seek,
        // key the pending entry by the caller's target, not the prefix scanned.
        let out = budget.finish(out)?;
        if let Some(position) = position.filter(|_| truncated) {
            position.save(next.unwrap_or(offset), walk);
        }
        Ok(out)
    }
}

/// A page advances in walker order, without statting or sorting candidates.
pub(super) struct ScanPage<'a> {
    walk: ignore::Walk,
    root: &'a Path,
    include: Option<&'a globset::GlobSet>,
    start: usize,
    start_line: usize,
    position: usize,
    left: usize,
    complete: bool,
}

impl<'a> ScanPage<'a> {
    pub fn new(
        directory: Directory<'a>,
        include: Option<&'a globset::GlobSet>,
        prefix: Option<PathBuf>,
        args: &Value,
    ) -> Result<Self> {
        let left = number(args, "scanLimit", 2000)?;
        if !(1..=super::GREP_MAX_CANDIDATE_FILES).contains(&left) {
            return Err(invalid("scanLimit must be between 1 and 20000"));
        }
        let start_line = number(args, "scanLine", 1)?;
        if start_line == 0 {
            return Err(invalid("scanLine must be a positive line number"));
        }
        let prefix = prefix.filter(|_| !directory.root.is_file());
        Ok(Self {
            walk: directory.walker(prefix).build(),
            root: directory.root,
            include,
            start: number(args, "scanOffset", 0)?,
            start_line,
            position: 0,
            left,
            complete: false,
        })
    }

    pub fn next(&mut self, budget: &mut SearchBudget) -> Option<PathBuf> {
        for item in &mut self.walk {
            if budget.stopped()
                || budget.scan_exhausted()
                || self.position.saturating_sub(self.start) >= super::search::WALK_LIMIT
            {
                budget.incomplete = true;
                return None;
            }
            if self.position < self.start {
                self.position += 1;
                continue;
            }
            let Ok(entry) = item else {
                budget.skipped += 1;
                self.position += 1;
                continue;
            };
            let path = entry.path();
            // A named file is itself the walker root, so include matches its basename.
            let relative = if path == self.root {
                if ignore_rules::is_sensitive_path(path) {
                    self.position += 1;
                    continue;
                }
                Path::new(entry.file_name())
            } else {
                path.strip_prefix(self.root).unwrap_or(path)
            };
            if !entry.file_type().is_some_and(|k| k.is_file())
                || self.include.is_some_and(|set| !glob_matches(set, relative))
            {
                self.position += 1;
                continue;
            }
            if self.left == 0 {
                return None;
            }
            self.left -= 1;
            self.position += 1;
            return Some(entry.into_path());
        }
        self.complete = true;
        None
    }

    pub fn first_line(&self) -> usize {
        if self.position == self.start + 1 {
            self.start_line
        } else {
            1
        }
    }

    pub fn annotate(&self, out: &mut Value, partial_line: Option<usize>) {
        if self.complete {
            return;
        }
        out["truncated"] = json!(true);
        let cursor = self
            .position
            .saturating_sub(usize::from(partial_line.is_some()));
        let line = partial_line.unwrap_or(1);
        let note = if cursor > self.start || (cursor == self.start && line > self.start_line) {
            out["nextScanOffset"] = json!(cursor);
            if line > 1 {
                out["nextScanLine"] = json!(line);
                "Pass nextScanOffset as scanOffset and nextScanLine as scanLine with the same filters."
            } else {
                "Pass nextScanOffset as scanOffset with the same filters. Omit scanLine."
            }
        } else {
            "Page incomplete. Narrow the path or pattern to continue."
        };
        let existing = out["notice"].as_str().unwrap_or_default();
        out["notice"] = json!(format!("{note} {existing}").trim());
    }
}
