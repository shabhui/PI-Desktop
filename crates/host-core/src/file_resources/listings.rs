//! Short-lived, single-consumer positions for scoped workspace listings.
//! Never hold the cache lock across a walk or a filesystem probe.
use super::{file_id, FileId};
use crate::tools::ignore_rules;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::{DirEntry, OpenOptions, ReadDir};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime};
use tokio::time::Instant;

const CAPACITY: usize = 8;
const IDLE: Duration = Duration::from_secs(5);

#[derive(Debug)]
pub(crate) struct WalkEntry {
    pub path: PathBuf,
    pub name: OsString,
    pub file: bool,
    pub directory: bool,
}

impl WalkEntry {
    fn ignored(entry: ignore::DirEntry) -> Self {
        let kind = entry.file_type();
        Self {
            path: entry.path().to_owned(),
            name: entry.file_name().to_owned(),
            file: kind.is_some_and(|kind| kind.is_file()),
            directory: kind.is_some_and(|kind| kind.is_dir()),
        }
    }

    fn direct(entry: DirEntry) -> std::io::Result<Self> {
        let kind = entry.file_type()?;
        Ok(Self {
            path: entry.path(),
            name: entry.file_name(),
            file: kind.is_file(),
            directory: kind.is_dir(),
        })
    }
}

struct DirectWalk(ReadDir);

impl Iterator for DirectWalk {
    type Item = std::result::Result<WalkEntry, String>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let entry = match self.0.next()? {
                Ok(entry) => entry,
                Err(error) => return Some(Err(error.to_string())),
            };
            let entry = match WalkEntry::direct(entry) {
                Ok(entry) => entry,
                Err(error) => return Some(Err(error.to_string())),
            };
            let git_objects = entry.directory
                && entry.name == "objects"
                && entry
                    .path
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|parent| parent == ".git");
            if git_objects
                || (!entry.directory
                    && entry
                        .name
                        .to_str()
                        .is_some_and(ignore_rules::is_sensitive_file_name))
            {
                continue;
            }
            return Some(Ok(entry));
        }
    }
}

enum Source {
    Ignored(std::iter::Skip<ignore::Walk>),
    Direct(DirectWalk),
}

/// The first unreported entry stays pending, including at a byte or walk limit.
pub(crate) struct Walk {
    source: Source,
    next_index: usize,
    pending: Option<(usize, std::result::Result<WalkEntry, String>)>,
}

impl Walk {
    pub fn ignored(walk: ignore::Walk) -> Self {
        Self {
            source: Source::Ignored(walk.skip(1)),
            next_index: 0,
            pending: None,
        }
    }

    fn direct(entries: ReadDir) -> Self {
        Self {
            source: Source::Direct(DirectWalk(entries)),
            next_index: 0,
            pending: None,
        }
    }

    pub fn peek(&mut self) -> Option<(usize, &std::result::Result<WalkEntry, String>)> {
        if self.pending.is_none() {
            let entry = match &mut self.source {
                Source::Ignored(walk) => walk.next().map(|entry| {
                    entry
                        .map(WalkEntry::ignored)
                        .map_err(|error| error.to_string())
                }),
                Source::Direct(walk) => walk.next(),
            }?;
            self.pending = Some((self.next_index, entry));
        }
        self.pending.as_ref().map(|(index, item)| (*index, item))
    }

    pub fn next(&mut self) -> Option<(usize, std::result::Result<WalkEntry, String>)> {
        self.peek()?;
        self.next_index += 1;
        self.pending.take()
    }
}

#[derive(PartialEq, Eq)]
struct Stamp(FileId, SystemTime);

fn stamp(root: &Path) -> Option<Stamp> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(root).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    let id = file_id(&file, root)?;
    // An in-place ignore edit need not change the directory's mtime. Scoped
    // walks disable parent rules but still consult local ignore and VCS files.
    for name in [".ignore", ".gitignore", ".git", ".jj"] {
        if !std::fs::symlink_metadata(root.join(name))
            .is_err_and(|e| e.kind() == ErrorKind::NotFound)
        {
            return None;
        }
    }
    Some(Stamp(id, metadata.modified().ok()?))
}

struct Saved {
    session: String,
    root: PathBuf,
    stamp: Stamp,
    offset: usize,
    expires: Instant,
    walk: Walk,
}

#[derive(Default)]
struct State {
    generation: u64,
    entries: VecDeque<Saved>,
    sweeping: bool,
}

impl State {
    fn expire(&mut self, now: Instant) {
        while self.entries.front().is_some_and(|item| item.expires <= now) {
            self.entries.pop_front();
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct ListingCache(Arc<Mutex<State>>);

impl ListingCache {
    pub(crate) fn drop_session(&self, id: &str) {
        if let Ok(mut state) = self.0.lock() {
            state.generation = state.generation.wrapping_add(1);
            state.entries.retain(|item| item.session != id);
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.generation = state.generation.wrapping_add(1);
            state.entries.clear();
        }
    }

    // One weak timer per active Host cache, even across thousands of pages.
    async fn sweep(cache: Weak<Mutex<State>>, mut deadline: Instant) {
        loop {
            tokio::time::sleep_until(deadline).await;
            let Some(cache) = cache.upgrade() else { return };
            let Ok(mut state) = cache.lock() else { return };
            state.expire(Instant::now());
            let Some(first) = state.entries.front() else {
                state.sweeping = false;
                return;
            };
            deadline = first.expires;
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct ListingSession<'a> {
    pub cache: &'a ListingCache,
    pub id: &'a str,
}

pub(crate) struct Position<'a> {
    session: ListingSession<'a>,
    root: &'a Path,
    stamp: Stamp,
    generation: u64,
}

impl<'a> ListingSession<'a> {
    pub fn position(self, root: &'a Path) -> Option<Position<'a>> {
        let generation = self.cache.0.lock().ok()?.generation;
        Some(Position {
            session: self,
            generation,
            root,
            stamp: stamp(root)?,
        })
    }
}

impl Position<'_> {
    fn same_listing(&self, saved: &Saved) -> bool {
        saved.session == self.session.id && saved.root == self.root
    }

    pub fn take(&self, offset: usize) -> Option<Walk> {
        let cached = self.session.cache.0.lock().ok().and_then(|mut state| {
            state.expire(Instant::now());
            let index = state
                .entries
                .iter()
                .position(|item| self.same_listing(item))?;
            let item = state.entries.remove(index)?;
            (item.offset == offset && item.stamp == self.stamp).then_some(item.walk)
        });
        if cached.is_some() {
            return cached;
        }
        // Deep seeks in a verified local, unmarked directory avoid per-entry
        // walker setup. Marked and external roots keep the rule-aware walker.
        (offset > crate::tools::SEARCH_WALK_LIMIT && !ignore_rules::is_sensitive_path(self.root))
            .then(|| std::fs::read_dir(self.root).ok().map(Walk::direct))
            .flatten()
    }

    pub fn save(self, offset: usize, walk: Walk) {
        if stamp(self.root).as_ref() != Some(&self.stamp) {
            return;
        }
        let cache = &self.session.cache.0;
        let Ok(mut state) = cache.lock() else { return };
        // A session or workspace may have been cleared while the walk was in flight.
        if state.generation != self.generation {
            return;
        }
        state.entries.retain(|item| !self.same_listing(item));
        if state.entries.len() == CAPACITY {
            state.entries.pop_front();
        }
        let expires = Instant::now() + IDLE;
        state.entries.push_back(Saved {
            session: self.session.id.to_owned(),
            root: self.root.to_owned(),
            stamp: self.stamp,
            offset,
            expires,
            walk,
        });
        if !state.sweeping {
            state.sweeping = true;
            tokio::spawn(ListingCache::sweep(Arc::downgrade(cache), expires));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn listing_positions_expire_evict_and_cannot_repopulate_after_clear() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cache = ListingCache::default();
        let session = |id| ListingSession { cache: &cache, id };
        let walk = || Walk::ignored(ignore::Walk::new(root));
        let ids: Vec<_> = (0..=CAPACITY).map(|n| n.to_string()).collect();
        for id in &ids {
            session(id).position(root).unwrap().save(1, walk());
        }
        assert!(session("0").position(root).unwrap().take(1).is_none());
        let pending = session("1").position(root).unwrap();
        {
            let mut state = cache.0.lock().unwrap();
            assert_eq!(state.entries.len(), CAPACITY);
            state.expire(Instant::now() + IDLE);
            assert!(state.entries.is_empty());
        }
        assert!(pending.take(1).is_none());
        cache.clear();
        pending.save(1, walk());
        assert!(session("1").position(root).unwrap().take(1).is_none());
    }
}
