//! Test-only synchronization at the recursive filesystem boundary.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, LazyLock, Mutex};
use tokio::sync::oneshot;

struct Gate {
    entered: oneshot::Sender<()>,
    release: mpsc::Receiver<()>,
}
static GATES: LazyLock<Mutex<HashMap<PathBuf, Gate>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) struct Release {
    base: PathBuf,
    sender: mpsc::Sender<()>,
}
impl Drop for Release {
    fn drop(&mut self) {
        let _ = self.sender.send(());
        GATES.lock().unwrap().remove(&self.base);
    }
}

pub(crate) fn gate(base: &Path) -> (Release, oneshot::Receiver<()>) {
    let base = crate::workspace::simple_canonicalize(base).unwrap();
    let (entered, receiver) = oneshot::channel();
    let (sender, release) = mpsc::channel();
    GATES
        .lock()
        .unwrap()
        .insert(base.clone(), Gate { entered, release });
    (Release { base, sender }, receiver)
}

pub(super) fn before_remove(path: &Path) {
    let gate = path
        .parent()
        .and_then(|base| GATES.lock().unwrap().remove(base));
    if let Some(gate) = gate {
        let _ = gate.entered.send(());
        let _ = gate.release.recv();
    }
}

pub(super) fn set_modified(path: &Path, time: std::time::SystemTime) {
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
        };
        options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES);
    }
    options.open(path).unwrap().set_modified(time).unwrap();
}
pub(crate) async fn drained() {
    // All previously submitted waiters must have entered the FIFO before this
    // fence; yield once on current-thread tests to poll their initial lock.
    tokio::task::yield_now().await;
    let _slot = super::REMOVAL_SLOT.lock().await;
}
