use crate::{
    bridge::{SavedHostRequest, Sessions},
    hosts::HostStore,
};
use openshell_ssh::{
    sftp::{self, Directory, Sftp},
    Error,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::AsyncWriteExt,
    sync::{oneshot, Semaphore},
    time::Instant,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroize;

const MAX_CONNECTIONS: usize = 4;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
const CANCELLED: &str = "SFTP 连接已关闭。";

#[derive(Default)]
pub(crate) struct Connections(Mutex<HashMap<Uuid, Arc<Connection>>>);

struct Connection {
    closed: CancellationToken,
    ready: Mutex<Option<Sftp>>,
    operation: Semaphore,
    transfer: Mutex<Option<(Uuid, CancellationToken)>>,
}

impl Connection {
    fn new() -> Self {
        Self {
            closed: CancellationToken::new(),
            ready: Mutex::new(None),
            operation: Semaphore::new(1),
            transfer: Mutex::new(None),
        }
    }
}

impl Connections {
    fn get(&self, id: Uuid) -> Result<Arc<Connection>, String> {
        self.0
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| CANCELLED.into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectRequest {
    #[serde(flatten)]
    host: SavedHostRequest,
    confirmed_fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum ConnectResult {
    Ready { directory: Directory },
    UnknownHost { fingerprint: String },
    HostKeyChanged { expected: String, actual: String },
}

#[tauri::command]
pub(crate) async fn sftp_connect(
    state: State<'_, Connections>,
    sessions: State<'_, Sessions>,
    hosts: State<'_, HostStore>,
    id: Uuid,
    request: ConnectRequest,
) -> Result<ConnectResult, String> {
    let target = request.host.endpoint()?;
    let connection = Arc::new(Connection::new());
    {
        let mut entries = state.0.lock().unwrap();
        if entries.contains_key(&id) || entries.len() >= MAX_CONNECTIONS {
            return Err("SFTP 会话已存在或打开的连接过多。".into());
        }
        entries.insert(id, connection.clone());
    }
    let trust_store = sessions.trust();
    let open = async {
        let (endpoint, mut auth) = request.host.resolve(hosts.inner().clone(), target).await?;
        let trust = trust_store
            .lock()
            .unwrap()
            .prepare(&endpoint, request.confirmed_fingerprint.as_deref());
        let trust = match trust {
            Ok(trust) => trust,
            Err(error) => {
                match &mut auth {
                    openshell_ssh::Auth::Password(password) => password.zeroize(),
                    openshell_ssh::Auth::PrivateKey { key, passphrase } => {
                        key.zeroize();
                        passphrase.zeroize();
                    }
                }
                return Err(error);
            }
        };
        let client = match sftp::open(endpoint.clone(), auth, trust).await {
            Ok(client) => client,
            Err(Error::UnknownHost { fingerprint }) => {
                trust_store
                    .lock()
                    .unwrap()
                    .challenge(&endpoint, fingerprint.clone());
                return Ok(ConnectResult::UnknownHost { fingerprint });
            }
            Err(Error::HostKeyChanged { expected, actual }) => {
                return Ok(ConnectResult::HostKeyChanged { expected, actual })
            }
            Err(error) => return Err(error.to_string()),
        };
        let directory = client.list(".").await?;
        *connection.ready.lock().unwrap() = Some(client);
        Ok(ConnectResult::Ready { directory })
    };
    let result = tokio::select! {
        biased;
        _ = connection.closed.cancelled() => Err(CANCELLED.into()),
        result = open => result,
    };
    if !matches!(result, Ok(ConnectResult::Ready { .. })) {
        let mut entries = state.0.lock().unwrap();
        if entries
            .get(&id)
            .is_some_and(|entry| Arc::ptr_eq(entry, &connection))
        {
            entries.remove(&id);
        }
    }
    result
}

#[tauri::command]
pub(crate) fn sftp_disconnect(state: State<'_, Connections>, id: Uuid) {
    if let Some(connection) = state.0.lock().unwrap().remove(&id) {
        connection.closed.cancel();
    }
}

#[tauri::command]
pub(crate) async fn sftp_list(
    state: State<'_, Connections>,
    id: Uuid,
    path: String,
) -> Result<Directory, String> {
    let connection = state.get(id)?;
    let _operation = connection
        .operation
        .try_acquire()
        .map_err(|_| "SFTP 正在执行另一项操作。")?;
    let client = connection.ready.lock().unwrap().take().ok_or(CANCELLED)?;
    let result = tokio::select! {
        biased;
        _ = connection.closed.cancelled() => return Err(CANCELLED.into()),
        result = client.list(&path) => result,
    };
    if client.is_closed() {
        return Err(CANCELLED.into());
    }
    *connection.ready.lock().unwrap() = Some(client);
    result
}

#[derive(Serialize)]
pub(crate) struct Progress {
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum DownloadResult {
    Saved,
    Cancelled,
}

#[tauri::command]
pub(crate) async fn sftp_download(
    window: tauri::WebviewWindow,
    state: State<'_, Connections>,
    id: Uuid,
    transfer_id: Uuid,
    path: String,
    on_progress: Channel<Progress>,
) -> Result<DownloadResult, String> {
    let connection = state.get(id)?;
    let _operation = connection
        .operation
        .try_acquire()
        .map_err(|_| "SFTP 正在执行另一项操作。")?;
    let client = connection.ready.lock().unwrap().take().ok_or(CANCELLED)?;
    let cancel = connection.closed.child_token();
    *connection.transfer.lock().unwrap() = Some((transfer_id, cancel.clone()));
    let result = download(&window, &client, &path, &cancel, &on_progress).await;
    *connection.transfer.lock().unwrap() = None;
    if !client.is_closed() && !connection.closed.is_cancelled() {
        *connection.ready.lock().unwrap() = Some(client);
        result
    } else if matches!(result, Ok(DownloadResult::Saved)) {
        result
    } else {
        Err(CANCELLED.into())
    }
}

#[tauri::command]
pub(crate) fn sftp_cancel_download(state: State<'_, Connections>, id: Uuid, transfer_id: Uuid) {
    if let Ok(connection) = state.get(id) {
        if let Some((active, cancel)) = &*connection.transfer.lock().unwrap() {
            if *active == transfer_id {
                cancel.cancel();
            }
        }
    }
}

async fn download(
    window: &tauri::WebviewWindow,
    client: &Sftp,
    path: &str,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
) -> Result<DownloadResult, String> {
    let name = path.rsplit('/').next().ok_or("远程文件名无效。")?;
    let (send, receive) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_title("另存远程文件（不会覆盖已有文件）")
        .set_file_name(suggested_name(name))
        .save_file(move |path| {
            let _ = send.send(path);
        });
    let chosen = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(DownloadResult::Cancelled),
        result = receive => result.map_err(|_| "无法打开保存对话框。")?,
    };
    let Some(chosen) = chosen else {
        return Ok(DownloadResult::Cancelled);
    };
    let target = chosen.into_path().map_err(|_| "请选择本机保存位置。")?;
    if !target.is_absolute() || target.file_name().is_none() {
        return Err("保存路径无效。".into());
    }
    if target.symlink_metadata().is_ok() {
        return Err("本机已存在同名文件，未覆盖。请选择其他名称。".into());
    }
    if cancel.is_cancelled() {
        return Ok(DownloadResult::Cancelled);
    }
    on_progress(progress, 0, None)?;
    let file = match client.open_file(path).await {
        Ok(file) => file,
        Err(_) if cancel.is_cancelled() => return Ok(DownloadResult::Cancelled),
        Err(error) => return Err(error),
    };
    let staged = stage_download(
        &target,
        file.size,
        cancel,
        |offset| client.read_chunk(&file, offset),
        |received, total| on_progress(progress, received, total),
    )
    .await;
    let closed = client.close_file(file).await;
    if cancel.is_cancelled() {
        return Ok(DownloadResult::Cancelled);
    }
    let temporary = staged?;
    closed?;
    let Some(temporary) = temporary else {
        return Ok(DownloadResult::Cancelled);
    };
    publish_download(temporary, &target)?;
    Ok(DownloadResult::Saved)
}

fn publish_download(temporary: tempfile::TempPath, target: &Path) -> Result<(), String> {
    temporary.persist_noclobber(target).map_err(|error| {
        if error.error.kind() == std::io::ErrorKind::AlreadyExists {
            "本机已存在同名文件，未覆盖。请选择其他名称。"
        } else {
            "无法保存下载的文件。"
        }
    })?;
    Ok(())
}

async fn stage_download<F>(
    target: &Path,
    size: Option<u64>,
    cancel: &CancellationToken,
    read: impl Fn(u64) -> F,
    report: impl Fn(u64, Option<u64>) -> Result<(), String>,
) -> Result<Option<tempfile::TempPath>, String>
where
    F: std::future::Future<Output = Result<Option<Vec<u8>>, String>>,
{
    let parent = target.parent().ok_or("保存路径无效。")?;
    let temporary = tempfile::Builder::new()
        .prefix(".openshell-download-")
        .tempfile_in(parent)
        .map_err(|_| "无法在选定目录创建临时文件。")?;
    let (local, temporary) = temporary.into_parts();
    let mut local = tokio::fs::File::from_std(local);
    if size.is_some() {
        report(0, size)?;
    }
    let copy = async {
        let mut received = 0u64;
        let mut last = Instant::now();
        while let Some(bytes) = read(received).await? {
            received = received
                .checked_add(bytes.len() as u64)
                .ok_or("远程文件太大。")?;
            if size.is_some_and(|size| received > size) {
                return Err("下载期间远程文件大小发生变化，请重试。".into());
            }
            local
                .write_all(&bytes)
                .await
                .map_err(|_| "无法写入本机文件。")?;
            if last.elapsed() >= PROGRESS_INTERVAL {
                report(received, size)?;
                last = Instant::now();
            }
        }
        if size.is_some_and(|size| received != size) {
            return Err("下载期间远程文件大小发生变化，请重试。".into());
        }
        local.sync_all().await.map_err(|_| "无法保存本机文件。")?;
        report(received, size)?;
        Ok::<_, String>(())
    };
    let complete = tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(false),
        result = copy => result.map(|_| true),
    };
    // A cancelled Tokio write can still hold the file open, especially on Windows.
    drop(local.into_std().await);
    complete.map(|complete| complete.then_some(temporary))
}

fn on_progress(
    channel: &Channel<Progress>,
    received: u64,
    total: Option<u64>,
) -> Result<(), String> {
    channel
        .send(Progress { received, total })
        .map_err(|_| "文件页面已关闭。".into())
}

fn suggested_name(name: &str) -> &str {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.len() > 240
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || "<>:\"/\\|?*".contains(ch))
        || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.chars().count() == 4)
    {
        "download"
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, future::ready};

    #[tokio::test]
    async fn stages_bytes_and_reports_progress_without_replacing_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let reports = RefCell::new(Vec::new());
        let cancel = CancellationToken::new();
        let stage = || {
            stage_download(
                &target,
                Some(6),
                &cancel,
                |offset| {
                    ready(Ok(match offset {
                        0 => Some(b"abc".to_vec()),
                        3 => Some(b"def".to_vec()),
                        6 => None,
                        _ => panic!("wrong file offset"),
                    }))
                },
                |received, total| {
                    reports.borrow_mut().push((received, total));
                    Ok(())
                },
            )
        };
        let temporary = stage().await.unwrap().unwrap();
        assert!(!target.exists());
        publish_download(temporary, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"abcdef");
        assert_eq!(reports.borrow().first(), Some(&(0, Some(6))));
        assert_eq!(reports.borrow().last(), Some(&(6, Some(6))));

        let replacement = stage().await.unwrap().unwrap();
        std::fs::write(&target, b"local contents").unwrap();
        assert!(publish_download(replacement, &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"local contents");
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[tokio::test]
    async fn cancel_or_incomplete_remote_file_leaves_no_destination_or_partial_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let cancel = CancellationToken::new();
        let result = stage_download(
            &target,
            Some(6),
            &cancel,
            |offset| {
                if offset == 3 {
                    cancel.cancel();
                }
                async move {
                    if offset == 0 {
                        Ok(Some(b"abc".to_vec()))
                    } else {
                        std::future::pending().await
                    }
                }
            },
            |_, _| Ok(()),
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);

        let result = stage_download(
            &target,
            Some(6),
            &CancellationToken::new(),
            |offset| ready(Ok((offset == 0).then(|| b"abc".to_vec()))),
            |_, _| Ok(()),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }

    #[test]
    fn remote_name_is_never_used_as_an_unsafe_local_default() {
        for name in ["", "..", "../file", r"a\b", "C:thing", "CON.txt", "a\n.txt"] {
            assert_eq!(suggested_name(name), "download");
        }
        assert_eq!(suggested_name("报告.txt"), "报告.txt");
    }
}
