//! Detach session trees before ingress; reclaim only reserved names off the
//! startup path. Tombstones survive cancellation, shutdown and failed deletion.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime};
use std::{fs, io};

const PENDING_REMOVAL_PREFIX: &str = ".pending-removal-";
pub(crate) static REMOVAL_SLOT: LazyLock<Arc<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| Arc::new(tokio::sync::Mutex::new(())));

pub(crate) fn is_pending_removal(name: &str) -> bool {
    name.strip_prefix(PENDING_REMOVAL_PREFIX)
        .is_some_and(|suffix| uuid::Uuid::parse_str(suffix).is_ok())
}

fn safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(crate) fn regular_directory(path: &Path) -> io::Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    let redirected = metadata.file_type().is_symlink();
    #[cfg(windows)]
    let redirected = {
        use std::os::windows::fs::MetadataExt;
        redirected
            || metadata.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
    };
    if !metadata.is_dir() || redirected {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "session cleanup directory is redirected or not a directory",
        ));
    }
    Ok(metadata)
}

/// Only the data parent may be an alias. Keep canonical parent spelling in
/// queued work, and recheck the owned base at each destructive operation.
fn validated_base(base: &Path) -> io::Result<PathBuf> {
    let data = base
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid cleanup base"))?;
    let name = base
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid cleanup base"))?;
    let canonical = crate::workspace::simple_canonicalize(data)?.join(name);
    regular_directory(&canonical)?;
    Ok(canonical)
}

fn detach(base: &Path, id: &str) -> io::Result<PathBuf> {
    let base = validated_base(base)?;
    let original = base.join(id);
    regular_directory(&original)?;
    let pending = base.join(format!("{PENDING_REMOVAL_PREFIX}{}", uuid::Uuid::new_v4()));
    fs::rename(original, &pending)?;
    Ok(pending)
}

pub(crate) fn retire(base: &Path, session_id: &str) {
    if !safe_session_id(session_id) {
        return;
    }
    match detach(base, session_id) {
        Ok(path) => schedule_removal(vec![path]),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(kind = ?error.kind(), "could not detach session cleanup tree"),
    }
}

/// Shallow selection and rename only. Call before RPC ingress or while holding
/// the session mutation fence: never apply this snapshot later in a worker.
pub(crate) fn sweep(base: &Path, live: &HashSet<String>, max_age: Option<Duration>) {
    let started = Instant::now();
    let mut pending = Vec::new();
    let result = (|| -> io::Result<()> {
        let base = validated_base(base)?;
        let now = SystemTime::now();
        for entry in fs::read_dir(&base)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name.to_str() else {
                continue;
            };
            if !safe_session_id(id) && !is_pending_removal(id) {
                continue;
            }
            // A read_dir iterator survives base renames; reject a substituted
            // link before inspecting or renaming anything below it.
            validated_base(&base)?;
            let metadata = match regular_directory(&entry.path()) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => continue,
                Err(error) => return Err(error),
            };
            if is_pending_removal(id) {
                pending.push(entry.path());
                continue;
            }
            let stale = max_age.is_some_and(|max_age| {
                metadata
                    .modified()
                    .ok()
                    .and_then(|modified| now.duration_since(modified).ok())
                    .is_some_and(|age| age > max_age)
            });
            if live.contains(id) && !stale {
                continue;
            }
            match detach(&base, id) {
                Ok(path) => pending.push(path),
                Err(error) => tracing::warn!(kind = ?error.kind(), "session cleanup detach failed"),
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        if error.kind() != io::ErrorKind::NotFound {
            tracing::warn!(kind = ?error.kind(), "session cleanup scan failed");
        }
    }
    tracing::info!(
        elapsed_ms = started.elapsed().as_millis() as u64,
        pending_trees = pending.len(),
        "session cleanup prepared"
    );
    schedule_removal(pending);
}

fn remove_tree(path: &Path) -> io::Result<()> {
    #[cfg(test)]
    test_support::before_remove(path);
    let base = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid cleanup path"))?;
    validated_base(base)?;
    if !path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(is_pending_removal)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "cleanup requires a detached tree",
        ));
    }
    regular_directory(path)?;
    fs::remove_dir_all(path)
}

fn schedule_removal(paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    // One asynchronous waiter per sweep, not one blocking thread per tree.
    // Tokio owns the waiter. On shutdown it may be dropped; reserved names
    // remain eligible for the next startup. An in-flight blocking batch keeps
    // the permit until it exits, even if its async waiter is cancelled.
    tokio::spawn(async move {
        let slot = REMOVAL_SLOT.clone().lock_owned().await;
        if let Err(error) = tokio::task::spawn_blocking(move || {
            let _slot = slot;
            let started = Instant::now();
            let count = paths.len();
            for path in paths {
                match remove_tree(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => {
                        tracing::warn!(kind = ?error.kind(), "session tree cleanup failed")
                    }
                }
            }
            tracing::info!(
                elapsed_ms = started.elapsed().as_millis() as u64,
                trees = count,
                "session tree cleanup completed"
            );
        })
        .await
        {
            tracing::warn!(%error, "session tree cleanup task failed");
        }
    });
}

/// Runs before RPC ingress can create or reuse session directories.
pub(crate) fn prepare_startup(state: &crate::state::AppState) {
    let started = Instant::now();
    // Never replace a failed query with an empty set: that would retire live data.
    match crate::sessions::list_sessions(&state.db) {
        Ok(list) => {
            let live: HashSet<String> = list.into_iter().map(|session| session.id).collect();
            tracing::info!(
                elapsed_ms = started.elapsed().as_millis() as u64,
                live_sessions = live.len(),
                "startup cleanup snapshot completed"
            );
            crate::scratch::sweep(&state.data_dir, &live);
            crate::visualizations::sweep(&state.data_dir, &live);
            crate::review::sweep(&state.data_dir, &live);
        }
        Err(_) => tracing::warn!("startup cleanup skipped: session snapshot unavailable"),
    }
    tracing::info!(
        elapsed_ms = started.elapsed().as_millis() as u64,
        "startup cleanup preparation completed"
    );
}

#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;
