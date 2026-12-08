use openshell_ssh::Endpoint;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, Metadata, OpenOptions, TryLockError},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, Semaphore};
use uuid::Uuid;

const MAX_LOG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_LOGS: usize = 128;
const MAX_HEADER_BYTES: usize = 4096;
const QUEUE_SIZE: usize = 8;
const MAX_BATCH_BYTES: usize = 64 * 1024;
const MAX_RECORDERS: usize = 16;

const STORAGE_LIMIT: &str = "会话日志已达本地存储上限。删除不再需要的日志后，可为新会话启用记录。";
const LOG_LIMIT: &str = "本次会话日志已达 4 MiB 上限，已停止记录。";
const DISK_ERROR: &str = "无法写入本地会话日志，已停止记录。";
const QUEUE_LIMIT: &str = "日志写入未能跟上远端输出，已停止记录；终端仍可使用。";
const RECORDER_LIMIT: &str = "本地日志写入任务过多，本次连接未启用记录。";
const READ_ERROR: &str = "无法读取本地会话日志。";
const DELETE_ERROR: &str = "无法删除本地会话日志。";
const NOT_FOUND: &str = "找不到该会话日志。";
const ACTIVE: &str = "该会话日志仍在记录，无法删除。";

#[derive(Clone)]
pub(crate) struct SessionLogs {
    root: PathBuf,
    workers: Arc<Semaphore>,
}

#[derive(Deserialize, Serialize)]
struct Header {
    host: String,
    port: u16,
    username: String,
    started_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogSummary {
    id: Uuid,
    host: String,
    port: u16,
    username: String,
    started_at: u64,
    size_bytes: u64,
    active: bool,
}

pub(crate) struct Recorder {
    sender: Option<mpsc::Sender<Vec<u8>>>,
    warn: Arc<dyn Fn(&'static str) + Send + Sync>,
}

struct LogFile {
    file: File,
    _active_lock: File,
    bytes: u64,
}

impl SessionLogs {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            workers: Arc::new(Semaphore::new(MAX_RECORDERS)),
        }
    }

    pub(crate) fn record(
        &self,
        endpoint: &Endpoint,
        warning: impl Fn(&'static str) + Send + Sync + 'static,
    ) -> Option<Recorder> {
        let Ok(permit) = self.workers.clone().try_acquire_owned() else {
            warning(RECORDER_LIMIT);
            return None;
        };
        let header = Header {
            host: escape_label(&endpoint.host),
            port: endpoint.port,
            username: escape_label(&endpoint.username),
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };
        let (sender, rx) = mpsc::channel(QUEUE_SIZE);
        let warned = AtomicBool::new(false);
        let warn = Arc::new(move |message| {
            if !warned.swap(true, Ordering::Relaxed) {
                warning(message);
            }
        });
        let logs = self.clone();
        let warn_worker = Arc::clone(&warn);
        let worker = std::thread::Builder::new()
            .name("session-log".into())
            .spawn(move || {
                let _permit = permit;
                if let Err(message) = logs.write_session(header, rx) {
                    warn_worker(message);
                }
            });
        if worker.is_err() {
            warn(DISK_ERROR);
            return None;
        }
        Some(Recorder {
            sender: Some(sender),
            warn,
        })
    }

    fn write_session(
        &self,
        header: Header,
        mut rx: mpsc::Receiver<Vec<u8>>,
    ) -> Result<(), &'static str> {
        let mut log = self.create(header)?;
        let mut text = LogText::default();
        while let Some(bytes) = rx.blocking_recv() {
            self.append(&mut log, &text.convert(&bytes))?;
        }
        self.append(&mut log, &text.finish())
    }

    fn create(&self, header: Header) -> Result<LogFile, &'static str> {
        let _lock = self.lock(true).map_err(|_| DISK_ERROR)?;
        let mut data = serde_json::to_vec(&header).map_err(|_| DISK_ERROR)?;
        data.push(b'\n');
        let (count, total) = self.usage().map_err(|_| DISK_ERROR)?;
        if count >= MAX_LOGS || (data.len() as u64) >= MAX_TOTAL_BYTES.saturating_sub(total) {
            return Err(STORAGE_LIMIT);
        }
        let id = Uuid::new_v4();
        let path = self.log_path(id);
        let marker = self.active_path(id);
        let mut file = create_private(&path, true).map_err(|_| DISK_ERROR)?;
        let result = (|| {
            file.write_all(&data)?;
            let active = create_private(&marker, true)?;
            active.lock()?;
            Ok::<_, io::Error>(active)
        })();
        match result {
            Ok(active) => Ok(LogFile {
                file,
                _active_lock: active,
                bytes: data.len() as u64,
            }),
            Err(_) => {
                drop(file);
                let _ = fs::remove_file(path);
                Err(DISK_ERROR)
            }
        }
    }

    fn append(&self, log: &mut LogFile, text: &str) -> Result<(), &'static str> {
        if text.is_empty() {
            return Ok(());
        }
        let _lock = self.lock(false).map_err(|_| DISK_ERROR)?;
        let (_, total) = self.usage().map_err(|_| DISK_ERROR)?;
        let log_remaining = MAX_LOG_BYTES.saturating_sub(log.bytes);
        let total_remaining = MAX_TOTAL_BYTES.saturating_sub(total);
        let remaining = log_remaining.min(total_remaining) as usize;
        let len = text.floor_char_boundary(text.len().min(remaining));
        log.file
            .write_all(&text.as_bytes()[..len])
            .map_err(|_| DISK_ERROR)?;
        log.bytes += len as u64;
        if len < text.len() {
            return Err(if log_remaining <= total_remaining {
                LOG_LIMIT
            } else {
                STORAGE_LIMIT
            });
        }
        Ok(())
    }

    pub(crate) fn list(&self) -> Result<Vec<LogSummary>, &'static str> {
        let Some(_lock) = self.lock(false).map_err(|_| READ_ERROR)? else {
            return Ok(Vec::new());
        };
        let mut logs = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(|_| READ_ERROR)? {
            let entry = entry.map_err(|_| READ_ERROR)?;
            let Some(id) = log_id(&entry.file_name()) else {
                continue;
            };
            let Some(metadata) = scoped_file(&entry.path()).map_err(|_| READ_ERROR)? else {
                continue;
            };
            let mut reader = BufReader::new(File::open(entry.path()).map_err(|_| READ_ERROR)?);
            let (header, header_size) = read_header(&mut reader).map_err(|_| READ_ERROR)?;
            logs.push(LogSummary {
                id,
                host: escape_label(&header.host),
                port: header.port,
                username: escape_label(&header.username),
                started_at: header.started_at,
                size_bytes: metadata.len().saturating_sub(header_size),
                active: self.is_active(id).map_err(|_| READ_ERROR)?,
            });
        }
        logs.sort_unstable_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(logs)
    }

    pub(crate) fn read(&self, id: Uuid) -> Result<String, &'static str> {
        let _lock = self.lock(false).map_err(|_| READ_ERROR)?.ok_or(NOT_FOUND)?;
        let path = self.log_path(id);
        let metadata = scoped_file(&path)
            .map_err(|_| READ_ERROR)?
            .ok_or(NOT_FOUND)?;
        if metadata.len() > MAX_LOG_BYTES {
            return Err(READ_ERROR);
        }
        let mut reader = BufReader::new(File::open(path).map_err(|_| READ_ERROR)?);
        read_header(&mut reader).map_err(|_| READ_ERROR)?;
        let mut data = Vec::new();
        reader
            .take(MAX_LOG_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|_| READ_ERROR)?;
        let text = String::from_utf8_lossy(&data);
        if text.len() as u64 > MAX_LOG_BYTES
            || text
                .chars()
                .any(|ch| ch != '\n' && ch != '\t' && needs_escape(ch))
        {
            return Err(READ_ERROR);
        }
        Ok(text.into_owned())
    }

    pub(crate) fn delete(&self, id: Uuid) -> Result<(), &'static str> {
        let _lock = self
            .lock(false)
            .map_err(|_| DELETE_ERROR)?
            .ok_or(NOT_FOUND)?;
        let path = self.log_path(id);
        scoped_file(&path)
            .map_err(|_| DELETE_ERROR)?
            .ok_or(NOT_FOUND)?;
        if self.is_active(id).map_err(|_| DELETE_ERROR)? {
            return Err(ACTIVE);
        }
        let marker = self.active_path(id);
        if scoped_file(&marker).map_err(|_| DELETE_ERROR)?.is_some() {
            fs::remove_file(marker).map_err(|_| DELETE_ERROR)?;
        }
        fs::remove_file(path).map_err(|_| DELETE_ERROR)
    }

    fn lock(&self, create: bool) -> io::Result<Option<File>> {
        match fs::symlink_metadata(&self.root) {
            Err(err) if err.kind() == io::ErrorKind::NotFound && create => {
                fs::create_dir_all(
                    self.root
                        .parent()
                        .expect("session log directory has a parent"),
                )?;
                let options = fs::DirBuilder::new();
                #[cfg(unix)]
                let options = {
                    use std::os::unix::fs::DirBuilderExt;
                    let mut options = options;
                    options.mode(0o700);
                    options
                };
                match options.create(&self.root) {
                    Ok(()) => {}
                    Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(err) => return Err(err),
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
            Ok(_) => {}
        }
        let metadata = fs::symlink_metadata(&self.root)?;
        if !metadata.is_dir() || !private(&metadata) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let path = self.root.join(".lock");
        let file = match scoped_file(&path)? {
            Some(_) => OpenOptions::new().read(true).write(true).open(path)?,
            None if !create => return Ok(None),
            None => create_private(&path, false)?,
        };
        file.lock()?;
        Ok(Some(file))
    }

    fn usage(&self) -> io::Result<(usize, u64)> {
        let mut count = 0;
        let mut total = 0u64;
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            if log_id(&entry.file_name()).is_some() {
                if let Some(metadata) = scoped_file(&entry.path())? {
                    count += 1;
                    total = total.saturating_add(metadata.len());
                }
            }
        }
        Ok((count, total))
    }

    fn is_active(&self, id: Uuid) -> io::Result<bool> {
        let path = self.active_path(id);
        if scoped_file(&path)?.is_none() {
            return Ok(false);
        }
        let marker = OpenOptions::new().read(true).write(true).open(path)?;
        // Lock a marker, not the transcript: Windows locks would block active reads.
        match marker.try_lock() {
            Ok(()) => Ok(false),
            Err(TryLockError::WouldBlock) => Ok(true),
            Err(TryLockError::Error(err)) => Err(err),
        }
    }

    fn log_path(&self, id: Uuid) -> PathBuf {
        self.root.join(format!("{id}.log"))
    }

    fn active_path(&self, id: Uuid) -> PathBuf {
        self.root.join(format!("{id}.lock"))
    }
}

impl Recorder {
    pub(crate) fn output(&mut self, bytes: &[u8]) {
        let Some(sender) = self.sender.take() else {
            return;
        };
        if bytes.len() > MAX_BATCH_BYTES {
            (self.warn)(QUEUE_LIMIT);
            return;
        }
        match sender.try_reserve() {
            Ok(permit) => permit.send(bytes.to_vec()),
            Err(mpsc::error::TrySendError::Full(())) => {
                (self.warn)(QUEUE_LIMIT);
                return;
            }
            Err(mpsc::error::TrySendError::Closed(())) => return,
        }
        self.sender = Some(sender);
    }
}

fn scoped_file(path: &Path) -> io::Result<Option<Metadata>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if metadata.is_file() && private(&metadata) {
        return Ok(Some(metadata));
    }
    Err(io::ErrorKind::PermissionDenied.into())
}

fn private(metadata: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.mode() & 0o077 == 0 && (!metadata.is_file() || metadata.nlink() == 1)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    }
}

fn create_private(path: &Path, exclusive: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(true)
        .create_new(exclusive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn log_id(name: &std::ffi::OsStr) -> Option<Uuid> {
    let stem = name.to_str()?.strip_suffix(".log")?;
    let id = stem.parse::<Uuid>().ok()?;
    (id.get_version_num() == 4 && stem == id.to_string()).then_some(id)
}

fn read_header(reader: &mut BufReader<File>) -> io::Result<(Header, u64)> {
    let mut header = Vec::new();
    reader
        .take(MAX_HEADER_BYTES as u64)
        .read_until(b'\n', &mut header)?;
    if !header.ends_with(b"\n") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let size = header.len() as u64;
    let header = serde_json::from_slice(&header).map_err(io::Error::other)?;
    Ok((header, size))
}

#[derive(Default)]
struct LogText {
    incomplete_utf8: Vec<u8>,
    carriage_return: bool,
}

impl LogText {
    fn convert(&mut self, bytes: &[u8]) -> String {
        let mut data = std::mem::take(&mut self.incomplete_utf8);
        data.extend_from_slice(bytes);
        let mut remaining = &data[..];
        let mut text = String::with_capacity(remaining.len());
        while !remaining.is_empty() {
            match std::str::from_utf8(remaining) {
                Ok(valid) => {
                    self.push(&mut text, valid);
                    break;
                }
                Err(err) => {
                    let (valid, rest) = remaining.split_at(err.valid_up_to());
                    self.push(
                        &mut text,
                        std::str::from_utf8(valid).expect("valid UTF-8 prefix"),
                    );
                    if let Some(len) = err.error_len() {
                        self.push(&mut text, "\u{fffd}");
                        remaining = &rest[len..];
                    } else {
                        self.incomplete_utf8.extend_from_slice(rest);
                        break;
                    }
                }
            }
        }
        text
    }

    fn push(&mut self, text: &mut String, valid: &str) {
        for ch in valid.chars() {
            if self.carriage_return && ch != '\n' {
                push_escaped(text, '\r');
            }
            self.carriage_return = ch == '\r';
            if ch == '\n' || ch == '\t' {
                text.push(ch);
            } else if !self.carriage_return {
                push_escaped(text, ch);
            }
        }
    }

    fn finish(mut self) -> String {
        let mut text = String::new();
        if !self.incomplete_utf8.is_empty() {
            self.push(&mut text, "\u{fffd}");
        }
        if self.carriage_return {
            push_escaped(&mut text, '\r');
        }
        text
    }
}

fn escape_label(label: &str) -> String {
    let mut text = String::with_capacity(label.len());
    for ch in label.chars() {
        push_escaped(&mut text, ch);
    }
    text
}

fn needs_escape(ch: char) -> bool {
    ch.is_control()
        || matches!(ch, '\u{00ad}' | '\u{061c}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'
            | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
}

fn push_escaped(text: &mut String, ch: char) {
    if needs_escape(ch) {
        text.extend(ch.escape_unicode());
    } else {
        text.push(ch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc as signal, time::Duration};

    fn store(dir: &tempfile::TempDir) -> SessionLogs {
        SessionLogs::new(dir.path().join("logs"))
    }

    fn endpoint() -> Endpoint {
        Endpoint {
            host: "example.test".into(),
            port: 22,
            username: "demo".into(),
        }
    }

    fn header(started_at: u64) -> Header {
        Header {
            host: "example.test".into(),
            port: 22,
            username: "demo".into(),
            started_at,
        }
    }

    #[test]
    fn read_only_access_does_not_create_a_store() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        assert!(logs.list().unwrap().is_empty());
        assert_eq!(logs.read(Uuid::new_v4()), Err(NOT_FOUND));
        assert_eq!(logs.delete(Uuid::new_v4()), Err(NOT_FOUND));
        assert!(!logs.root.exists());
    }

    #[test]
    fn active_read_and_delete_are_scoped_and_history_is_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        drop(logs.create(header(1)).unwrap());
        let mut log = logs.create(header(2)).unwrap();
        logs.append(&mut log, "remote output\n").unwrap();
        let fresh = store(&dir);
        let rows = fresh.list().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].started_at, 2);
        assert_eq!(rows[0].host, "example.test");
        assert_eq!(rows[0].port, 22);
        assert_eq!(rows[0].username, "demo");
        assert_eq!(rows[0].size_bytes, 14);
        assert!(rows[0].active);
        assert!(!rows[1].active);
        let id = rows[0].id;
        assert_eq!(id.get_version_num(), 4);
        assert_eq!(fresh.read(id).unwrap(), "remote output\n");
        assert_eq!(fresh.delete(id), Err(ACTIVE));
        drop(log);
        assert!(!fresh.list().unwrap()[0].active);
        fresh.delete(id).unwrap();
        assert_eq!(fresh.read(id), Err(NOT_FOUND));
        assert!(!fresh.active_path(id).exists());
        assert_eq!(fresh.list().unwrap().len(), 1);
    }

    #[test]
    fn unicode_and_ansi_are_inert_across_output_batches() {
        let mut sanitizer = LogText::default();
        let mut text = sanitizer.convert(b"A\r");
        text += &sanitizer.convert(b"\n\x1b");
        text += &sanitizer.convert(b"[31m\xe4");
        text += &sanitizer.convert(b"\xb8\xad\x07\xe2\x80");
        text += &sanitizer.convert(b"\xae\xc2\x9b\x00\xff\r\xf0\x9f");
        text += &sanitizer.finish();
        assert_eq!(text, "A\n\\u{1b}[31m中\\u{7}\\u{202e}\\u{9b}\\u{0}�\\u{d}�");
        assert_eq!(escape_label("demo\u{2066}\n"), "demo\\u{2066}\\u{a}");
    }

    #[test]
    fn per_log_cap_preserves_utf8_and_total_cap_does_not_evict() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        let mut log = logs.create(header(1)).unwrap();
        let body = "x".repeat((MAX_LOG_BYTES - log.bytes - 1) as usize);
        logs.append(&mut log, &body).unwrap();
        assert_eq!(logs.append(&mut log, "中"), Err(LOG_LIMIT));
        assert_eq!(log.bytes, MAX_LOG_BYTES - 1);
        let id = logs.list().unwrap()[0].id;
        assert_eq!(logs.read(id).unwrap(), body);
        drop(log);

        let mut log = logs.create(header(2)).unwrap();
        let path = logs.log_path(id);
        let previous = OpenOptions::new().write(true).open(&path).unwrap();
        previous.set_len(MAX_TOTAL_BYTES - log.bytes - 2).unwrap();
        assert_eq!(logs.append(&mut log, "new"), Err(STORAGE_LIMIT));
        assert_eq!(logs.usage().unwrap(), (2, MAX_TOTAL_BYTES));
        assert_eq!(logs.create(header(3)).err(), Some(STORAGE_LIMIT));
        let id2 = logs.list().unwrap()[0].id;
        assert_eq!(logs.read(id2).unwrap(), "ne");
        assert!(path.is_file());
    }

    #[test]
    fn log_count_hits_limit_without_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        for i in 0..MAX_LOGS {
            drop(logs.create(header(i as u64)).unwrap());
        }
        assert_eq!(
            logs.create(header(MAX_LOGS as u64)).err(),
            Some(STORAGE_LIMIT)
        );
        let list = logs.list().unwrap();
        assert_eq!(list.len(), MAX_LOGS);
        assert_eq!(list.last().unwrap().started_at, 0);
    }

    #[test]
    fn slow_disk_warns_once_and_drains_the_queued_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        let lock = logs.lock(true).unwrap();
        let (tx, rx) = signal::channel();
        let mut recorder = logs
            .record(&endpoint(), move |warning| tx.send(warning).unwrap())
            .unwrap();
        for _ in 0..(QUEUE_SIZE + 2) {
            recorder.output(b"chunk\n");
        }
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            QUEUE_LIMIT
        );
        drop(recorder);
        drop(lock);
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(signal::RecvTimeoutError::Disconnected)
        ));
        let row = &logs.list().unwrap()[0];
        assert!(!row.active);
        assert_eq!(logs.read(row.id).unwrap(), "chunk\n".repeat(QUEUE_SIZE));
    }

    #[test]
    fn disk_failure_is_reported_once() {
        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        fs::write(&logs.root, b"not a log directory").unwrap();
        let (tx, rx) = signal::channel();
        let mut recorder = logs
            .record(&endpoint(), move |warning| tx.send(warning).unwrap())
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), DISK_ERROR);
        recorder.output(b"still connected");
        drop(recorder);
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(signal::RecvTimeoutError::Disconnected)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn unix_files_are_private_and_paths_cannot_redirect_reads() {
        use std::os::unix::fs::{symlink, MetadataExt};

        let dir = tempfile::tempdir().unwrap();
        let logs = store(&dir);
        drop(logs.create(header(1)).unwrap());
        let row = &logs.list().unwrap()[0];
        assert_eq!(fs::metadata(&logs.root).unwrap().mode() & 0o777, 0o700);
        assert_eq!(
            fs::metadata(logs.log_path(row.id)).unwrap().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(logs.active_path(row.id)).unwrap().mode() & 0o777,
            0o600
        );
        let redirect = Uuid::new_v4();
        let other = dir.path().join("not-a-transcript");
        fs::write(&other, b"private").unwrap();
        symlink(&other, logs.log_path(redirect)).unwrap();
        assert_eq!(logs.read(redirect), Err(READ_ERROR));
        assert_eq!(logs.delete(redirect), Err(DELETE_ERROR));
        assert_eq!(fs::read(&other).unwrap(), b"private");
    }
}
