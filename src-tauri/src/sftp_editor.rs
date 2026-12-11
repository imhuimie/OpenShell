use crate::{
    sftp::{connection_is_live, connection_token, with_edit_connection, Connections},
    sftp_local::is_link,
};
use openshell_ssh::sftp::{child_path, Sftp};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{oneshot, Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_EDITS: usize = 8;
const MAX_EDITOR_CHOICES: usize = 32;
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const DOCUMENT_NAME: &str = "remote-file.txt";
const TOO_LARGE: &str = "外部编辑仅支持不超过 8 MiB 的文件。";
const DISCONNECTED: &str = "原 SFTP 连接已断开。若要保留修改，请在外部编辑器中另存。";
const CLOSED: &str = "此编辑副本已关闭。";
const BUSY: &str = "此编辑副本正在执行另一项操作。";
const REMOTE_CHANGED: &str = "远程文件已更改，未覆盖。请在外部编辑器中另存本机修改。";
const INVALID_EDITOR: &str = "请选择已安装的受信任编辑器，不要选择命令行解释器或脚本。";

type Bytes = Zeroizing<Vec<u8>>;

pub(crate) struct Edits {
    active: Mutex<HashMap<Uuid, Arc<AsyncMutex<Edit>>>>,
    editors: Mutex<HashMap<String, PathBuf>>,
    picker: Arc<Semaphore>,
    slots: Arc<Semaphore>,
}

impl Default for Edits {
    fn default() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            editors: Mutex::new(HashMap::new()),
            picker: Arc::new(Semaphore::new(1)),
            slots: Arc::new(Semaphore::new(MAX_EDITS)),
        }
    }
}

impl Edits {
    fn get(&self, id: Uuid) -> Result<Arc<AsyncMutex<Edit>>, String> {
        self.active
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| CLOSED.into())
    }

    fn remember(&self, extension: String, editor: PathBuf) {
        let mut editors = self.editors.lock().unwrap();
        if editors.len() < MAX_EDITOR_CHOICES || editors.contains_key(&extension) {
            editors.insert(extension, editor);
        }
    }
}

struct Edit {
    connection_id: Uuid,
    disconnected: CancellationToken,
    directory: String,
    name: String,
    baseline: Bytes,
    working: Option<WorkingCopy>,
    _slot: OwnedSemaphorePermit,
}

impl Edit {
    fn connected(&self, connections: &Connections) -> bool {
        !self.disconnected.is_cancelled() && connection_is_live(connections, self.connection_id)
    }

    fn document(&self) -> Result<PathBuf, String> {
        Ok(self.working.as_ref().ok_or(CLOSED)?.document())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenedEdit {
    edit_id: Uuid,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditStatus {
    changed: bool,
    connected: bool,
}

#[tauri::command]
pub(crate) async fn sftp_edit_open(
    window: WebviewWindow,
    connections: State<'_, Connections>,
    edits: State<'_, Edits>,
    id: Uuid,
    directory: String,
    name: String,
    choose_editor: Option<bool>,
) -> Result<Option<OpenedEdit>, String> {
    child_path(&directory, &name)?;
    let slot = edits
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| "打开的编辑副本过多，请先关闭一个。")?;
    let disconnected = connection_token(&connections, id)?;
    if !connection_is_live(&connections, id) {
        return Err(DISCONNECTED.into());
    }
    let extension = editor_extension(&name);
    let remembered = (!choose_editor.unwrap_or(false))
        .then(|| edits.editors.lock().unwrap().get(&extension).cloned())
        .flatten();
    let editor = match remembered {
        Some(editor) => editor,
        None => match pick_editor(&window, &edits.picker, &disconnected).await? {
            Some(editor) => editor,
            None => return Ok(None),
        },
    };
    let editor = validate_editor(&editor)?;
    let (directory, baseline) = with_edit_connection(&connections, id, async |client, _| {
        if disconnected.is_cancelled() {
            return Err(DISCONNECTED.into());
        }
        let directory = client.resolve_path(&directory).await?;
        let path = child_path(&directory, &name)?;
        let baseline = read_remote(client, &path, &disconnected).await?;
        Ok((directory, baseline))
    })
    .await?;

    let (working, baseline) = tokio::task::spawn_blocking(move || {
        WorkingCopy::new(&baseline).map(|working| (working, baseline))
    })
    .await
    .map_err(|_| "无法创建本机编辑副本。")??;
    if disconnected.is_cancelled() || !connection_is_live(&connections, id) {
        return Err(DISCONNECTED.into());
    }
    launch_editor(&editor, &working).await?;
    edits.remember(extension, editor);
    let edit_id = Uuid::new_v4();
    edits.active.lock().unwrap().insert(
        edit_id,
        Arc::new(AsyncMutex::new(Edit {
            connection_id: id,
            disconnected,
            directory,
            name,
            baseline,
            working: Some(working),
            _slot: slot,
        })),
    );
    Ok(Some(OpenedEdit { edit_id }))
}

#[tauri::command]
pub(crate) async fn sftp_edit_status(
    connections: State<'_, Connections>,
    edits: State<'_, Edits>,
    edit_id: Uuid,
) -> Result<EditStatus, String> {
    let entry = edits.get(edit_id)?;
    let path = entry.lock().await.document()?;
    let local = read_local(path).await?;
    let edit = entry.lock().await;
    edit.document()?;
    Ok(EditStatus {
        changed: local.as_slice() != edit.baseline.as_slice(),
        connected: edit.connected(&connections),
    })
}

#[tauri::command]
pub(crate) async fn sftp_edit_upload(
    connections: State<'_, Connections>,
    edits: State<'_, Edits>,
    edit_id: Uuid,
) -> Result<EditStatus, String> {
    let entry = edits.get(edit_id)?;
    let mut edit = entry.try_lock().map_err(|_| BUSY)?;
    let path = edit.document()?;
    if !edit.connected(&connections) {
        return Err(DISCONNECTED.into());
    }
    let snapshot = read_local(path.clone()).await?;
    if *snapshot == *edit.baseline {
        return Ok(EditStatus {
            changed: false,
            connected: edit.connected(&connections),
        });
    }

    let saved = with_edit_connection(&connections, edit.connection_id, async |client, _| {
        let target = child_path(&edit.directory, &edit.name)?;
        let verify = async {
            if client.resolve_path(&edit.directory).await? != edit.directory {
                return Err(REMOTE_CHANGED.into());
            }
            let actual = read_remote(client, &target, &edit.disconnected)
                .await
                .map_err(|error| format!("无法确认远程文件仍与编辑前一致，未覆盖：{error}"))?;
            require_baseline(&edit.baseline, &actual)
        };
        if edit.disconnected.is_cancelled() {
            return Ok(false);
        }
        if client.resolve_path(&edit.directory).await? != edit.directory {
            return Err(REMOTE_CHANGED.into());
        }
        let temporary = format!(".openshell-edit-{}.part", Uuid::new_v4());
        client
            .upload_replacing_checked(
                &edit.directory,
                &edit.name,
                &temporary,
                snapshot.as_slice(),
                snapshot.len() as u64,
                edit.disconnected.cancelled(),
                |_| Ok(()),
                verify,
            )
            .await
    })
    .await?;
    if !saved {
        return Err(DISCONNECTED.into());
    }
    edit.baseline = snapshot;
    let changed = read_local(path)
        .await
        .map_or(true, |local| *local != *edit.baseline);
    Ok(EditStatus {
        changed,
        connected: edit.connected(&connections),
    })
}

#[tauri::command]
pub(crate) fn sftp_edit_close(edits: State<'_, Edits>, edit_id: Uuid) -> Result<(), String> {
    let entry = edits.get(edit_id)?;
    let mut edit = entry.try_lock().map_err(|_| BUSY)?;
    edit.working.as_ref().ok_or(CLOSED)?.remove()?;
    edit.working.take();
    edits.active.lock().unwrap().remove(&edit_id);
    Ok(())
}

fn require_baseline(baseline: &[u8], actual: &[u8]) -> Result<(), String> {
    if baseline != actual {
        return Err(REMOTE_CHANGED.into());
    }
    Ok(())
}

async fn read_remote(
    client: &Sftp,
    path: &str,
    disconnect: &CancellationToken,
) -> Result<Bytes, String> {
    if disconnect.is_cancelled() {
        return Err(DISCONNECTED.into());
    }
    let file = client.open_file(path).await?;
    let read = tokio::time::timeout(READ_TIMEOUT, async {
        if file.size.is_some_and(|size| size > MAX_BYTES as u64) {
            return Err(TOO_LARGE.into());
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(file.size.unwrap_or(0) as usize));
        loop {
            if disconnect.is_cancelled() {
                return Err(DISCONNECTED.into());
            }
            let Some(chunk) = client.read_chunk(&file, bytes.len() as u64).await? else {
                break;
            };
            if bytes.len() + chunk.len() > MAX_BYTES {
                return Err(TOO_LARGE.into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if file.size.is_some_and(|size| size != bytes.len() as u64) {
            return Err("远程文件在读取期间发生变化，请重试。".into());
        }
        Ok::<_, String>(bytes)
    })
    .await;
    let closed = client.close_file(file).await;
    let bytes = read.map_err(|_| "读取远程编辑文件超时。")??;
    closed?;
    Ok(bytes)
}

struct WorkingCopy(PathBuf);

impl WorkingCopy {
    fn new(bytes: &[u8]) -> Result<Self, String> {
        let copy =
            Self(private_directory().map_err(|error| format!("无法创建私有编辑目录：{error}"))?);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(copy.document())
            .map_err(|error| format!("无法创建本机编辑副本：{error}"))?;
        file.write_all(bytes)
            .map_err(|error| format!("无法写入本机编辑副本：{error}"))?;
        Ok(copy)
    }

    fn document(&self) -> PathBuf {
        self.0.join(DOCUMENT_NAME)
    }

    fn remove(&self) -> Result<(), String> {
        match fs::remove_dir_all(&self.0) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法删除编辑副本，请关闭外部编辑器后重试：{error}")),
        }
    }
}

impl Drop for WorkingCopy {
    fn drop(&mut self) {
        let _ = self.remove();
    }
}

#[cfg(unix)]
fn private_directory() -> io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let parent = fs::canonicalize(std::env::temp_dir())?;
    Ok(tempfile::Builder::new()
        .prefix("openshell-edit-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)?
        .keep())
}

#[cfg(windows)]
fn private_directory() -> io::Result<PathBuf> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SECURITY_ATTRIBUTES,
        },
        Storage::FileSystem::CreateDirectoryW,
    };

    let parent = std::env::temp_dir();
    if !parent.is_absolute() {
        return Err(io::Error::other(
            "Windows temporary directory is not absolute",
        ));
    }
    let path = parent.join(format!("openshell-edit-{}", Uuid::new_v4()));
    let wide_path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // Install an inheritable private DACL before the editor can create backup files.
    let policy: Vec<u16> = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;OW)"
        .encode_utf16()
        .chain([0])
        .collect();
    let mut descriptor = ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            policy.as_ptr(),
            1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let result = if unsafe { CreateDirectoryW(wide_path.as_ptr(), &attributes) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(path)
    };
    unsafe { LocalFree(descriptor) };
    result
}

async fn read_local(path: PathBuf) -> Result<Bytes, String> {
    tokio::task::spawn_blocking(move || local_snapshot(&path))
        .await
        .map_err(|_| "无法读取本机编辑副本。")?
}

fn local_snapshot(path: &Path) -> Result<Bytes, String> {
    let read_error = |error| format!("无法读取本机编辑副本：{error}");
    let metadata = fs::symlink_metadata(path).map_err(read_error)?;
    if is_link(&metadata) || !metadata.is_file() {
        return Err("本机编辑副本不是普通文件。".into());
    }
    let file = open_document(path).map_err(read_error)?;
    let before = file.metadata().map_err(read_error)?;
    if is_link(&before) || !before.is_file() {
        return Err("本机编辑副本不是普通文件。".into());
    }
    if before.len() > MAX_BYTES as u64 {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(before.len() as usize));
    (&file)
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    let after = file.metadata().map_err(read_error)?;
    if bytes.len() as u64 != before.len()
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err("本机编辑副本正在保存，请稍后重试。".into());
    }
    Ok(bytes)
}

#[cfg(unix)]
fn open_document(path: &Path) -> io::Result<File> {
    use rustix::fs::{open, Mode, OFlags};
    Ok(open(
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::empty(),
    )?
    .into())
}

#[cfg(windows)]
fn open_document(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

fn editor_extension(name: &str) -> String {
    let extension = name
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map_or("", |(_, extension)| extension);
    if extension.len() <= 16 && extension.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        extension.to_ascii_lowercase()
    } else {
        String::new()
    }
}

async fn pick_editor(
    window: &WebviewWindow,
    picker: &Arc<Semaphore>,
    disconnect: &CancellationToken,
) -> Result<Option<PathBuf>, String> {
    let permit = picker
        .clone()
        .try_acquire_owned()
        .map_err(|_| "另一个编辑器选择对话框已打开。")?;
    let (send, receive) = oneshot::channel();
    let dialog = window.dialog().file().set_parent(window);
    #[cfg(target_os = "macos")]
    let dialog = dialog
        .set_title("选择受信任的本机编辑器应用（.app）")
        .add_filter("应用程序", &["app"]);
    #[cfg(windows)]
    let dialog = dialog
        .set_title("选择受信任的本机编辑器（.exe）")
        .add_filter("可执行程序", &["exe"]);
    #[cfg(target_os = "linux")]
    let dialog = dialog.set_title("选择受信任的本机编辑器可执行文件（不支持脚本）");
    dialog.pick_file(move |picked| {
        drop(permit);
        let _ = send.send(picked);
    });
    tokio::select! {
        biased;
        _ = disconnect.cancelled() => Err(DISCONNECTED.into()),
        result = receive => result.map_err(|_| "无法打开编辑器选择对话框。")?
            .map(|path| path.into_path().map_err(|_| "请选择本机编辑器。".into()))
            .transpose(),
    }
}

fn validate_editor(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || !editor_name_allowed(path) {
        return Err(INVALID_EDITOR.into());
    }
    let path = fs::canonicalize(path).map_err(|_| INVALID_EDITOR)?;
    if !editor_name_allowed(&path) {
        return Err(INVALID_EDITOR.into());
    }
    let metadata = path.metadata().map_err(|_| INVALID_EDITOR)?;
    #[cfg(windows)]
    let native = metadata.is_file()
        && path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"));
    #[cfg(target_os = "macos")]
    let native = metadata.is_dir()
        && path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("app"));
    #[cfg(target_os = "linux")]
    let native = {
        use std::os::unix::fs::PermissionsExt;
        let mut signature = [0; 4];
        metadata.is_file()
            && metadata.permissions().mode() & 0o111 != 0
            && File::open(&path)
                .and_then(|mut file| file.read_exact(&mut signature))
                .is_ok()
            && &signature == b"\x7fELF"
    };
    native.then_some(path).ok_or_else(|| INVALID_EDITOR.into())
}

fn editor_name_allowed(path: &Path) -> bool {
    let Some(name) = path.file_stem().and_then(|name| name.to_str()) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    !matches!(
        name.as_str(),
        "ash"
            | "bash"
            | "busybox"
            | "cmd"
            | "cscript"
            | "dash"
            | "fish"
            | "ksh"
            | "mshta"
            | "node"
            | "perl"
            | "powershell"
            | "powershell_ise"
            | "pwsh"
            | "regsvr32"
            | "ruby"
            | "rundll32"
            | "sh"
            | "tcsh"
            | "terminal"
            | "wscript"
            | "wt"
            | "zsh"
    ) && !name.starts_with("python")
}

async fn launch_editor(editor: &Path, working: &WorkingCopy) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/open");
        command.arg("-a").arg(editor).arg("--");
        command
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = Command::new(editor);
    command
        .arg(working.document())
        .current_dir(&working.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "macos")]
    {
        let status = tokio::task::spawn_blocking(move || command.status())
            .await
            .map_err(|_| "无法打开所选编辑器。")?
            .map_err(|error| format!("无法打开所选编辑器：{error}"))?;
        if !status.success() {
            return Err("所选应用未能打开编辑副本。".into());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut child = command
            .spawn()
            .map_err(|error| format!("无法打开所选编辑器：{error}"))?;
        let _ = std::thread::Builder::new()
            .name("openshell-editor".into())
            .spawn(move || child.wait());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_safe_extensions_key_editor_preferences() {
        assert_eq!(editor_extension("source.Ts"), "ts");
        assert_eq!(editor_extension(".bashrc"), "");
        assert_eq!(editor_extension("file.bad suffix"), "");
        assert_eq!(editor_extension("file.超长"), "");
        assert_eq!(editor_extension("file.abcdefghijklmnopq"), "");
    }

    #[test]
    fn conflict_comparison_uses_all_bytes_even_at_the_same_length() {
        assert!(require_baseline(b"a\0b", b"a\0b").is_ok());
        assert_eq!(
            require_baseline(b"a\0b", b"a\0c"),
            Err(REMOTE_CHANGED.into())
        );
    }

    #[test]
    fn private_working_copy_supports_replacement_and_bounded_reads() {
        let copy = WorkingCopy::new(b"baseline").unwrap();
        let path = copy.document();
        assert_eq!(path.file_name().unwrap(), DOCUMENT_NAME);
        assert_eq!(&**local_snapshot(&path).unwrap(), b"baseline");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(copy.0.metadata().unwrap().permissions().mode() & 0o077, 0);
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o177, 0);
        }
        fs::remove_file(&path).unwrap();
        fs::write(&path, b"modified").unwrap();
        assert_eq!(&**local_snapshot(&path).unwrap(), b"modified");
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len((MAX_BYTES + 1) as u64)
            .unwrap();
        assert!(matches!(local_snapshot(&path), Err(error) if error == TOO_LARGE));
        copy.remove().unwrap();
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_a_replaced_edit_file() {
        let copy = WorkingCopy::new(b"baseline").unwrap();
        let path = copy.document();
        let other = tempfile::NamedTempFile::new().unwrap();
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(other.path(), &path).unwrap();
        assert!(local_snapshot(&path).is_err());
        assert!(open_document(&path).is_err());
    }

    #[test]
    fn editor_validation_rejects_shells_and_non_absolute_inputs() {
        for name in [
            "bash",
            "cmd.exe",
            "powershell.exe",
            "python3",
            "Terminal.app",
        ] {
            assert!(!editor_name_allowed(Path::new(name)));
        }
        assert!(validate_editor(Path::new("editor --option")).is_err());
    }
}
