use crate::{
    bridge::{connection_path, SavedHostRequest, Sessions},
    hosts::{HostStore, JumpUse},
    sftp_drop::Drops,
    sftp_local::{LocalRoot, LocalRoots, LocalWriteDir},
};
use openshell_ssh::{
    sftp::{self, Directory, EntryKind, Sftp},
    Error,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    ops::AsyncFnOnce,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{oneshot, Semaphore},
    time::Instant,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroize;

const MAX_CONNECTIONS: usize = 4;
const MAX_COPY_DEPTH: usize = 32;
const MAX_COPY_ENTRIES: usize = 2_000;
const MAX_STAGING_DIRECTORIES: usize = 96;
const COPY_CHUNK: usize = 32 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
const CANCELLED: &str = "SFTP 连接已关闭。";
const COPY_SOURCE_CLOSED: &str = "SFTP 源连接已关闭。";
const COPY_TARGET_CLOSED: &str = "SFTP 目标连接已关闭。";

#[derive(Default)]
pub(crate) struct Connections(Mutex<HashMap<Uuid, Arc<Connection>>>);

#[derive(Default)]
pub(crate) struct Copies(Mutex<Option<(Uuid, CancellationToken)>>);

struct Connection {
    closed: CancellationToken,
    ready: Mutex<Option<Arc<Sftp>>>,
    operation: Semaphore,
    transfer: Mutex<Option<(Uuid, CancellationToken)>>,
}

impl Connection {
    fn new(parent: Option<&CancellationToken>) -> Self {
        Self {
            closed: parent
                .map(CancellationToken::child_token)
                .unwrap_or_default(),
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
            .filter(|connection| !connection.closed.is_cancelled())
            .cloned()
            .ok_or_else(|| CANCELLED.into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectRequest {
    #[serde(flatten)]
    host: SavedHostRequest,
    jump_session_id: Option<Uuid>,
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
    let route = sessions.route(request.jump_session_id, Some(request.host.host_id), &target)?;
    let connection = Arc::new(Connection::new(route.as_ref().map(|route| &route.stopped)));
    let parent = route
        .as_ref()
        .map(|route| JumpUse::Sftp(route.path.clone()));
    {
        let mut entries = state.0.lock().unwrap();
        entries.retain(|_, entry| !entry.closed.is_cancelled());
        if entries.contains_key(&id) || entries.len() >= MAX_CONNECTIONS {
            return Err("SFTP 会话已存在或打开的连接过多。".into());
        }
        entries.insert(id, connection.clone());
    }
    let trust_store = sessions.trust();
    let open = async {
        let (endpoint, mut auth, proxy) = request
            .host
            .resolve(hosts.inner().clone(), target, parent)
            .await?;
        let path = connection_path(route.as_ref(), proxy.as_ref());
        let trust = trust_store.lock().unwrap().prepare_via(
            &endpoint,
            Some(&path),
            request.confirmed_fingerprint.as_deref(),
        );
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
        let jump = route.map(|route| route.host);
        let client = match sftp::open_via(endpoint.clone(), auth, trust, jump, proxy).await {
            Ok(client) => client,
            Err(Error::UnknownHost { fingerprint }) => {
                trust_store.lock().unwrap().challenge_via(
                    &endpoint,
                    Some(&path),
                    fingerprint.clone(),
                );
                return Ok(ConnectResult::UnknownHost { fingerprint });
            }
            Err(Error::HostKeyChanged { expected, actual }) => {
                return Ok(ConnectResult::HostKeyChanged { expected, actual })
            }
            Err(error) => return Err(error.to_string()),
        };
        let directory = client.list(".").await?;
        *connection.ready.lock().unwrap() = Some(Arc::new(client));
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
    browse(state.get(id)?.as_ref(), async |client| {
        client.list(&path).await
    })
    .await
}

#[tauri::command]
pub(crate) async fn sftp_create_directory(
    state: State<'_, Connections>,
    id: Uuid,
    directory: String,
    name: String,
) -> Result<(), String> {
    browse(state.get(id)?.as_ref(), async |client| {
        client.create_directory(&directory, &name).await
    })
    .await
}

#[tauri::command]
pub(crate) async fn sftp_rename(
    state: State<'_, Connections>,
    id: Uuid,
    directory: String,
    name: String,
    new_name: String,
) -> Result<(), String> {
    browse(state.get(id)?.as_ref(), async |client| {
        client.rename(&directory, &name, &new_name).await
    })
    .await
}

#[tauri::command]
pub(crate) async fn sftp_delete(
    state: State<'_, Connections>,
    id: Uuid,
    directory: String,
    name: String,
) -> Result<(), String> {
    browse(state.get(id)?.as_ref(), async |client| {
        client.delete(&directory, &name).await
    })
    .await
}

pub(crate) fn connection_token(state: &Connections, id: Uuid) -> Result<CancellationToken, String> {
    Ok(state.get(id)?.closed.child_token())
}

pub(crate) fn connection_is_live(state: &Connections, id: Uuid) -> bool {
    state.get(id).is_ok_and(|conn| {
        !conn.closed.is_cancelled()
            && !conn
                .ready
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|client| client.is_closed())
    })
}

pub(crate) async fn with_edit_connection<T>(
    state: &Connections,
    id: Uuid,
    run: impl AsyncFnOnce(&Sftp, &CancellationToken) -> Result<T, String>,
) -> Result<T, String> {
    let connection = state.get(id)?;
    let _operation = connection
        .operation
        .try_acquire()
        .map_err(|_| "SFTP 正在执行另一项操作。")?;
    let client = connection
        .ready
        .lock()
        .unwrap()
        .as_ref()
        .filter(|client| !client.is_closed())
        .cloned()
        .ok_or(CANCELLED)?;
    let result = run(&client, &connection.closed).await;
    if client.is_closed() {
        connection.closed.cancel();
    }
    result
}

async fn browse<T>(
    connection: &Connection,
    run: impl AsyncFnOnce(&Sftp) -> Result<T, String>,
) -> Result<T, String> {
    let _operation = connection
        .operation
        .try_acquire()
        .map_err(|_| "SFTP 正在执行另一项操作。")?;
    let client = connection.ready.lock().unwrap().take().ok_or(CANCELLED)?;
    let result = tokio::select! {
        biased;
        _ = connection.closed.cancelled() => return Err(CANCELLED.into()),
        result = run(&client) => result,
    };
    if client.is_closed() {
        return Err(CANCELLED.into());
    }
    *connection.ready.lock().unwrap() = Some(client);
    result
}

#[derive(Deserialize, PartialEq, Eq, Clone, Copy, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocationKind {
    Local,
    Remote,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Location {
    #[serde(rename = "type")]
    pub(crate) kind: LocationKind,
    pub(crate) id: Uuid,
    pub(crate) path: String,
}

pub(crate) async fn with_file_endpoint<T>(
    state: &Connections,
    locals: &LocalRoots,
    location: &Location,
    run: impl AsyncFnOnce(CopyEndpoint, CancellationToken) -> Result<T, String>,
) -> Result<T, String> {
    let connection = if location.kind == LocationKind::Remote {
        Some(state.get(location.id)?)
    } else {
        None
    };
    let _permit = connection
        .as_ref()
        .map(|connection| {
            connection
                .operation
                .try_acquire()
                .map_err(|_| "SFTP 正在执行另一项操作。")
        })
        .transpose()?;
    let endpoint = CopyEndpoint::resolve(location, connection.as_deref(), locals).await?;
    let cancel = endpoint.close_token(connection.as_deref());
    let result = run(endpoint.clone(), cancel).await;
    if let Some(connection) = &connection {
        if endpoint.is_closed() {
            connection.closed.cancel();
        }
    }
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Conflict {
    Ask,
    KeepBoth,
    Replace,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum CopyResult {
    Saved {
        name: String,
    },
    Cancelled,
    Conflict {
        name: String,
        #[serde(rename = "canReplace")]
        can_replace: bool,
    },
    #[serde(rename_all = "camelCase")]
    Disconnected {
        message: String,
        source_closed: bool,
        target_closed: bool,
        retryable: bool,
    },
}

struct ActiveCopy<'a>(&'a Copies);

impl Drop for ActiveCopy<'_> {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap() = None;
    }
}

#[tauri::command]
pub(crate) async fn sftp_copy(
    state: State<'_, Connections>,
    locals: State<'_, LocalRoots>,
    copies: State<'_, Copies>,
    transfer_id: Uuid,
    source: Location,
    target: Location,
    name: String,
    conflict: Conflict,
    on_progress: Channel<Progress>,
) -> Result<CopyResult, String> {
    let cancel = CancellationToken::new();
    {
        let mut active = copies.0.lock().unwrap();
        if active.is_some() {
            return Err("另一项跨栏传输正在运行。".into());
        }
        *active = Some((transfer_id, cancel.clone()));
    }
    let _active = ActiveCopy(copies.inner());
    let from_connection = (source.kind == LocationKind::Remote)
        .then(|| state.get(source.id).ok())
        .flatten();
    let to_connection = (target.kind == LocationKind::Remote)
        .then(|| state.get(target.id).ok())
        .flatten();
    let source_closed = source.kind == LocationKind::Remote && from_connection.is_none();
    let target_closed = target.kind == LocationKind::Remote && to_connection.is_none();
    if source_closed || target_closed {
        return Ok(copy_disconnected(source_closed, target_closed, true, None));
    }
    let mut remotes: Vec<_> = [(source.id, &from_connection), (target.id, &to_connection)]
        .into_iter()
        .filter_map(|(id, conn)| conn.as_ref().map(|conn| (id, conn)))
        .collect();
    remotes.sort_by_key(|(id, _)| *id);
    remotes.dedup_by_key(|(id, _)| *id);
    let _permits = remotes
        .iter()
        .map(|(_, connection)| {
            connection
                .operation
                .try_acquire()
                .map_err(|_| "SFTP 正在执行另一项操作。".to_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let endpoints = async {
        let from = CopyEndpoint::resolve(&source, from_connection.as_deref(), &locals).await?;
        let to = CopyEndpoint::resolve(&target, to_connection.as_deref(), &locals).await?;
        if from.path() != source.path || to.path() != target.path {
            return Err("源或目标目录已变化，请刷新后再复制。".into());
        }
        Ok::<_, String>((from, to))
    }
    .await;
    let (from, to) = match endpoints {
        Ok(endpoints) => endpoints,
        Err(error) => {
            let source_closed = copy_connection_closed(from_connection.as_deref());
            let target_closed = copy_connection_closed(to_connection.as_deref());
            return if source_closed || target_closed {
                Ok(copy_disconnected(
                    source_closed,
                    target_closed,
                    !cancel.is_cancelled(),
                    Some(error),
                ))
            } else {
                Err(error)
            };
        }
    };
    let from_closed = from.close_token(from_connection.as_deref());
    let to_closed = to.close_token(to_connection.as_deref());
    let transfer_cancel = cancel.child_token();
    let mut may_have_written = false;
    let result = {
        let copy = copy_entry(
            &from,
            &to,
            &name,
            conflict,
            &transfer_cancel,
            &on_progress,
            &mut may_have_written,
        );
        tokio::pin!(copy);
        tokio::select! {
            biased;
            () = from_closed.cancelled() => { transfer_cancel.cancel(); copy.await },
            () = to_closed.cancelled() => { transfer_cancel.cancel(); copy.await },
            result = &mut copy => result,
        }
    };
    let source_closed =
        from_connection.is_some() && (from.is_closed() || from_closed.is_cancelled());
    let target_closed = to_connection.is_some() && (to.is_closed() || to_closed.is_cancelled());
    if !source_closed && !target_closed {
        return result;
    }
    Ok(match result {
        Ok(saved @ CopyResult::Saved { .. }) => saved,
        Ok(_) => copy_disconnected(source_closed, target_closed, !cancel.is_cancelled(), None),
        Err(error) => copy_disconnected(
            source_closed,
            target_closed,
            !cancel.is_cancelled() && !may_have_written,
            Some(error),
        ),
    })
}

fn copy_connection_closed(connection: Option<&Connection>) -> bool {
    connection.is_some_and(|conn| {
        conn.closed.is_cancelled()
            || conn
                .ready
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|client| client.is_closed())
    })
}

fn copy_disconnected(
    source_closed: bool,
    target_closed: bool,
    retryable: bool,
    error: Option<String>,
) -> CopyResult {
    let mut message = String::new();
    if source_closed {
        message.push_str(COPY_SOURCE_CLOSED);
    }
    if target_closed {
        message.push_str(COPY_TARGET_CLOSED);
    }
    if let Some(error) = error.filter(|error| error != CANCELLED) {
        message.push(' ');
        message.push_str(&error);
    }
    CopyResult::Disconnected {
        message,
        source_closed,
        target_closed,
        retryable,
    }
}

#[tauri::command]
pub(crate) async fn sftp_copy_dropped(
    state: State<'_, Connections>,
    locals: State<'_, LocalRoots>,
    drops: State<'_, Drops>,
    copies: State<'_, Copies>,
    transfer_id: Uuid,
    source_id: Uuid,
    target: Location,
    conflict: Conflict,
    on_progress: Channel<Progress>,
) -> Result<CopyResult, String> {
    if target.kind != LocationKind::Remote {
        return Err("拖入文件只能上传到已连接的远程栏。".into());
    }
    let source = drops.get(source_id)?;
    let checked = source.clone();
    local_io(move || checked.check_identity()).await?;
    let cancel = CancellationToken::new();
    {
        let mut active = copies.0.lock().unwrap();
        if active.is_some() {
            return Err("另一项跨栏传输正在运行。".into());
        }
        *active = Some((transfer_id, cancel.clone()));
    }
    let _active = ActiveCopy(copies.inner());
    with_file_endpoint(&state, &locals, &target, async |to, closed| {
        if to.path() != target.path {
            return Err("目标目录已变化，请刷新后再拖入。".into());
        }
        let from = CopyEndpoint::Local {
            root: source.root.clone(),
            dir: source.dir.clone(),
        };
        let mut may_have_written = false;
        let copy = copy_entry(
            &from,
            &to,
            &source.name,
            conflict,
            &cancel,
            &on_progress,
            &mut may_have_written,
        );
        tokio::pin!(copy);
        let result = tokio::select! {
            biased;
            () = closed.cancelled() => { cancel.cancel(); copy.await },
            result = &mut copy => result,
        };
        if to.is_closed() || closed.is_cancelled() {
            match result {
                Ok(saved @ CopyResult::Saved { .. }) => Ok(saved),
                Err(error) => Err(format!("{COPY_TARGET_CLOSED} {error}")),
                _ => Err(COPY_TARGET_CLOSED.into()),
            }
        } else {
            result
        }
    })
    .await
    .map_err(|error| {
        if error.starts_with(CANCELLED) {
            format!("{COPY_TARGET_CLOSED} {error}")
        } else {
            error
        }
    })
}

#[tauri::command]
pub(crate) fn sftp_cancel_copy(copies: State<'_, Copies>, transfer_id: Uuid) {
    if let Some((id, cancel)) = &*copies.0.lock().unwrap() {
        if *id == transfer_id {
            cancel.cancel();
        }
    }
}

#[derive(Clone)]
pub(crate) enum CopyEndpoint {
    Local {
        root: Arc<LocalRoot>,
        dir: Arc<LocalWriteDir>,
    },
    Remote {
        client: Arc<Sftp>,
        path: String,
        id: Uuid,
    },
}

impl CopyEndpoint {
    async fn resolve(
        location: &Location,
        connection: Option<&Connection>,
        locals: &LocalRoots,
    ) -> Result<Self, String> {
        if let Some(conn) = connection {
            if conn.closed.is_cancelled() {
                return Err(CANCELLED.into());
            }
            let client = conn
                .ready
                .lock()
                .unwrap()
                .as_ref()
                .filter(|c| !c.is_closed())
                .cloned()
                .ok_or(CANCELLED)?;
            let path = client.resolve_path(&location.path).await?;
            if client.entry_kind(&path).await? != Some(EntryKind::Directory) {
                return Err("远程传输路径不是目录。".into());
            }
            Ok(Self::Remote {
                client,
                path,
                id: location.id,
            })
        } else {
            let root = locals.get(location.id)?;
            let requested = location.path.clone();
            let root_for_task = root.clone();
            let dir = local_io(move || root_for_task.write_dir(&requested)).await?;
            Ok(Self::Local {
                root,
                dir: Arc::new(dir),
            })
        }
    }

    fn close_token(&self, connection: Option<&Connection>) -> CancellationToken {
        match self {
            Self::Local { root, .. } => root.cancellation_token(),
            Self::Remote { .. } => connection
                .expect("remote endpoints have a connection")
                .closed
                .child_token(),
        }
    }

    fn is_closed(&self) -> bool {
        matches!(self, Self::Remote { client, .. } if client.is_closed())
    }

    pub(crate) fn path(&self) -> &str {
        match self {
            Self::Local { dir, .. } => dir
                .path()
                .to_str()
                .expect("validated local directory is UTF-8"),
            Self::Remote { path, .. } => path,
        }
    }

    async fn kind(&self, name: &str) -> Result<Option<EntryKind>, String> {
        match self {
            Self::Local { dir, .. } => {
                let (dir, name) = (dir.clone(), name.to_owned());
                local_io(move || dir.kind(&name)).await
            }
            Self::Remote { client, path, .. } => {
                client.entry_kind(&sftp::child_path(path, name)?).await
            }
        }
    }

    async fn names(&self) -> Result<Vec<String>, String> {
        let (names, truncated) = match self {
            Self::Local { dir, .. } => {
                let dir = dir.clone();
                let (entries, truncated) = local_io(move || dir.list_entries()).await?;
                (
                    entries.into_iter().map(|entry| entry.name).collect(),
                    truncated,
                )
            }
            Self::Remote { client, path, .. } => {
                let listing = client.list(path).await?;
                if listing.path != *path {
                    return Err("源目录已变化，无法继续传输。".into());
                }
                (
                    listing
                        .entries
                        .into_iter()
                        .map(|entry| entry.name)
                        .collect(),
                    listing.truncated,
                )
            }
        };
        if truncated {
            return Err(
                "目录内容不完整，无法安全地复制整个目录；请选择其中的子目录或文件。".into(),
            );
        }
        Ok(names)
    }

    async fn child(&self, name: &str) -> Result<Self, String> {
        match self {
            Self::Local { root, dir } => {
                let (dir, name) = (dir.clone(), name.to_owned());
                let child = local_io(move || dir.child_directory(&name)).await?;
                Ok(Self::Local {
                    root: root.clone(),
                    dir: Arc::new(child),
                })
            }
            Self::Remote { client, path, id } => Ok(Self::Remote {
                client: client.clone(),
                path: sftp::child_path(path, name)?,
                id: *id,
            }),
        }
    }

    async fn mkdir(&self, name: &str) -> Result<(), String> {
        match self {
            Self::Local { dir, .. } => {
                let (dir, name) = (dir.clone(), name.to_owned());
                local_io(move || dir.create_private_directory(&name)).await
            }
            Self::Remote { client, path, .. } => client.create_private_directory(path, name).await,
        }
    }

    async fn rename(&self, name: &str, new_name: &str) -> Result<(), String> {
        match self {
            Self::Local { dir, .. } => {
                let (dir, name, new_name) = (dir.clone(), name.to_owned(), new_name.to_owned());
                local_io(move || dir.rename_child(&name, &new_name)).await
            }
            Self::Remote { client, path, .. } => client.rename(path, name, new_name).await,
        }
    }

    async fn delete(&self, name: &str) -> Result<(), String> {
        match self {
            Self::Local { dir, .. } => {
                let (dir, name) = (dir.clone(), name.to_owned());
                local_io(move || dir.delete_child(&name)).await
            }
            Self::Remote { client, path, .. } => client.delete(path, name).await,
        }
    }
}

pub(crate) async fn local_io<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|_| "本机文件操作已中止。")?
}

fn copy_name(name: &str, number: usize) -> String {
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() && !extension.is_empty() => {
            format!("{stem} ({number}).{extension}")
        }
        _ => format!("{name} ({number})"),
    }
}

async fn copy_entry(
    from: &CopyEndpoint,
    to: &CopyEndpoint,
    name: &str,
    conflict: Conflict,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
    may_have_written: &mut bool,
) -> Result<CopyResult, String> {
    let Some(kind) = from.kind(name).await? else {
        return Err("源条目已不存在。".into());
    };
    if kind == EntryKind::Other {
        return Err("不传输符号链接或特殊文件。".into());
    }
    let mut dest = name.to_owned();
    let original = to.kind(&dest).await?;
    let replace = matches!(conflict, Conflict::Replace);
    let may_replace = if kind == EntryKind::File && original == Some(EntryKind::File) {
        match (from, to) {
            (CopyEndpoint::Local { dir: source, .. }, CopyEndpoint::Local { dir: target, .. }) => {
                let (source, target) = (source.clone(), target.clone());
                !local_io(move || source.same_directory(&target)).await?
            }
            (
                CopyEndpoint::Remote {
                    client: source,
                    path: source_path,
                    ..
                },
                CopyEndpoint::Remote {
                    client: target,
                    path: target_path,
                    ..
                },
            ) => {
                target.can_replace() && !(source.same_server(target) && source_path == target_path)
            }
            (_, CopyEndpoint::Remote { client, .. }) => client.can_replace(),
            _ => true,
        }
    } else {
        false
    };
    if replace && !may_replace {
        return Err("目标不能安全替换，请选择保留两份。".into());
    }
    if original.is_some() && !replace {
        if matches!(conflict, Conflict::Ask) {
            return Ok(CopyResult::Conflict {
                name: dest,
                can_replace: may_replace,
            });
        }
        let mut available = None;
        for number in 1..=1000 {
            if cancel.is_cancelled() {
                return Ok(CopyResult::Cancelled);
            }
            let candidate = copy_name(name, number);
            if to.kind(&candidate).await?.is_none() {
                available = Some(candidate);
                break;
            }
        }
        dest = available.ok_or("为副本找不到可用名称，请先修改文件名。")?;
    }
    if cancel.is_cancelled() {
        return Ok(CopyResult::Cancelled);
    }
    report_progress(progress, 0, None, Some(name))?;
    let complete = match kind {
        EntryKind::File => {
            copy_file(
                from,
                name,
                to,
                &dest,
                cancel,
                progress,
                replace,
                may_have_written,
            )
            .await?
        }
        EntryKind::Directory => {
            copy_directory(from, name, to, &dest, cancel, progress, may_have_written).await?
        }
        EntryKind::Other => unreachable!(),
    };
    Ok(if complete {
        CopyResult::Saved { name: dest }
    } else {
        CopyResult::Cancelled
    })
}

fn destination_inside(from: &CopyEndpoint, to: &CopyEndpoint) -> bool {
    match (from, to) {
        (CopyEndpoint::Local { dir: source, .. }, CopyEndpoint::Local { dir: target, .. }) => {
            target.path().starts_with(source.path())
        }
        (
            CopyEndpoint::Remote {
                client: from,
                path: source,
                ..
            },
            CopyEndpoint::Remote {
                client: to,
                path: target,
                ..
            },
        ) => {
            from.same_server(to)
                && (target == source
                    || target
                        .strip_prefix(source.as_str())
                        .is_some_and(|rest| rest.starts_with('/')))
        }
        _ => false,
    }
}

async fn copy_directory(
    from: &CopyEndpoint,
    name: &str,
    to: &CopyEndpoint,
    dest: &str,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
    may_have_written: &mut bool,
) -> Result<bool, String> {
    let source = from.child(name).await?;
    if destination_inside(&source, to) {
        return Err("不能将文件夹复制到自身或其子目录。".into());
    }
    let temporary = format!(".openshell-copy-{}.part", Uuid::new_v4());
    *may_have_written = true;
    to.mkdir(&temporary).await.map_err(|error| {
        format!(
            "{error} 请检查目标目录 {} 中的暂存项 {temporary}。",
            to.path()
        )
    })?;
    let mut created = vec![(to.clone(), temporary.clone())];
    #[cfg(windows)]
    let mut staging_identity = None;
    let result = async {
        let target = to.child(&temporary).await?;
        #[cfg(windows)]
        if let CopyEndpoint::Local { dir, .. } = &target {
            let dir = dir.clone();
            staging_identity = Some(local_io(move || dir.delete_directory_identity()).await?);
        }
        let mut pending = vec![(source, target, 0)];
        let mut directories = 1;
        while let Some((source, target, depth)) = pending.pop() {
            if cancel.is_cancelled() {
                return Ok(false);
            }
            let names = source.names().await?;
            if depth == MAX_COPY_DEPTH
                || created.len().saturating_add(names.len()) > MAX_COPY_ENTRIES
            {
                return Err("目录太大或嵌套太深，请分批传输。".into());
            }
            for name in names {
                if cancel.is_cancelled() {
                    return Ok(false);
                }
                if name == temporary {
                    return Err("源目录包含本次传输的目标，不能复制到自身或其子目录。".into());
                }
                match source.kind(&name).await? {
                    Some(EntryKind::Directory) => {
                        directories += 1;
                        if directories > MAX_STAGING_DIRECTORIES {
                            return Err("子目录过多，请分批传输。".into());
                        }
                        target.mkdir(&name).await?;
                        created.push((target.clone(), name.clone()));
                        pending.push((
                            source.child(&name).await?,
                            target.child(&name).await?,
                            depth + 1,
                        ));
                    }
                    Some(EntryKind::File) => {
                        if !copy_file(
                            &source, &name, &target, &name, cancel, progress, false, &mut false,
                        )
                        .await?
                        {
                            return Ok(false);
                        }
                        created.push((target.clone(), name));
                    }
                    _ => {
                        return Err(
                            "目录含有符号链接、特殊文件或已发生变化；未发布目标目录。".into()
                        )
                    }
                }
            }
        }
        Ok::<_, String>(true)
    }
    .await;
    let result = match result {
        Ok(true) if !cancel.is_cancelled() => {
            #[cfg(windows)]
            if let CopyEndpoint::Local { dir, .. } = to {
                let identity =
                    staging_identity.expect("a completed local copy has a staging directory");
                // Descendant handles must close before NTFS can rename the staging directory.
                drop(created);
                let (parent, staging, name) = (dir.clone(), temporary.clone(), dest.to_owned());
                return local_io(move || parent.publish_directory(&staging, &name, identity))
                    .await
                    .map(|()| true)
                    .map_err(|error| {
                        format!(
                            "{error} 暂存路径：{}",
                            dir.path().join(&temporary).display()
                        )
                    });
            }
            to.rename(&temporary, dest).await.map(|()| true)
        }
        Ok(_) => Ok(false),
        Err(error) => Err(error),
    };
    if !matches!(result, Ok(true)) {
        let mut cleanup_failed = false;
        for (dir, name) in created.into_iter().rev() {
            if dir.is_closed() {
                cleanup_failed = true;
                break;
            }
            if dir.delete(&name).await.is_err() {
                cleanup_failed = true;
            }
        }
        if cleanup_failed {
            let reason = result.err().unwrap_or_else(|| "已取消目录传输。".into());
            return Err(format!(
                "{reason} 无法清理目标目录 {} 中的 {temporary}。",
                to.path()
            ));
        }
    }
    result
}

async fn copy_file(
    from: &CopyEndpoint,
    name: &str,
    to: &CopyEndpoint,
    dest: &str,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
    replace: bool,
    may_have_written: &mut bool,
) -> Result<bool, String> {
    match from {
        CopyEndpoint::Local { dir, .. } => {
            let (dir, leaf) = (dir.clone(), name.to_owned());
            let source = local_io(move || dir.open_file(&leaf)).await?;
            let source = tokio::fs::File::from_std(source);
            let size = source
                .metadata()
                .await
                .map_err(|_| "无法读取本机文件属性。")?
                .len();
            let source = tokio::sync::Mutex::new(source);
            write_copy(
                to,
                dest,
                Some(size),
                cancel,
                progress,
                replace,
                may_have_written,
                |_| async {
                    let mut bytes = vec![0; COPY_CHUNK];
                    let count = source
                        .lock()
                        .await
                        .read(&mut bytes)
                        .await
                        .map_err(|_| "无法读取本机文件。")?;
                    bytes.truncate(count);
                    Ok((count != 0).then_some(bytes))
                },
            )
            .await
        }
        CopyEndpoint::Remote { client, path, .. } => {
            let source = client.open_file(&sftp::child_path(path, name)?).await?;
            let result = write_copy(
                to,
                dest,
                source.size,
                cancel,
                progress,
                replace,
                may_have_written,
                |offset| client.read_chunk(&source, offset),
            )
            .await;
            let closed = client.close_file(source).await;
            result.and_then(|saved| {
                if saved {
                    Ok(true)
                } else {
                    *may_have_written = false;
                    closed.map(|_| false)
                }
            })
        }
    }
}

async fn write_copy<F>(
    to: &CopyEndpoint,
    name: &str,
    size: Option<u64>,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
    replace: bool,
    may_have_written: &mut bool,
    mut read: impl FnMut(u64) -> F + Send,
) -> Result<bool, String>
where
    F: std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send,
{
    let report = |amount| report_progress(progress, amount, size, Some(name));
    let mut last = Instant::now();
    let mut update = |amount| {
        if last.elapsed() >= PROGRESS_INTERVAL || size == Some(amount) {
            report(amount)?;
            last = Instant::now();
        }
        Ok(())
    };
    report(0)?;
    let temporary = format!(".openshell-copy-{}.part", Uuid::new_v4());
    *may_have_written = true;
    match to {
        CopyEndpoint::Remote { client, path, .. } => client
            .upload_chunks(
                path,
                name,
                &temporary,
                size,
                cancel.cancelled(),
                read,
                update,
                replace,
                std::future::ready(Ok(())),
            )
            .await
            .map_err(|error| {
                *may_have_written = !error.cleaned_before_publish;
                if error.cleaned_before_publish {
                    format!("{} 远程文件未发布，临时文件已清理。", error.message)
                } else {
                    error.message
                }
            }),
        CopyEndpoint::Local { dir, .. } => {
            let (parent, staging) = (dir.clone(), temporary.clone());
            let file = local_io(move || parent.create_file(&staging)).await?;
            let mut file = tokio::fs::File::from_std(file);
            let stream = async {
                let mut received = 0u64;
                while let Some(bytes) = read(received).await? {
                    received = received
                        .checked_add(bytes.len() as u64)
                        .filter(|n| size.is_none_or(|size| *n <= size))
                        .ok_or("传输期间源文件大小发生变化，请重试。")?;
                    file.write_all(&bytes)
                        .await
                        .map_err(|_| "无法写入本机目标文件。")?;
                    update(received)?;
                }
                if size.is_some_and(|size| received != size) {
                    return Err("传输期间源文件大小发生变化，请重试。".into());
                }
                file.sync_all()
                    .await
                    .map_err(|_| "无法保存本机目标文件。")?;
                report(received)?;
                Ok::<_, String>(true)
            };
            let completed = tokio::select! { biased; () = cancel.cancelled() => Ok(false), result = stream => result };
            drop(file.into_std().await);
            let publish = matches!(completed, Ok(true)) && !cancel.is_cancelled();
            let result = match completed {
                Ok(true) if publish && replace => {
                    let (parent, staging, name) = (dir.clone(), temporary.clone(), name.to_owned());
                    local_io(move || parent.replace_file(&staging, &name))
                        .await
                        .map(|_| true)
                }
                Ok(true) if publish => to.rename(&temporary, name).await.map(|_| true),
                Ok(_) => Ok(false),
                Err(error) => Err(error),
            };
            if !matches!(result, Ok(true)) {
                if let Err(error) = to.delete(&temporary).await {
                    let reason = result.err().unwrap_or_else(|| "已取消传输。".into());
                    return Err(format!(
                        "{reason} 本机临时文件 {temporary} 清理失败：{error}"
                    ));
                }
                *may_have_written = publish;
            }
            result
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Progress {
    received: u64,
    total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum TransferResult {
    Saved {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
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
) -> Result<TransferResult, String> {
    transfer(
        state.get(id)?.as_ref(),
        transfer_id,
        async |client, cancel| download(&window, client, &path, cancel, &on_progress).await,
    )
    .await
}

#[tauri::command]
pub(crate) async fn sftp_upload(
    window: tauri::WebviewWindow,
    state: State<'_, Connections>,
    id: Uuid,
    transfer_id: Uuid,
    directory: String,
    on_progress: Channel<Progress>,
) -> Result<TransferResult, String> {
    transfer(
        state.get(id)?.as_ref(),
        transfer_id,
        async |client, cancel| upload(&window, client, &directory, cancel, &on_progress).await,
    )
    .await
}

async fn transfer(
    connection: &Connection,
    transfer_id: Uuid,
    run: impl AsyncFnOnce(&Sftp, &CancellationToken) -> Result<TransferResult, String>,
) -> Result<TransferResult, String> {
    let _operation = connection
        .operation
        .try_acquire()
        .map_err(|_| "SFTP 正在执行另一项操作。")?;
    let client = connection.ready.lock().unwrap().take().ok_or(CANCELLED)?;
    let cancel = connection.closed.child_token();
    *connection.transfer.lock().unwrap() = Some((transfer_id, cancel.clone()));
    let result = run(&client, &cancel).await;
    *connection.transfer.lock().unwrap() = None;
    if !client.is_closed() && !connection.closed.is_cancelled() {
        *connection.ready.lock().unwrap() = Some(client);
        result
    } else {
        match result {
            Ok(saved @ TransferResult::Saved { .. }) => Ok(saved),
            Ok(TransferResult::Cancelled) => Err(CANCELLED.into()),
            Err(error) => Err(format!("{CANCELLED} {error}")),
        }
    }
}

#[tauri::command]
pub(crate) fn sftp_cancel_transfer(state: State<'_, Connections>, id: Uuid, transfer_id: Uuid) {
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
) -> Result<TransferResult, String> {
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
        _ = cancel.cancelled() => return Ok(TransferResult::Cancelled),
        result = receive => result.map_err(|_| "无法打开保存对话框。")?,
    };
    let Some(chosen) = chosen else {
        return Ok(TransferResult::Cancelled);
    };
    let target = chosen.into_path().map_err(|_| "请选择本机保存位置。")?;
    if !target.is_absolute() || target.file_name().is_none() {
        return Err("保存路径无效。".into());
    }
    if target.symlink_metadata().is_ok() {
        return Err("本机已存在同名文件，未覆盖。请选择其他名称。".into());
    }
    if cancel.is_cancelled() {
        return Ok(TransferResult::Cancelled);
    }
    on_progress(progress, 0, None)?;
    let file = match client.open_file(path).await {
        Ok(file) => file,
        Err(_) if cancel.is_cancelled() => return Ok(TransferResult::Cancelled),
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
        return Ok(TransferResult::Cancelled);
    }
    let temporary = staged?;
    closed?;
    let Some(temporary) = temporary else {
        return Ok(TransferResult::Cancelled);
    };
    publish_download(temporary, &target)?;
    Ok(TransferResult::Saved { name: None })
}

async fn upload(
    window: &tauri::WebviewWindow,
    client: &Sftp,
    directory: &str,
    cancel: &CancellationToken,
    progress: &Channel<Progress>,
) -> Result<TransferResult, String> {
    let (send, receive) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(window)
        .set_title("选择要上传的文件（不会覆盖远程同名文件）")
        .pick_file(move |path| {
            let _ = send.send(path);
        });
    let chosen = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(TransferResult::Cancelled),
        result = receive => result.map_err(|_| "无法打开文件选择对话框。")?,
    };
    let Some(chosen) = chosen else {
        return Ok(TransferResult::Cancelled);
    };
    let path = chosen.into_path().map_err(|_| "请选择本机文件。")?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("本机文件名不是有效的 UTF-8 名称。")?;
    if !path.is_absolute() {
        return Err("本机文件路径无效。".into());
    }
    report_progress(progress, 0, None, Some(name))?;
    let file = open_upload_source(path.as_path()).await?;
    let size = file
        .metadata()
        .await
        .map_err(|_| "无法读取本机文件属性。")?
        .len();
    report_progress(progress, 0, Some(size), Some(name))?;
    let temporary = format!(".openshell-upload-{}.part", Uuid::new_v4());
    let mut last = Instant::now();
    let saved = client
        .upload(
            directory,
            name,
            &temporary,
            file,
            size,
            cancel.cancelled(),
            |received| {
                if last.elapsed() >= PROGRESS_INTERVAL || received == size {
                    report_progress(progress, received, Some(size), Some(name))?;
                    last = Instant::now();
                }
                Ok(())
            },
        )
        .await?;
    Ok(if saved {
        TransferResult::Saved {
            name: Some(name.into()),
        }
    } else {
        TransferResult::Cancelled
    })
}

async fn open_upload_source(path: &Path) -> Result<tokio::fs::File, String> {
    let metadata = tokio::fs::symlink_metadata(path)
        .await
        .map_err(|_| "无法读取本机文件属性。")?;
    if !metadata.is_file() {
        return Err("请选择普通文件，不支持目录或符号链接。".into());
    }
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| "无法打开本机文件。")?;
    if !file
        .metadata()
        .await
        .map_err(|_| "无法读取本机文件属性。")?
        .is_file()
    {
        return Err("选中的本机文件已变化。".into());
    }
    Ok(file)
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
    report_progress(channel, received, total, None)
}

fn report_progress(
    channel: &Channel<Progress>,
    received: u64,
    total: Option<u64>,
    name: Option<&str>,
) -> Result<(), String> {
    channel
        .send(Progress {
            received,
            total,
            name: name.map(str::to_owned),
        })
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

    #[test]
    fn jump_disconnect_cancels_only_its_sftp_connections_and_transfers() {
        let parent = CancellationToken::new();
        let first = Connection::new(Some(&parent));
        let second = Arc::new(Connection::new(Some(&parent)));
        let direct = Connection::new(None);
        let connections = Connections::default();
        let id = Uuid::new_v4();
        connections.0.lock().unwrap().insert(id, second.clone());
        let transfer = connection_token(&connections, id).unwrap();
        first.closed.cancel();
        assert!(!parent.is_cancelled());
        assert!(!transfer.is_cancelled());
        assert!(connections.get(id).is_ok());
        parent.cancel();
        assert!(transfer.is_cancelled());
        assert!(copy_connection_closed(Some(&second)));
        assert!(connections.get(id).is_err());
        assert!(!direct.closed.is_cancelled());
    }

    #[test]
    fn copy_disconnect_reports_endpoint_and_retryability_to_the_queue() {
        let before_copy =
            serde_json::to_value(copy_disconnected(true, false, true, Some(CANCELLED.into())))
                .unwrap();
        assert_eq!(
            before_copy,
            serde_json::json!({
                "type": "disconnected", "message": COPY_SOURCE_CLOSED,
                "sourceClosed": true, "targetClosed": false, "retryable": true,
            })
        );
        let during_copy = serde_json::to_value(copy_disconnected(
            false,
            true,
            false,
            Some("SFTP 操作超时。".into()),
        ))
        .unwrap();
        assert_eq!(
            during_copy,
            serde_json::json!({
                "type": "disconnected", "message": "SFTP 目标连接已关闭。 SFTP 操作超时。",
                "sourceClosed": false, "targetClosed": true, "retryable": false,
            })
        );
    }

    fn local(path: &Path) -> CopyEndpoint {
        let root = Arc::new(LocalRoot::new(path).unwrap());
        let path = path.canonicalize().unwrap();
        let dir = root.write_dir(path.to_str().unwrap()).unwrap();
        CopyEndpoint::Local {
            root,
            dir: Arc::new(dir),
        }
    }

    #[tokio::test]
    async fn copies_local_directory_tree_with_empty_folders_and_keeps_conflicts_safe() {
        let input = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(input.path().join("树/空目录")).unwrap();
        std::fs::write(input.path().join("树/源文件.txt"), b"payload").unwrap();
        let (from, to) = (local(input.path()), local(output.path()));
        let progress = Channel::new(|_| Ok(()));
        let cancel = CancellationToken::new();
        assert!(matches!(
            copy_entry(
                &from,
                &to,
                "树",
                Conflict::Ask,
                &cancel,
                &progress,
                &mut false
            )
            .await
            .unwrap(),
            CopyResult::Saved { .. }
        ));
        assert!(output.path().join("树/空目录").is_dir());
        assert_eq!(
            std::fs::read(output.path().join("树/源文件.txt")).unwrap(),
            b"payload"
        );
        assert!(matches!(
            copy_entry(
                &from,
                &to,
                "树",
                Conflict::Ask,
                &cancel,
                &progress,
                &mut false
            )
            .await
            .unwrap(),
            CopyResult::Conflict {
                can_replace: false,
                ..
            }
        ));
        assert!(
            matches!(copy_entry(&from, &to, "树", Conflict::KeepBoth, &cancel, &progress, &mut false).await.unwrap(), CopyResult::Saved { name } if name == "树 (1)")
        );
        assert_eq!(
            std::fs::read(output.path().join("树 (1)/源文件.txt")).unwrap(),
            b"payload"
        );
        let inside = from
            .child("树")
            .await
            .unwrap()
            .child("空目录")
            .await
            .unwrap();
        assert!(copy_entry(
            &from,
            &inside,
            "树",
            Conflict::Ask,
            &cancel,
            &progress,
            &mut false
        )
        .await
        .is_err());
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn incomplete_or_cancelled_recursive_copy_does_not_publish_or_leave_staging() {
        let input = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let folder = input.path().join("tree");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("a.txt"), b"payload").unwrap();
        std::os::unix::fs::symlink(folder.join("a.txt"), folder.join("z")).unwrap();
        let (from, to) = (local(input.path()), local(output.path()));
        let progress = Channel::new(|_| Ok(()));
        let cancel = CancellationToken::new();
        assert!(copy_entry(
            &from,
            &to,
            "tree",
            Conflict::Ask,
            &cancel,
            &progress,
            &mut false
        )
        .await
        .is_err());
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 0);
        std::fs::remove_file(folder.join("z")).unwrap();
        let token = cancel.clone();
        let progress = Channel::new(move |response| {
            if let tauri::ipc::InvokeResponseBody::Json(body) = response {
                if body.contains("a.txt") {
                    token.cancel();
                }
            }
            Ok(())
        });
        assert!(matches!(
            copy_entry(
                &from,
                &to,
                "tree",
                Conflict::Ask,
                &cancel,
                &progress,
                &mut false
            )
            .await
            .unwrap(),
            CopyResult::Cancelled
        ));
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn distinguishes_cleaned_read_failure_from_a_publish_attempt() {
        let output = tempfile::tempdir().unwrap();
        let target = local(output.path());
        let cancel = CancellationToken::new();
        let progress = Channel::new(|_| Ok(()));
        let mut may_have_written = false;
        let result = write_copy(
            &target,
            "target.txt",
            Some(2),
            &cancel,
            &progress,
            false,
            &mut may_have_written,
            |offset| {
                ready(if offset == 0 {
                    Ok(Some(vec![42]))
                } else {
                    Err("源连接已断开。".into())
                })
            },
        )
        .await;
        assert!(result.is_err());
        assert!(!may_have_written);
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 0);

        std::fs::write(output.path().join("target.txt"), b"original").unwrap();
        let result = write_copy(
            &target,
            "target.txt",
            Some(1),
            &cancel,
            &progress,
            false,
            &mut may_have_written,
            |offset| ready(Ok((offset == 0).then_some(vec![42]))),
        )
        .await;
        assert!(result.is_err());
        assert!(may_have_written);
        assert_eq!(
            std::fs::read(output.path().join("target.txt")).unwrap(),
            b"original"
        );
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 1);
    }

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
