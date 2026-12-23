use crate::{
    Auth, Endpoint, Error, HostTrust, HostVerifier, OPEN_TIMEOUT, TransportGuard, authenticate,
};
use russh::{ChannelMsg, client};
use russh_sftp::{
    client::{RawSftpSession, error::Error as ProtocolError, rawsession::PendingWrite},
    extensions::POSIX_RENAME,
    protocol::{FileAttributes, FileType, OpenFlags, SftpHandle, StatusCode, VERSION},
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, VecDeque},
    net::SocketAddr,
    sync::Mutex,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    time::{Instant, timeout, timeout_at},
};

const MAX_ENTRIES: usize = 2_000;
const MAX_PATH: usize = 4096;
const CHUNK_SIZE: usize = 32 * 1024;
const MAX_PENDING_WRITES: usize = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Sftp {
    protocol: RawSftpSession,
    transport: client::Handle<HostVerifier>,
    guard: Mutex<Option<TransportGuard>>,
    peer: Option<SocketAddr>,
    host: String,
    port: u16,
    fingerprint: String,
    atomic_replace: bool,
}

pub struct RemoteFile {
    handle: SftpHandle,
    pub size: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct Directory {
    pub path: String,
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct Entry {
    pub name: String,
    pub kind: EntryKind,
    pub size: Option<u64>,
    pub modified: Option<u32>,
    pub permissions: Option<u32>,
    pub symlink: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Directory,
    File,
    Other,
}

#[derive(Debug, PartialEq, Eq)]
pub struct DeleteSnapshot {
    pub kind: EntryKind,
    size: Option<u64>,
    modified: Option<u32>,
    permissions: Option<u32>,
    uid: Option<u32>,
    gid: Option<u32>,
}

#[derive(Debug)]
pub struct UploadError {
    pub message: String,
    pub cleaned_before_publish: bool,
}

impl From<&str> for UploadError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl From<String> for UploadError {
    fn from(message: String) -> Self {
        Self {
            message,
            cleaned_before_publish: false,
        }
    }
}

#[derive(Debug)]
pub struct DeleteError {
    pub message: String,
    pub outcome_unknown: bool,
}

impl DeleteError {
    fn before_write(message: String) -> Self {
        Self {
            message,
            outcome_unknown: false,
        }
    }
}

pub async fn open(endpoint: Endpoint, auth: Auth, trust: HostTrust) -> Result<Sftp, Error> {
    open_via(endpoint, auth, trust, None, None).await
}

pub async fn open_via(
    endpoint: Endpoint,
    auth: Auth,
    trust: HostTrust,
    jump: Option<crate::JumpHost>,
    proxy: Option<crate::Proxy>,
) -> Result<Sftp, Error> {
    timeout(OPEN_TIMEOUT, async {
        let host = endpoint.host.clone();
        let port = endpoint.port;
        let options = crate::SessionOptions {
            jump,
            proxy,
            ..Default::default()
        };
        let (transport, fingerprint, guard) =
            authenticate(endpoint, auth, trust, options, &mut |_| {}).await?;
        let peer = match &guard {
            TransportGuard::Tcp {
                socket,
                proxied: false,
            } => socket.0.peer_addr().ok(),
            TransportGuard::Tcp { proxied: true, .. } | TransportGuard::Jump { .. } => None,
        };
        let mut channel = transport
            .channel_open_session()
            .await
            .map_err(|_| Error::ChannelOpenFailed)?;
        channel.request_subsystem(true, "sftp").await?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => break,
                Some(ChannelMsg::Failure | ChannelMsg::Eof | ChannelMsg::Close) | None => {
                    return Err(Error::SftpRejected);
                }
                _ => {}
            }
        }
        let protocol = RawSftpSession::new(channel.into_stream());
        let version = protocol.init().await.map_err(|_| Error::SftpHandshake)?;
        if version.version != VERSION {
            return Err(Error::SftpHandshake);
        }
        Ok(Sftp {
            protocol,
            transport,
            guard: Mutex::new(Some(guard)),
            peer,
            host,
            port,
            fingerprint,
            atomic_replace: version
                .extensions
                .get(POSIX_RENAME)
                .is_some_and(|value| value == "1"),
        })
    })
    .await
    .map_err(|_| Error::SetupTimeout)?
}

impl Sftp {
    pub fn same_server(&self, other: &Self) -> bool {
        match (self.peer, other.peer) {
            (Some(this), Some(that)) => this == that,
            // Jumps and proxies resolve names remotely; aliases may address the same files.
            _ => {
                self.fingerprint == other.fingerprint
                    || (self.port == other.port && self.host.eq_ignore_ascii_case(&other.host))
            }
        }
    }

    pub fn can_replace(&self) -> bool {
        self.atomic_replace
    }

    pub fn is_closed(&self) -> bool {
        self.guard.lock().unwrap().is_none() || self.transport.is_closed()
    }

    fn abandon(&self) {
        self.guard.lock().unwrap().take();
    }

    pub async fn resolve_path(&self, requested: &str) -> Result<String, String> {
        check_path(requested)?;
        let mut resolved = self.request(self.protocol.realpath(requested)).await?.files;
        if resolved.len() != 1 {
            return Err("服务器未返回有效的目录路径。".into());
        }
        let path = resolved
            .pop()
            .unwrap()
            .filename
            .into_string()
            .map_err(|_| "此目录路径不是 UTF-8。")?;
        check_path(&path)?;
        if !path.starts_with('/') {
            return Err("服务器未返回绝对目录路径。".into());
        }
        Ok(path)
    }

    pub async fn list(&self, requested: &str) -> Result<Directory, String> {
        self.list_directory(requested, false).await
    }

    pub async fn list_delete_directory(&self, path: &str) -> Result<Directory, String> {
        self.list_directory(path, true).await
    }

    async fn list_directory(&self, requested: &str, checked: bool) -> Result<Directory, String> {
        timeout(REQUEST_TIMEOUT, async {
            let path = if checked {
                self.check_delete_directory(requested).await?;
                requested.to_owned()
            } else {
                self.resolve_path(requested).await?
            };
            let handle = self
                .protocol
                .opendir(path.as_str())
                .await
                .map_err(protocol_error)?
                .handle;
            let directory = self.read_directory(path, &handle, checked).await;
            let closed = self.close_handle(&handle).await;
            let directory = directory?;
            closed?;
            Ok(directory)
        })
        .await
        .map_err(|_| {
            self.abandon();
            "读取目录超时，请重新连接。"
        })?
    }

    async fn read_directory(
        &self,
        path: String,
        handle: &SftpHandle,
        checked: bool,
    ) -> Result<Directory, String> {
        let mut entries = BTreeMap::new();
        let mut truncated = false;
        let mut scanned = 0;
        'pages: loop {
            let files = match self.protocol.readdir(handle).await {
                Ok(page) if !page.files.is_empty() => page.files,
                Ok(_) => {
                    truncated |= checked;
                    break;
                }
                Err(ProtocolError::Status(status)) if status.status_code == StatusCode::Eof => {
                    break;
                }
                Err(error) => return Err(protocol_error(error)),
            };
            for file in files {
                scanned += 1;
                if scanned > MAX_ENTRIES + 2 {
                    truncated = true;
                    break 'pages;
                }
                let Ok(name) = file.filename.into_string() else {
                    truncated = true;
                    continue;
                };
                if matches!(name.as_str(), "." | "..") {
                    continue;
                }
                if name.is_empty()
                    || name.len() > MAX_PATH
                    || name.contains('/')
                    || name.chars().any(char::is_control)
                    || entries.len() == MAX_ENTRIES
                {
                    truncated = true;
                    continue;
                }
                let kind = match file.attrs.file_type() {
                    FileType::Dir => EntryKind::Directory,
                    FileType::File => EntryKind::File,
                    _ => EntryKind::Other,
                };
                if entries
                    .insert(
                        name,
                        (
                            kind,
                            file.attrs.size,
                            file.attrs.mtime,
                            file.attrs.permissions,
                            file.attrs.file_type().is_symlink(),
                        ),
                    )
                    .is_some()
                {
                    truncated = true;
                }
            }
        }
        let mut entries: Vec<_> = entries
            .into_iter()
            .map(
                |(name, (kind, size, modified, permissions, symlink))| Entry {
                    name,
                    kind,
                    size,
                    modified,
                    permissions,
                    symlink,
                },
            )
            .collect();
        entries.sort_by_key(|entry| entry.kind != EntryKind::Directory);
        Ok(Directory {
            path,
            entries,
            truncated,
        })
    }

    pub async fn create_directory(&self, directory: &str, name: &str) -> Result<(), String> {
        self.mkdir(directory, name, None).await
    }

    pub async fn create_private_directory(
        &self,
        directory: &str,
        name: &str,
    ) -> Result<(), String> {
        self.mkdir(directory, name, Some(0o700)).await
    }

    async fn mkdir(
        &self,
        directory: &str,
        name: &str,
        permissions: Option<u32>,
    ) -> Result<(), String> {
        let path = child_path(directory, name)?;
        self.require_missing(&path).await?;
        self.request(self.protocol.mkdir(
            path,
            FileAttributes {
                permissions,
                ..FileAttributes::empty()
            },
        ))
        .await?;
        Ok(())
    }

    pub async fn entry_kind(&self, path: &str) -> Result<Option<EntryKind>, String> {
        check_path(path)?;
        Ok(self
            .file_lookup(self.protocol.lstat(path))
            .await?
            .map(|stat| match stat.attrs.file_type() {
                FileType::Dir => EntryKind::Directory,
                FileType::File => EntryKind::File,
                _ => EntryKind::Other,
            }))
    }

    pub async fn check_delete_directory(&self, path: &str) -> Result<(), String> {
        if !path.starts_with('/')
            || (path != "/"
                && path[1..]
                    .split('/')
                    .any(|name| matches!(name, "" | "." | "..") || name.contains(['\\', ':'])))
            || self.resolve_path(path).await? != path
            || self.entry_kind(path).await? != Some(EntryKind::Directory)
        {
            return Err("远程文件夹已变化，或路径经过链接。".into());
        }
        Ok(())
    }

    pub async fn delete_snapshot(
        &self,
        directory: &str,
        name: &str,
    ) -> Result<DeleteSnapshot, String> {
        let path = child_path(directory, name)?;
        let attrs = self.request(self.protocol.lstat(path)).await?.attrs;
        let kind = match attrs.file_type() {
            FileType::Dir => EntryKind::Directory,
            FileType::File => EntryKind::File,
            _ => return Err("仅支持删除普通文件和文件夹，不跟随链接。".into()),
        };
        if attrs.mtime.is_none() || (kind == EntryKind::File && attrs.size.is_none()) {
            return Err("服务器未返回安全删除所需的条目属性。".into());
        }
        Ok(DeleteSnapshot {
            kind,
            size: attrs.size,
            modified: attrs.mtime,
            permissions: attrs.permissions,
            uid: attrs.uid,
            gid: attrs.gid,
        })
    }

    pub async fn delete_checked(
        &self,
        directory: &str,
        name: &str,
        expected: &DeleteSnapshot,
        cancelled: impl FnOnce() -> bool,
    ) -> Result<(), DeleteError> {
        let path = child_path(directory, name).map_err(DeleteError::before_write)?;
        self.check_delete_directory(directory)
            .await
            .map_err(DeleteError::before_write)?;
        let current = self
            .delete_snapshot(directory, name)
            .await
            .map_err(DeleteError::before_write)?;
        // Deleting children changes the directory's size and modification time.
        if current.kind != expected.kind
            || current.permissions != expected.permissions
            || current.uid != expected.uid
            || current.gid != expected.gid
            || (current.kind == EntryKind::File && current != *expected)
        {
            return Err(DeleteError::before_write("远程条目已变化。".into()));
        }
        if cancelled() {
            return Err(DeleteError::before_write("SFTP 连接已关闭。".into()));
        }
        // SFTP v3 has no handle-relative REMOVE/RMDIR; the server resolves the checked path again.
        let result = if expected.kind == EntryKind::Directory {
            timeout(REQUEST_TIMEOUT, self.protocol.rmdir(path)).await
        } else {
            timeout(REQUEST_TIMEOUT, self.protocol.remove(path)).await
        };
        match result {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(error)) => {
                let outcome_unknown = !matches!(&error, ProtocolError::Status(status) if matches!(
                    status.status_code,
                    StatusCode::NoSuchFile | StatusCode::PermissionDenied | StatusCode::Failure | StatusCode::OpUnsupported
                ));
                if outcome_unknown {
                    self.abandon();
                }
                Err(DeleteError {
                    message: protocol_error(error),
                    outcome_unknown,
                })
            }
            Err(_) => {
                self.abandon();
                Err(DeleteError {
                    message: "删除请求未收到服务器确认。".into(),
                    outcome_unknown: true,
                })
            }
        }
    }

    pub async fn delete(&self, directory: &str, name: &str) -> Result<(), String> {
        let path = child_path(directory, name)?;
        match self.entry_kind(&path).await? {
            Some(EntryKind::Directory) => self.request(self.protocol.rmdir(path)).await?,
            Some(EntryKind::File) => self.request(self.protocol.remove(path)).await?,
            Some(EntryKind::Other) => return Err("只能删除普通文件和空文件夹。".into()),
            None => return Err("远程条目不存在。".into()),
        };
        Ok(())
    }

    pub async fn rename(&self, directory: &str, name: &str, new_name: &str) -> Result<(), String> {
        let source = child_path(directory, name)?;
        let target = child_path(directory, new_name)?;
        if !matches!(
            self.entry_kind(&source).await?,
            Some(EntryKind::Directory | EntryKind::File)
        ) {
            return Err("只能重命名普通文件和目录。".into());
        }
        self.rename_no_replace(&source, &target).await
    }

    pub async fn upload(
        &self,
        directory: &str,
        name: &str,
        temporary_name: &str,
        source: impl AsyncRead + Unpin + Send,
        size: u64,
        cancel: impl std::future::Future<Output = ()> + Send,
        report: impl FnMut(u64) -> Result<(), String> + Send,
    ) -> Result<bool, String> {
        self.upload_reader(
            directory,
            name,
            temporary_name,
            source,
            size,
            cancel,
            report,
            false,
            std::future::ready(Ok(())),
        )
        .await
    }

    pub async fn upload_replacing_checked(
        &self,
        directory: &str,
        name: &str,
        temporary_name: &str,
        source: impl AsyncRead + Unpin + Send,
        size: u64,
        cancel: impl std::future::Future<Output = ()> + Send,
        report: impl FnMut(u64) -> Result<(), String> + Send,
        verify: impl std::future::Future<Output = Result<(), String>> + Send,
    ) -> Result<bool, String> {
        self.upload_reader(
            directory,
            name,
            temporary_name,
            source,
            size,
            cancel,
            report,
            true,
            verify,
        )
        .await
    }

    async fn upload_reader(
        &self,
        directory: &str,
        name: &str,
        temporary_name: &str,
        source: impl AsyncRead + Unpin + Send,
        size: u64,
        cancel: impl std::future::Future<Output = ()> + Send,
        report: impl FnMut(u64) -> Result<(), String> + Send,
        replace: bool,
        verify: impl std::future::Future<Output = Result<(), String>> + Send,
    ) -> Result<bool, String> {
        let source = tokio::sync::Mutex::new(source);
        self.upload_chunks(
            directory,
            name,
            temporary_name,
            Some(size),
            cancel,
            |_| async {
                let mut buffer = vec![0; CHUNK_SIZE];
                let len = source
                    .lock()
                    .await
                    .read(&mut buffer)
                    .await
                    .map_err(|_| "无法读取源文件。")?;
                buffer.truncate(len);
                Ok((len != 0).then_some(buffer))
            },
            report,
            replace,
            verify,
        )
        .await
        .map_err(|error| error.message)
    }

    pub async fn upload_chunks<F>(
        &self,
        directory: &str,
        name: &str,
        temporary_name: &str,
        size: Option<u64>,
        cancel: impl std::future::Future<Output = ()> + Send,
        mut read: impl FnMut(u64) -> F + Send,
        mut report: impl FnMut(u64) -> Result<(), String> + Send,
        replace: bool,
        verify: impl std::future::Future<Output = Result<(), String>> + Send,
    ) -> Result<bool, UploadError>
    where
        F: std::future::Future<Output = Result<Option<Vec<u8>>, String>> + Send,
    {
        let target = child_path(directory, name)?;
        let temporary = child_path(directory, temporary_name)?;
        let mut cancel = std::pin::pin!(cancel);
        let permissions = if replace {
            if !self.atomic_replace {
                return Err("此服务器不支持原子替换，可保留两个文件。".into());
            }
            let attrs = self
                .request(self.protocol.lstat(target.as_str()))
                .await?
                .attrs;
            if !attrs.file_type().is_file() {
                return Err("只能替换普通文件。".into());
            }
            let mode = attrs
                .permissions
                .ok_or("远程文件未提供权限属性，未替换。")?;
            if mode & 0o7000 != 0 {
                return Err("不替换带特殊权限的远程文件，可保留两份。".into());
            }
            Some(attrs)
        } else {
            self.require_missing(&target).await?;
            None
        };
        if cancelled(&mut cancel).await {
            return Ok(false);
        }
        let open = self.protocol.open(
            temporary.as_str(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            FileAttributes {
                permissions: Some(0o600),
                ..FileAttributes::empty()
            },
        );
        let handle = match timeout(REQUEST_TIMEOUT, open).await {
            Ok(Ok(file)) => file.handle,
            Ok(Err(ProtocolError::Status(status))) => {
                return Err(protocol_error(ProtocolError::Status(status)).into());
            }
            _ => {
                self.abandon();
                return Err(format!(
                    "无法确认远程临时文件是否已创建，重新连接后请检查 {temporary}。"
                )
                .into());
            }
        };
        let mut pending: VecDeque<(u64, Instant, PendingWrite)> =
            VecDeque::with_capacity(MAX_PENDING_WRITES);
        let mut unsettled = false;
        let copy = async {
            let mut sent = 0u64;
            let mut next_chunk = std::pin::pin!(read(sent));
            let mut eof = false;
            while !eof || !pending.is_empty() {
                tokio::select! {
                    biased;
                    _ = cancel.as_mut() => return Ok(false),
                    ack = async {
                        let (_, deadline, write) = pending.front_mut().unwrap();
                        timeout_at(*deadline, write).await
                    }, if !pending.is_empty() => {
                        let (confirmed, _, _) = pending.pop_front().unwrap();
                        match ack {
                            Ok(Ok(_)) => report(confirmed)?,
                            Ok(Err(error)) => {
                                unsettled = !matches!(error, ProtocolError::Status(_));
                                return Err(protocol_error(error));
                            }
                            Err(_) => {
                                unsettled = true;
                                return Err("SFTP 操作超时。".into());
                            }
                        }
                    }
                    chunk = &mut next_chunk, if !eof && pending.len() < MAX_PENDING_WRITES => {
                        let Some(bytes) = chunk? else {
                            eof = true;
                            continue;
                        };
                        let next = sent
                            .checked_add(bytes.len() as u64)
                            .filter(|next| size.is_none_or(|size| *next <= size))
                            .ok_or("传输期间源文件大小发生变化，请重试。")?;
                        let deadline = Instant::now() + REQUEST_TIMEOUT;
                        let write = self.protocol
                            .write_nowait(handle.as_bytes(), sent, &bytes)
                            .map_err(protocol_error)?;
                        pending.push_back((next, deadline, write));
                        sent = next;
                        next_chunk.set(read(sent));
                    }
                }
            }
            tokio::select! {
                biased;
                _ = cancel.as_mut() => Ok(false),
                result = async {
                    if size.is_some_and(|size| sent != size) {
                        return Err("传输期间源文件大小发生变化，请重试。".into());
                    }
                    if let Some(original) = &permissions {
                        let attrs = self.request(self.protocol.fstat(&handle)).await?.attrs;
                        if original.uid != attrs.uid || original.gid != attrs.gid {
                            return Err("无法保持远程文件的所有者和用户组，未替换。".into());
                        }
                        self.request(self.protocol.fsetstat(
                            &handle,
                            FileAttributes {
                                permissions: original.permissions.map(|mode| mode & 0o777),
                                ..FileAttributes::empty()
                            },
                        ))
                        .await?;
                    }
                    Ok::<_, String>(true)
                } => result,
            }
        };
        let copied = copy.await;
        // Do not close the staging handle while the server may still be writing to it.
        while let Some((_, deadline, write)) = pending.pop_front() {
            match timeout_at(deadline, write).await {
                Ok(Ok(_)) | Ok(Err(ProtocolError::Status(_))) => {}
                _ => unsettled = true,
            }
        }
        if unsettled {
            self.abandon();
            let reason = copied.err().unwrap_or_else(|| "上传已取消。".into());
            return Err(format!(
                "{reason} 无法确认远程临时文件的写入已结束，重新连接后请检查 {temporary}。"
            )
            .into());
        }
        let mut publish_attempted = false;
        let closed = self.request(self.protocol.close(&handle)).await;
        let close_failed = closed.is_err();
        let result = match copied.and_then(|completed| closed.map(|_| completed)) {
            Ok(true) => {
                async {
                    if replace {
                        let current = self
                            .request(self.protocol.lstat(target.as_str()))
                            .await?
                            .attrs;
                        let original = permissions
                            .as_ref()
                            .expect("replacement has original attributes");
                        if !current.file_type().is_file()
                            || current.uid != original.uid
                            || current.gid != original.gid
                            || current.permissions != original.permissions
                            || current.size != original.size
                            || current.mtime != original.mtime
                        {
                            return Err("远程文件已变化，未替换。".into());
                        }
                        if cancelled(&mut cancel).await {
                            return Ok(false);
                        }
                        verify.await?;
                    } else {
                        self.require_missing(&target).await?;
                    }
                    if cancelled(&mut cancel).await {
                        return Ok(false);
                    }
                    // A missing staging path after RENAME does not prove the target was untouched.
                    publish_attempted = true;
                    if replace {
                        self.request(
                            self.protocol
                                .posix_rename(temporary.as_str(), target.as_str()),
                        )
                        .await?;
                    } else {
                        self.request(self.protocol.rename(temporary.as_str(), target.as_str()))
                            .await?;
                    }
                    Ok(true)
                }
                .await
            }
            Ok(_) => Ok(false),
            Err(error) => Err(error),
        };
        if matches!(result, Ok(true)) {
            return Ok(true);
        }
        let removed = self.request(self.protocol.remove(temporary.as_str())).await;
        if close_failed {
            self.abandon();
        }
        if let Err(error) = removed {
            let reason = result.err().unwrap_or_else(|| "上传已取消。".into());
            return Err(
                format!("{reason} 无法确认远程临时文件 {temporary} 已清理：{error}").into(),
            );
        }
        result.map_err(|message| UploadError {
            message,
            cleaned_before_publish: !publish_attempted && !close_failed,
        })
    }

    async fn rename_no_replace(&self, source: &str, target: &str) -> Result<(), String> {
        self.require_missing(target).await?;
        // Standard SFTP v3 RENAME rejects existing destinations, unlike posix-rename.
        self.request(self.protocol.rename(source, target)).await?;
        Ok(())
    }

    async fn require_missing(&self, path: &str) -> Result<(), String> {
        if self.file_lookup(self.protocol.lstat(path)).await?.is_some() {
            return Err("远程目录已存在同名条目，未覆盖。".into());
        }
        Ok(())
    }

    async fn file_lookup<T>(
        &self,
        request: impl std::future::Future<Output = Result<T, ProtocolError>>,
    ) -> Result<Option<T>, String> {
        match timeout(REQUEST_TIMEOUT, request).await {
            Ok(Ok(reply)) => Ok(Some(reply)),
            Ok(Err(ProtocolError::Status(status)))
                if status.status_code == StatusCode::NoSuchFile =>
            {
                Ok(None)
            }
            Ok(Err(error)) => Err(protocol_error(error)),
            Err(_) => Err("SFTP 操作超时。".into()),
        }
    }

    pub async fn open_file(&self, path: &str) -> Result<RemoteFile, String> {
        check_path(path)?;
        let info = self.request(self.protocol.lstat(path)).await?.attrs;
        if !info.file_type().is_file() {
            return Err("只能下载普通文件。".into());
        }
        let handle = self
            .request(
                self.protocol
                    .open(path, OpenFlags::READ, FileAttributes::empty()),
            )
            .await?
            .handle;
        match self.request(self.protocol.fstat(&handle)).await {
            Ok(stat) if stat.attrs.file_type().is_file() => Ok(RemoteFile {
                handle,
                size: stat.attrs.size,
            }),
            result => {
                self.close_handle(&handle).await?;
                result?;
                Err("远程文件已变化，无法作为普通文件下载。".into())
            }
        }
    }

    pub async fn read_chunk(
        &self,
        file: &RemoteFile,
        offset: u64,
    ) -> Result<Option<Vec<u8>>, String> {
        match timeout(
            REQUEST_TIMEOUT,
            self.protocol.read(&file.handle, offset, CHUNK_SIZE as u32),
        )
        .await
        {
            Ok(Ok(chunk)) if !chunk.data.is_empty() && chunk.data.len() <= CHUNK_SIZE => {
                Ok(Some(chunk.data))
            }
            Ok(Ok(_)) => Err("服务器返回了无效的文件数据。".into()),
            Ok(Err(ProtocolError::Status(status))) if status.status_code == StatusCode::Eof => {
                Ok(None)
            }
            Ok(Err(error)) => Err(protocol_error(error)),
            Err(_) => Err("读取远程文件超时。".into()),
        }
    }

    pub async fn close_file(&self, file: RemoteFile) -> Result<(), String> {
        self.close_handle(&file.handle).await
    }

    async fn close_handle(&self, handle: &SftpHandle) -> Result<(), String> {
        let result = self.request(self.protocol.close(handle)).await.map(|_| ());
        if result.is_err() {
            self.abandon();
        }
        result
    }

    async fn request<T>(
        &self,
        request: impl std::future::Future<Output = Result<T, ProtocolError>>,
    ) -> Result<T, String> {
        timeout(REQUEST_TIMEOUT, request)
            .await
            .map_err(|_| "SFTP 操作超时。")?
            .map_err(protocol_error)
    }
}

async fn cancelled(cancel: &mut std::pin::Pin<&mut impl std::future::Future<Output = ()>>) -> bool {
    tokio::select! {
        biased;
        _ = cancel.as_mut() => true,
        _ = std::future::ready(()) => false,
    }
}

pub fn child_path(directory: &str, name: &str) -> Result<String, String> {
    if !directory.starts_with('/')
        || matches!(name, "" | "." | "..")
        || name.contains(['/', '\\', ':'])
    {
        return Err("远程目录或名称无效。".into());
    }
    let path = format!("{}/{name}", directory.trim_end_matches('/'));
    check_path(&path)?;
    Ok(path)
}

fn check_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > MAX_PATH || path.chars().any(char::is_control) {
        return Err("远程路径无效或包含不支持的字符。".into());
    }
    Ok(())
}

fn protocol_error(error: ProtocolError) -> String {
    match error {
        ProtocolError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => "远程文件或目录不存在。",
            StatusCode::PermissionDenied => "没有权限访问远程文件或目录。",
            StatusCode::NoConnection | StatusCode::ConnectionLost => "SFTP 连接已断开。",
            StatusCode::OpUnsupported => "服务器不支持此 SFTP 操作。",
            _ => "服务器未能完成 SFTP 操作。",
        },
        ProtocolError::Timeout => "SFTP 响应超时。",
        _ => "无法读取 SFTP 响应。",
    }
    .into()
}
