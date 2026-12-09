use crate::{
    Auth, Endpoint, Error, HostTrust, HostVerifier, OPEN_TIMEOUT, SocketGuard, authenticate,
};
use russh::{ChannelMsg, client};
use russh_sftp::{
    client::{RawSftpSession, error::Error as ProtocolError},
    protocol::{FileAttributes, FileType, OpenFlags, SftpHandle, StatusCode, VERSION},
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    net::Shutdown,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::time::timeout;

const MAX_ENTRIES: usize = 2_000;
const MAX_PATH: usize = 4096;
const READ_SIZE: u32 = 32 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Sftp {
    protocol: RawSftpSession,
    transport: client::Handle<HostVerifier>,
    socket: SocketGuard,
    unusable: AtomicBool,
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Directory,
    File,
    Other,
}

pub async fn open(endpoint: Endpoint, auth: Auth, trust: HostTrust) -> Result<Sftp, Error> {
    timeout(OPEN_TIMEOUT, async {
        let (transport, _, socket) = authenticate(endpoint, auth, trust).await?;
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
            socket,
            unusable: AtomicBool::new(false),
        })
    })
    .await
    .map_err(|_| Error::SetupTimeout)?
}

impl Sftp {
    pub fn is_closed(&self) -> bool {
        self.unusable.load(Ordering::Relaxed) || self.transport.is_closed()
    }

    fn abandon(&self) {
        self.unusable.store(true, Ordering::Relaxed);
        let _ = self.socket.0.shutdown(Shutdown::Both);
    }

    pub async fn list(&self, requested: &str) -> Result<Directory, String> {
        check_path(requested)?;
        timeout(REQUEST_TIMEOUT, async {
            let mut resolved = self
                .protocol
                .realpath(requested)
                .await
                .map_err(protocol_error)?
                .files;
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
            let handle = self
                .protocol
                .opendir(path.as_str())
                .await
                .map_err(protocol_error)?
                .handle;
            let directory = self.read_directory(path, &handle).await;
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

    async fn read_directory(&self, path: String, handle: &SftpHandle) -> Result<Directory, String> {
        let mut entries = BTreeMap::new();
        let mut truncated = false;
        let mut scanned = 0;
        'pages: loop {
            let files = match self.protocol.readdir(handle).await {
                Ok(page) if !page.files.is_empty() => page.files,
                Ok(_) => break,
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
                entries.entry(name).or_insert((kind, file.attrs.size));
            }
        }
        let mut entries: Vec<_> = entries
            .into_iter()
            .map(|(name, (kind, size))| Entry { name, kind, size })
            .collect();
        entries.sort_by_key(|entry| entry.kind != EntryKind::Directory);
        Ok(Directory {
            path,
            entries,
            truncated,
        })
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
            self.protocol.read(&file.handle, offset, READ_SIZE),
        )
        .await
        {
            Ok(Ok(chunk)) if !chunk.data.is_empty() && chunk.data.len() <= READ_SIZE as usize => {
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
