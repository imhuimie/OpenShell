use crate::sftp_local::{DeleteIdentity, LocalRoot, LocalWriteDir};
use openshell_ssh::sftp::EntryKind;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, DragDropEvent, Manager, State, Window};
use uuid::Uuid;

const MAX_ITEMS: usize = 128;
const DROP_TIMEOUT: Duration = Duration::from_secs(15);
const EXPIRED: &str = "本机拖入授权已失效，请重新拖入文件。";

#[derive(Default)]
pub(crate) struct Drops(Mutex<DropState>);

#[derive(Default)]
struct DropState {
    channel: Option<Channel<DropEvent>>,
    pending: Option<(Uuid, Instant, Vec<PathBuf>)>,
    entries: HashMap<Uuid, Arc<DropSource>>,
}

pub(crate) struct DropSource {
    pub(crate) root: Arc<LocalRoot>,
    pub(crate) dir: Arc<LocalWriteDir>,
    pub(crate) name: String,
    identity: DeleteIdentity,
    kind: EntryKind,
}

impl DropSource {
    pub(crate) fn check_identity(&self) -> Result<(), String> {
        let current = self.dir.delete_snapshot(&self.name)?;
        if current.kind == self.kind && current.identity == self.identity {
            Ok(())
        } else {
            Err("拖入项已被替换，请重新拖入。".into())
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum DropEvent {
    Hover { x: f64, y: f64 },
    Drop { x: f64, y: f64, token: Uuid },
    Leave,
    TooMany { x: f64, y: f64 },
}

#[derive(Serialize)]
pub(crate) struct DroppedEntry {
    id: Uuid,
    name: String,
}

pub(crate) fn on_drag(window: &Window, event: &DragDropEvent) {
    if window.label() != "main" {
        return;
    }
    // WebView2 reports physical pixels; GTK and WebKit report widget coordinates.
    let windows_scale = if cfg!(windows) {
        window.scale_factor().unwrap_or(1.0)
    } else {
        1.0
    };
    let drops = window.state::<Drops>();
    let mut state = drops.0.lock().unwrap();
    let Some(channel) = state.channel.clone() else {
        return;
    };
    let event = match event {
        DragDropEvent::Enter { position, .. } | DragDropEvent::Over { position } => {
            DropEvent::Hover {
                x: position.x / windows_scale,
                y: position.y / windows_scale,
            }
        }
        DragDropEvent::Drop { paths, position } => {
            state.pending = None;
            let x = position.x / windows_scale;
            let y = position.y / windows_scale;
            if paths.is_empty() {
                DropEvent::Leave
            } else if paths.len() > MAX_ITEMS {
                DropEvent::TooMany { x, y }
            } else {
                let token = Uuid::new_v4();
                state.pending = Some((token, Instant::now(), paths.clone()));
                DropEvent::Drop { x, y, token }
            }
        }
        DragDropEvent::Leave => DropEvent::Leave,
        _ => return,
    };
    drop(state);
    let _ = channel.send(event);
}

#[tauri::command]
pub(crate) fn sftp_watch_drops(drops: State<'_, Drops>, on_event: Channel<DropEvent>) {
    let mut state = drops.0.lock().unwrap();
    state.channel = Some(on_event);
    state.pending = None;
}

#[tauri::command]
pub(crate) async fn sftp_claim_drop(
    drops: State<'_, Drops>,
    token: Uuid,
) -> Result<Vec<DroppedEntry>, String> {
    let paths = {
        let mut state = drops.0.lock().unwrap();
        if !state
            .pending
            .as_ref()
            .is_some_and(|(id, time, _)| *id == token && time.elapsed() < DROP_TIMEOUT)
        {
            return Err(EXPIRED.into());
        }
        state.pending.take().unwrap().2
    };
    let sources = crate::sftp::local_io(move || prepare_sources(paths)).await?;
    let mut state = drops.0.lock().unwrap();
    if state.entries.len() + sources.len() > MAX_ITEMS {
        return Err("拖入队列最多保留 128 项，请等待已有传输结束。".into());
    }
    Ok(sources
        .into_iter()
        .map(|source| {
            let id = Uuid::new_v4();
            let name = source.name.clone();
            state.entries.insert(id, Arc::new(source));
            DroppedEntry { id, name }
        })
        .collect())
}

#[tauri::command]
pub(crate) fn sftp_release_dropped(drops: State<'_, Drops>, ids: Vec<Uuid>) {
    if ids.len() > MAX_ITEMS {
        return;
    }
    let mut state = drops.0.lock().unwrap();
    for id in ids {
        state.entries.remove(&id);
    }
}

impl Drops {
    pub(crate) fn get(&self, id: Uuid) -> Result<Arc<DropSource>, String> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(&id)
            .cloned()
            .ok_or_else(|| EXPIRED.into())
    }
}

fn prepare_sources(paths: Vec<PathBuf>) -> Result<Vec<DropSource>, String> {
    let mut parents = HashMap::<PathBuf, (Arc<LocalRoot>, Arc<LocalWriteDir>)>::new();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for path in paths {
        if !seen.insert(path.clone()) {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("拖入项缺少有效的文件名；不能上传磁盘根目录。")?;
        let parent = path
            .parent()
            .filter(|p| p.is_absolute())
            .ok_or("拖入项不是本机绝对路径。")?;
        let (root, dir) = match parents.get(parent) {
            Some((root, dir)) => (root.clone(), dir.clone()),
            None => {
                let root = Arc::new(LocalRoot::new(parent)?);
                let dir = Arc::new(root.root_directory()?);
                parents.insert(parent.to_owned(), (root.clone(), dir.clone()));
                (root, dir)
            }
        };
        let snapshot = dir.delete_snapshot(name)?;
        if !matches!(snapshot.kind, EntryKind::File | EntryKind::Directory) {
            return Err(format!(
                "不能上传「{name}」：仅支持普通文件或文件夹，不跟随链接。"
            ));
        }
        out.push(DropSource {
            root,
            dir,
            name: name.to_owned(),
            kind: snapshot.kind,
            identity: snapshot.identity,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn drop_contains_only_named_items_under_held_parents() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        let folder = dir.path().join("folder");
        fs::write(&file, "picked").unwrap();
        fs::create_dir(&folder).unwrap();
        let sources = prepare_sources(vec![file.clone(), folder, file]).unwrap();
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].name, "note.txt");
        assert!(Arc::ptr_eq(&sources[0].dir, &sources[1].dir));
        assert!(sources[0].check_identity().is_ok());
        fs::rename(dir.path().join("note.txt"), dir.path().join("old.txt")).unwrap();
        fs::write(dir.path().join("note.txt"), "replacement").unwrap();
        assert!(sources[0].check_identity().is_err());
        assert!(prepare_sources(vec![PathBuf::from("relative.txt")]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn drop_rejects_symbolic_links_and_root() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink("/", &link).unwrap();
        assert!(prepare_sources(vec![link]).is_err());
        assert!(prepare_sources(vec![PathBuf::from("/")]).is_err());
    }
}
