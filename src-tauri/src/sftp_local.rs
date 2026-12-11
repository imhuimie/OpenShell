use openshell_ssh::sftp::EntryKind;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::State;
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const CLOSED: &str = "本机文件夹授权已关闭。";
const INVALID_PATH: &str = "路径不在所选本机文件夹内，或包含无效路径。";
const UNSUPPORTED_ENTRY: &str = "仅支持普通文件和文件夹，不跟随链接或重解析点。";
const MAX_ENTRIES: usize = 2_000;

#[derive(Default)]
pub(crate) struct LocalRoots(Mutex<HashMap<Uuid, Arc<LocalRoot>>>);

impl LocalRoots {
    pub(crate) fn get(&self, id: Uuid) -> Result<Arc<LocalRoot>, String> {
        self.0
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or(CLOSED.into())
    }
}

pub(crate) struct LocalRoot {
    root: LocalWriteDir,
}

pub(crate) struct LocalWriteDir {
    path: PathBuf,
    native: native::HeldDir,
    closed: CancellationToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct DeleteIdentity {
    volume: u64,
    file: u128,
}

impl DeleteIdentity {
    pub(crate) fn same_volume(self, other: Self) -> bool {
        self.volume == other.volume
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DeleteSnapshot {
    pub(crate) kind: EntryKind,
    pub(crate) identity: DeleteIdentity,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
    mode: u32,
}

impl DeleteSnapshot {
    fn matches_for_delete(&self, current: &Self) -> bool {
        self.kind == current.kind
            && self.identity == current.identity
            && self.mode == current.mode
            // Removing children changes directory metadata; removing a hard link changes ctime.
            && (self.kind == EntryKind::Directory
                || (self.modified == current.modified && self.size == current.size))
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct LocalDirectory {
    pub(crate) path: String,
    parent: Option<String>,
    pub(crate) entries: Vec<LocalEntry>,
    pub(crate) truncated: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct LocalEntry {
    pub(crate) name: String,
    pub(crate) kind: EntryKind,
    pub(crate) size: Option<u64>,
    modified: Option<i64>,
    hidden: bool,
    symlink: bool,
}

#[derive(Serialize)]
pub(crate) struct ChosenRoot {
    id: Uuid,
    directory: LocalDirectory,
}

impl LocalRoot {
    pub(crate) fn new(path: &Path) -> Result<Self, String> {
        let path =
            fs::canonicalize(path).map_err(|error| local_error("无法解析本机文件夹", error))?;
        path_string(&path)?;
        let native = native::HeldDir::open_root(&path)
            .map_err(|error| local_error("无法打开本机文件夹", error))?;
        Ok(Self {
            root: LocalWriteDir {
                path,
                native,
                closed: CancellationToken::new(),
            },
        })
    }

    pub(crate) fn cancellation_token(&self) -> CancellationToken {
        self.root.closed.child_token()
    }

    pub(crate) fn root_directory(&self) -> Result<LocalWriteDir, String> {
        self.write_dir(path_string(&self.root.path)?)
    }

    pub(crate) fn write_dir(&self, path: &str) -> Result<LocalWriteDir, String> {
        self.root.check_open()?;
        let relative = Path::new(path)
            .strip_prefix(&self.root.path)
            .map_err(|_| INVALID_PATH)?;
        let mut dir = LocalWriteDir {
            path: self.root.path.clone(),
            native: self.root.native.clone(),
            closed: self.root.closed.clone(),
        };
        for component in relative.components() {
            let Component::Normal(name) = component else {
                return Err(INVALID_PATH.into());
            };
            dir = dir.child_directory(name.to_str().ok_or(INVALID_PATH)?)?;
        }
        if dir.path.as_os_str() != path {
            return Err(INVALID_PATH.into());
        }
        Ok(dir)
    }

    pub(crate) fn list(&self, path: &str) -> Result<LocalDirectory, String> {
        let dir = self.write_dir(path)?;
        let (entries, truncated) = dir.list_entries()?;
        let parent = if dir.path == self.root.path {
            None
        } else {
            dir.path.parent().and_then(Path::to_str).map(str::to_owned)
        };
        Ok(LocalDirectory {
            path: path.into(),
            parent,
            entries,
            truncated,
        })
    }
}

impl LocalWriteDir {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn same_directory(&self, other: &Self) -> Result<bool, String> {
        self.check_open()?;
        other.check_open()?;
        let identity = |dir: &Self| {
            dir.native
                .identity()
                .map_err(|error| local_error("无法识别本机文件夹", error))
        };
        Ok(identity(self)? == identity(other)?)
    }

    fn check_open(&self) -> Result<(), String> {
        if self.closed.is_cancelled() {
            return Err(CLOSED.into());
        }
        Ok(())
    }

    pub(crate) fn child_directory(&self, name: &str) -> Result<Self, String> {
        self.check_open()?;
        check_name(name)?;
        let native = self
            .native
            .child_dir(name)
            .map_err(|error| local_error("无法打开本机文件夹", error))?;
        Ok(Self {
            path: self.path.join(name),
            native,
            closed: self.closed.clone(),
        })
    }

    pub(crate) fn kind(&self, name: &str) -> Result<Option<EntryKind>, String> {
        self.check_open()?;
        check_name(name)?;
        match self.native.entry(name) {
            Ok(entry) => Ok(Some(entry.kind)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(local_error("无法读取本机条目属性", error)),
        }
    }

    pub(crate) fn list_entries(&self) -> Result<(Vec<LocalEntry>, bool), String> {
        self.check_open()?;
        let (mut entries, truncated) = self
            .native
            .list()
            .map_err(|error| local_error("无法列出本机文件夹", error))?;
        entries.sort_unstable_by(|left, right| left.name.cmp(&right.name));
        Ok((entries, truncated))
    }

    pub(crate) fn open_file(&self, name: &str) -> Result<File, String> {
        if self.kind(name)? != Some(EntryKind::File) {
            return Err(UNSUPPORTED_ENTRY.into());
        }
        let file = self
            .native
            .open_file(name)
            .map_err(|error| local_error("无法打开本机文件", error))?;
        let metadata = file
            .metadata()
            .map_err(|error| local_error("无法读取本机文件属性", error))?;
        if is_link(&metadata) || !metadata.is_file() {
            return Err(UNSUPPORTED_ENTRY.into());
        }
        Ok(file)
    }

    pub(crate) fn create_file(&self, name: &str) -> Result<File, String> {
        self.check_open()?;
        check_name(name)?;
        self.native
            .create_file(name)
            .map_err(|error| mutation_error("无法创建本机文件", error))
    }

    pub(crate) fn create_directory(&self, name: &str) -> Result<(), String> {
        self.create_dir(name, false)
    }

    pub(crate) fn create_private_directory(&self, name: &str) -> Result<(), String> {
        self.create_dir(name, true)
    }

    fn create_dir(&self, name: &str, private: bool) -> Result<(), String> {
        self.check_open()?;
        check_name(name)?;
        self.native
            .create_dir(name, private)
            .map_err(|error| mutation_error("无法创建本机文件夹", error))
    }

    pub(crate) fn rename_child(&self, name: &str, new_name: &str) -> Result<(), String> {
        check_name(new_name)?;
        self.mutable_kind(name)?;
        self.native
            .rename(name, new_name, false)
            .map_err(|error| mutation_error("无法重命名本机条目", error))
    }

    #[cfg(windows)]
    pub(crate) fn publish_directory(
        &self,
        name: &str,
        new_name: &str,
        expected: DeleteIdentity,
    ) -> Result<(), String> {
        self.check_open()?;
        check_name(name)?;
        check_name(new_name)?;
        self.native
            .rename_checked(name, new_name, false, Some(expected))
            .map_err(|error| mutation_error("无法发布本机文件夹", error))
    }

    pub(crate) fn replace_file(&self, name: &str, new_name: &str) -> Result<(), String> {
        if self.kind(name)? != Some(EntryKind::File)
            || self.kind(new_name)? != Some(EntryKind::File)
        {
            return Err("仅可替换现有普通文件。".into());
        }
        self.native
            .rename(name, new_name, true)
            .map_err(|error| mutation_error("无法替换本机文件", error))
    }

    pub(crate) fn delete_child(&self, name: &str) -> Result<(), String> {
        let kind = self.mutable_kind(name)?;
        self.native
            .delete(name, kind)
            .map_err(|error| local_error("无法删除本机条目（文件夹必须为空）", error))
    }

    pub(crate) fn delete_directory_identity(&self) -> Result<DeleteIdentity, String> {
        self.check_open()?;
        self.native
            .delete_directory_identity()
            .map_err(|error| local_error("无法识别本机文件夹", error))
    }

    pub(crate) fn delete_snapshot(&self, name: &str) -> Result<DeleteSnapshot, String> {
        self.check_open()?;
        check_name(name)?;
        let info = self
            .native
            .delete_snapshot(name)
            .map_err(|error| local_error("无法读取本机条目属性", error))?;
        if info.kind == EntryKind::Other {
            return Err(UNSUPPORTED_ENTRY.into());
        }
        Ok(info)
    }

    pub(crate) fn delete_checked(
        &self,
        name: &str,
        expected: &DeleteSnapshot,
    ) -> Result<(), String> {
        self.check_open()?;
        check_name(name)?;
        self.native
            .delete_checked(name, expected)
            .map_err(|error| local_error("无法删除本机条目", error))
    }

    fn mutable_kind(&self, name: &str) -> Result<EntryKind, String> {
        match self.kind(name)? {
            Some(kind @ (EntryKind::File | EntryKind::Directory)) => Ok(kind),
            Some(EntryKind::Other) => Err(UNSUPPORTED_ENTRY.into()),
            None => Err("本机条目已不存在。".into()),
        }
    }
}

pub(crate) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn path_string(path: &Path) -> Result<&str, String> {
    path.to_str()
        .ok_or_else(|| "本机文件夹路径不是有效的 UTF-8。".into())
}

fn check_name(name: &str) -> Result<(), String> {
    let valid = !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(char::is_control);
    if valid && (!cfg!(windows) || windows_name(name)) {
        Ok(())
    } else {
        Err("本机条目名称无效。".into())
    }
}

fn windows_name(name: &str) -> bool {
    let device = name
        .split('.')
        .next()
        .unwrap()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    !name.contains(['<', '>', '"', '|', '?', '*'])
        && !name.ends_with([' ', '.'])
        && !matches!(
            device.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|prefix| {
            device.strip_prefix(prefix).is_some_and(|digit| {
                matches!(
                    digit,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
}

fn local_error(action: &str, error: io::Error) -> String {
    format!("{action}：{error}")
}

fn mutation_error(action: &str, error: io::Error) -> String {
    if error.kind() == io::ErrorKind::AlreadyExists {
        "本机已存在同名条目，未覆盖。".into()
    } else {
        local_error(action, error)
    }
}

#[tauri::command]
pub(crate) async fn sftp_local_choose(
    window: tauri::WebviewWindow,
    state: State<'_, LocalRoots>,
) -> Result<Option<ChosenRoot>, String> {
    let (send, receive) = oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("选择本机 SFTP 文件夹")
        .pick_folder(move |path| {
            let _ = send.send(path);
        });
    let Some(chosen) = receive
        .await
        .map_err(|_| "无法打开本机文件夹选择对话框。")?
    else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|_| "请选择本机文件夹。")?;
    let (root, directory) = blocking(move || {
        let root = LocalRoot::new(&path)?;
        let directory = root.list(path_string(&root.root.path)?)?;
        Ok((root, directory))
    })
    .await?;
    let id = Uuid::new_v4();
    state.0.lock().unwrap().insert(id, Arc::new(root));
    Ok(Some(ChosenRoot { id, directory }))
}

#[tauri::command]
pub(crate) async fn sftp_local_list(
    state: State<'_, LocalRoots>,
    id: Uuid,
    path: String,
) -> Result<LocalDirectory, String> {
    let root = state.get(id)?;
    blocking(move || root.list(&path)).await
}

#[tauri::command]
pub(crate) fn sftp_local_close(state: State<'_, LocalRoots>, id: Uuid) {
    revoke(&state, id);
}

fn revoke(roots: &LocalRoots, id: Uuid) {
    if let Some(root) = roots.0.lock().unwrap().remove(&id) {
        root.root.closed.cancel();
    }
}

#[tauri::command]
pub(crate) async fn sftp_local_create_directory(
    state: State<'_, LocalRoots>,
    id: Uuid,
    directory: String,
    name: String,
) -> Result<(), String> {
    let root = state.get(id)?;
    blocking(move || root.write_dir(&directory)?.create_directory(&name)).await
}

#[tauri::command]
pub(crate) async fn sftp_local_rename(
    state: State<'_, LocalRoots>,
    id: Uuid,
    directory: String,
    name: String,
    new_name: String,
) -> Result<(), String> {
    let root = state.get(id)?;
    blocking(move || root.write_dir(&directory)?.rename_child(&name, &new_name)).await
}

#[tauri::command]
pub(crate) async fn sftp_local_delete(
    state: State<'_, LocalRoots>,
    id: Uuid,
    directory: String,
    name: String,
) -> Result<(), String> {
    let root = state.get(id)?;
    blocking(move || root.write_dir(&directory)?.delete_child(&name)).await
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|_| "本机文件操作未完成。")?
}

#[cfg(unix)]
mod native {
    use super::*;
    use rustix::fs::{self as unix, AtFlags, Dir, FileType, Mode, OFlags};

    #[derive(Clone)]
    pub(super) struct HeldDir(Arc<File>);

    impl HeldDir {
        pub(super) fn open_root(path: &Path) -> io::Result<Self> {
            let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            let mut dir = Self(Arc::new(unix::open("/", flags, Mode::empty())?.into()));
            for name in path.iter().skip(1) {
                dir = dir.open_child(name)?;
            }
            Ok(dir)
        }

        fn open_child(&self, name: &std::ffi::OsStr) -> io::Result<Self> {
            let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            Ok(Self(Arc::new(
                unix::openat(&*self.0, name, flags, Mode::empty())?.into(),
            )))
        }

        pub(super) fn child_dir(&self, name: &str) -> io::Result<Self> {
            self.open_child(name.as_ref())
        }

        pub(super) fn identity(&self) -> io::Result<(u64, u64)> {
            use std::os::unix::fs::MetadataExt;
            let metadata = self.0.metadata()?;
            Ok((metadata.dev(), metadata.ino()))
        }

        pub(super) fn delete_directory_identity(&self) -> io::Result<DeleteIdentity> {
            let (volume, file) = self.identity()?;
            Ok(DeleteIdentity {
                volume,
                file: file.into(),
            })
        }

        pub(super) fn delete_snapshot(&self, name: &str) -> io::Result<DeleteSnapshot> {
            let info = unix::statat(&*self.0, name, AtFlags::SYMLINK_NOFOLLOW)?;
            let kind = match FileType::from_raw_mode(info.st_mode) {
                FileType::RegularFile => EntryKind::File,
                FileType::Directory => EntryKind::Directory,
                _ => EntryKind::Other,
            };
            Ok(DeleteSnapshot {
                kind,
                identity: DeleteIdentity {
                    volume: info.st_dev as u64,
                    file: info.st_ino.into(),
                },
                size: info.st_size as u64,
                modified: (info.st_mtime as i64, info.st_mtime_nsec as i64),
                changed: (info.st_ctime as i64, info.st_ctime_nsec as i64),
                mode: info.st_mode.into(),
            })
        }

        pub(super) fn delete_checked(
            &self,
            name: &str,
            expected: &DeleteSnapshot,
        ) -> io::Result<()> {
            if !expected.matches_for_delete(&self.delete_snapshot(name)?) {
                return Err(io::Error::other("条目已变化。"));
            }
            self.delete(name, expected.kind)
        }

        pub(super) fn entry(&self, name: &str) -> io::Result<LocalEntry> {
            let metadata = unix::statat(&*self.0, name, AtFlags::SYMLINK_NOFOLLOW)?;
            let kind = match FileType::from_raw_mode(metadata.st_mode) {
                FileType::RegularFile => EntryKind::File,
                FileType::Directory => EntryKind::Directory,
                _ => EntryKind::Other,
            };
            Ok(LocalEntry {
                name: name.into(),
                kind,
                size: (kind == EntryKind::File).then_some(metadata.st_size as u64),
                modified: Some(metadata.st_mtime as i64),
                hidden: name.starts_with('.'),
                symlink: FileType::from_raw_mode(metadata.st_mode) == FileType::Symlink,
            })
        }

        pub(super) fn list(&self) -> io::Result<(Vec<LocalEntry>, bool)> {
            let mut entries = Vec::new();
            let mut truncated = false;
            let mut scanned = 0;
            for entry in Dir::read_from(&*self.0)? {
                let entry = entry?;
                let name = entry.file_name();
                if matches!(name.to_bytes(), b"." | b"..") {
                    continue;
                }
                if scanned == MAX_ENTRIES {
                    return Ok((entries, true));
                }
                scanned += 1;
                let Ok(name) = name.to_str() else {
                    truncated = true;
                    continue;
                };
                if check_name(name).is_err() {
                    truncated = true;
                    continue;
                }
                match self.entry(name) {
                    Ok(entry) => entries.push(entry),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => truncated = true,
                    Err(error) => return Err(error),
                }
            }
            Ok((entries, truncated))
        }

        pub(super) fn open_file(&self, name: &str) -> io::Result<File> {
            let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
            Ok(unix::openat(&*self.0, name, flags, Mode::empty())?.into())
        }

        pub(super) fn create_file(&self, name: &str) -> io::Result<File> {
            let flags =
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            Ok(unix::openat(&*self.0, name, flags, Mode::RUSR | Mode::WUSR)?.into())
        }

        pub(super) fn create_dir(&self, name: &str, private: bool) -> io::Result<()> {
            let mode = if private {
                Mode::RWXU
            } else {
                Mode::RWXU | Mode::RWXG | Mode::RWXO
            };
            Ok(unix::mkdirat(&*self.0, name, mode)?)
        }

        pub(super) fn rename(&self, name: &str, new_name: &str, replace: bool) -> io::Result<()> {
            if replace {
                return Ok(unix::renameat(&*self.0, name, &*self.0, new_name)?);
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            return Ok(unix::renameat_with(
                &*self.0,
                name,
                &*self.0,
                new_name,
                unix::RenameFlags::NOREPLACE,
            )?);
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            {
                let _ = (name, new_name);
                Err(io::ErrorKind::Unsupported.into())
            }
        }

        pub(super) fn delete(&self, name: &str, kind: EntryKind) -> io::Result<()> {
            let flags = if kind == EntryKind::Directory {
                AtFlags::REMOVEDIR
            } else {
                AtFlags::empty()
            };
            Ok(unix::unlinkat(&*self.0, name, flags)?)
        }
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::{
        mem::{offset_of, size_of},
        os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        },
    };
    use windows_sys::{
        Wdk::Storage::FileSystem::{
            FileRenameInformation, NtSetInformationFile, FILE_RENAME_INFORMATION,
        },
        Win32::{
            Foundation::RtlNtStatusToDosError,
            Storage::FileSystem::{
                FileBasicInfo, FileDispositionInfo, FileIdInfo, GetFileInformationByHandleEx,
                SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_HIDDEN, FILE_BASIC_INFO,
                FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
                FILE_ID_INFO, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
            },
            System::IO::IO_STATUS_BLOCK,
        },
    };

    #[derive(Clone)]
    pub(super) struct HeldDir(Arc<DirectoryHandle>);

    struct DirectoryHandle {
        path: PathBuf,
        file: File,
        _parent: Option<HeldDir>,
    }

    impl HeldDir {
        pub(super) fn open_root(path: &Path) -> io::Result<Self> {
            let mut components = path.components();
            let (Some(Component::Prefix(prefix)), Some(Component::RootDir)) =
                (components.next(), components.next())
            else {
                return Err(io::ErrorKind::InvalidInput.into());
            };
            let mut anchor = PathBuf::from(prefix.as_os_str());
            anchor.push("\\");
            let mut dir = Self::hold(anchor, None)?;
            for component in components {
                dir = Self::hold(dir.0.path.join(component), Some(dir.clone()))?;
            }
            Ok(dir)
        }

        fn hold(path: PathBuf, parent: Option<Self>) -> io::Result<Self> {
            // Do not share delete access while resolving child paths through this directory.
            let file = options()
                .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ)
                .open(&path)?;
            let metadata = file.metadata()?;
            if !metadata.is_dir() || is_link(&metadata) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            Ok(Self(Arc::new(DirectoryHandle {
                path,
                file,
                _parent: parent,
            })))
        }

        pub(super) fn child_dir(&self, name: &str) -> io::Result<Self> {
            Self::hold(self.0.path.join(name), Some(self.clone()))
        }

        pub(super) fn identity(&self) -> io::Result<(u64, [u8; 16])> {
            let identity = self.delete_directory_identity()?;
            Ok((identity.volume, identity.file.to_ne_bytes()))
        }

        pub(super) fn delete_directory_identity(&self) -> io::Result<DeleteIdentity> {
            file_identity(&self.0.file)
        }

        pub(super) fn delete_snapshot(&self, name: &str) -> io::Result<DeleteSnapshot> {
            let file = options()
                .access_mode(FILE_READ_ATTRIBUTES)
                .open(self.0.path.join(name))?;
            file_snapshot(&file)
        }

        pub(super) fn delete_checked(
            &self,
            name: &str,
            expected: &DeleteSnapshot,
        ) -> io::Result<()> {
            let file = options()
                .access_mode(DELETE | FILE_READ_ATTRIBUTES)
                .open(self.0.path.join(name))?;
            if !expected.matches_for_delete(&file_snapshot(&file)?) {
                return Err(io::Error::other("条目已变化。"));
            }
            dispose(&file)
        }

        pub(super) fn entry(&self, name: &str) -> io::Result<LocalEntry> {
            let metadata = fs::symlink_metadata(self.0.path.join(name))?;
            let kind = metadata_kind(&metadata);
            Ok(LocalEntry {
                name: name.into(),
                kind,
                size: (kind == EntryKind::File).then_some(metadata.len()),
                modified: metadata.modified().ok().and_then(|time| {
                    match time.duration_since(std::time::UNIX_EPOCH) {
                        Ok(duration) => i64::try_from(duration.as_secs()).ok(),
                        Err(error) => i64::try_from(error.duration().as_secs())
                            .ok()
                            .map(|seconds| -seconds),
                    }
                }),
                hidden: name.starts_with('.')
                    || metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0,
                symlink: is_link(&metadata),
            })
        }

        pub(super) fn list(&self) -> io::Result<(Vec<LocalEntry>, bool)> {
            let mut entries = Vec::new();
            let mut truncated = false;
            for (scanned, entry) in fs::read_dir(&self.0.path)?.enumerate() {
                if scanned == MAX_ENTRIES {
                    return Ok((entries, true));
                }
                let name = entry?.file_name();
                let Some(name) = name.to_str() else {
                    truncated = true;
                    continue;
                };
                if check_name(name).is_err() {
                    truncated = true;
                    continue;
                }
                match self.entry(name) {
                    Ok(entry) => entries.push(entry),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => truncated = true,
                    Err(error) => return Err(error),
                }
            }
            Ok((entries, truncated))
        }

        pub(super) fn open_file(&self, name: &str) -> io::Result<File> {
            options().read(true).open(self.0.path.join(name))
        }

        pub(super) fn create_file(&self, name: &str) -> io::Result<File> {
            options()
                .write(true)
                .create_new(true)
                .open(self.0.path.join(name))
        }

        pub(super) fn create_dir(&self, name: &str, _private: bool) -> io::Result<()> {
            fs::create_dir(self.0.path.join(name))
        }

        fn mutable_file(&self, name: &str) -> io::Result<(File, EntryKind)> {
            let file = options()
                .access_mode(DELETE | FILE_READ_ATTRIBUTES)
                .open(self.0.path.join(name))?;
            let kind = metadata_kind(&file.metadata()?);
            if kind == EntryKind::Other {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            Ok((file, kind))
        }

        pub(super) fn rename(&self, name: &str, new_name: &str, replace: bool) -> io::Result<()> {
            self.rename_checked(name, new_name, replace, None)
        }

        pub(super) fn rename_checked(
            &self,
            name: &str,
            new_name: &str,
            replace: bool,
            expected: Option<DeleteIdentity>,
        ) -> io::Result<()> {
            let (file, kind) = self.mutable_file(name)?;
            if replace && kind != EntryKind::File {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            if let Some(expected) = expected {
                if kind != EntryKind::Directory || file_identity(&file)? != expected {
                    return Err(io::Error::other("本机暂存文件夹已变化。"));
                }
            }
            let name: Vec<u16> = new_name.encode_utf16().collect();
            let name_bytes = name.len() * size_of::<u16>();
            let size = size_of::<FILE_RENAME_INFORMATION>() + name_bytes;
            let mut buffer = vec![0_usize; size.div_ceil(size_of::<usize>())];
            let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
            let mut io_status = IO_STATUS_BLOCK::default();
            // A native basename with a null RootDirectory does not reopen the held parent for writes.
            let status = unsafe {
                (*info).Anonymous.ReplaceIfExists = replace;
                (*info).FileNameLength = name_bytes as u32;
                std::ptr::copy_nonoverlapping(
                    name.as_ptr(),
                    buffer
                        .as_mut_ptr()
                        .cast::<u8>()
                        .add(offset_of!(FILE_RENAME_INFORMATION, FileName))
                        .cast::<u16>(),
                    name.len(),
                );
                NtSetInformationFile(
                    file.as_raw_handle(),
                    &mut io_status,
                    info.cast(),
                    size as u32,
                    FileRenameInformation,
                )
            };
            if status < 0 {
                return Err(io::Error::from_raw_os_error(
                    unsafe { RtlNtStatusToDosError(status) } as i32,
                ));
            }
            Ok(())
        }

        pub(super) fn delete(&self, name: &str, expected: EntryKind) -> io::Result<()> {
            let (file, kind) = self.mutable_file(name)?;
            if kind != expected {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            dispose(&file)
        }
    }

    fn dispose(file: &File) -> io::Result<()> {
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        win_result(unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                std::ptr::from_ref(&info).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        })
    }

    fn file_identity(file: &File) -> io::Result<DeleteIdentity> {
        let mut info = FILE_ID_INFO::default();
        win_result(unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut info).cast(),
                size_of::<FILE_ID_INFO>() as u32,
            )
        })?;
        Ok(DeleteIdentity {
            volume: info.VolumeSerialNumber,
            file: u128::from_ne_bytes(info.FileId.Identifier),
        })
    }

    fn file_snapshot(file: &File) -> io::Result<DeleteSnapshot> {
        let mut info = FILE_BASIC_INFO::default();
        win_result(unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileBasicInfo,
                std::ptr::from_mut(&mut info).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            )
        })?;
        let metadata = file.metadata()?;
        Ok(DeleteSnapshot {
            kind: metadata_kind(&metadata),
            identity: file_identity(file)?,
            size: metadata.len(),
            modified: (info.LastWriteTime, 0),
            changed: (info.ChangeTime, 0),
            mode: info.FileAttributes,
        })
    }

    fn options() -> fs::OpenOptions {
        let mut options = fs::OpenOptions::new();
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
        options
    }

    fn metadata_kind(metadata: &Metadata) -> EntryKind {
        if is_link(metadata) {
            EntryKind::Other
        } else if metadata.is_file() {
            EntryKind::File
        } else if metadata.is_dir() {
            EntryKind::Directory
        } else {
            EntryKind::Other
        }
    }

    fn win_result(result: i32) -> io::Result<()> {
        if result == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn root_navigation_and_leaf_names_are_scoped() {
        let temp = tempfile::tempdir().unwrap();
        let root_dir = temp.path().join("chosen");
        let sibling = temp.path().join("chosen-sibling");
        fs::create_dir_all(root_dir.join("nested")).unwrap();
        fs::create_dir(&sibling).unwrap();
        fs::write(root_dir.join(".hidden"), b"foo").unwrap();
        let root = LocalRoot::new(&root_dir).unwrap();
        let dir = &root.root;
        let root_path = path_string(dir.path()).unwrap();
        assert!(root.list(root_path).unwrap().parent.is_none());
        let nested = dir.path().join("nested");
        let listed = root.list(path_string(&nested).unwrap()).unwrap();
        assert_eq!(listed.parent.as_deref(), Some(root_path));
        assert!(!listed.truncated);
        assert!(root.list("nested").is_err());
        assert!(root
            .list(path_string(&sibling.canonicalize().unwrap()).unwrap())
            .is_err());
        let sep = std::path::MAIN_SEPARATOR;
        for suffix in [
            format!("nested{sep}.."),
            format!("nested{sep}."),
            format!("..{sep}chosen-sibling"),
        ] {
            // Joining onto a Windows verbatim PathBuf would normalize the test input.
            assert!(
                root.list(&format!("{root_path}{sep}{suffix}")).is_err(),
                "{suffix:?}"
            );
        }
        for name in ["", ".", "..", "a/b", "a\\b", "a:b", "a\0b", "a\nb"] {
            assert!(dir.create_directory(name).is_err(), "{name:?}");
        }
        let listed = root.list(root_path).unwrap();
        assert_eq!(listed.entries.len(), 2);
        assert_eq!(listed.entries[0].name, ".hidden");
        assert_eq!(listed.entries[0].size, Some(3));
        assert!(listed.entries[0].modified.is_some());
        assert!(listed.entries[0].hidden);
        assert!(!listed.entries[1].hidden);
    }

    #[test]
    fn windows_device_and_ambiguous_names_are_rejected() {
        for name in [
            "con",
            "NUL.ext",
            "aUx  .txt",
            "PrN",
            "com1",
            "CoM¹.txt",
            "LPT2",
            "lpt³.foo",
            "conin$",
            "ConOut$",
            "a.",
            "a ",
            "a?",
            "a|",
        ] {
            assert!(!windows_name(name), "{name:?}");
        }
        for name in ["console", "LPT10", "CONIF", ".hidden", "file name.txt"] {
            assert!(windows_name(name), "{name:?}");
        }
    }

    #[test]
    fn mutations_are_exclusive_and_only_empty_directories_can_be_deleted() {
        let temp = tempfile::tempdir().unwrap();
        let root = LocalRoot::new(temp.path()).unwrap();
        let parent = &root.root;
        parent.create_directory("a").unwrap();
        parent.create_directory("b").unwrap();
        assert!(parent.create_directory("a").is_err());
        assert!(parent.rename_child("a", "b").is_err());
        let nested = parent.child_directory("a").unwrap();
        assert!(nested
            .same_directory(&parent.child_directory("a").unwrap())
            .unwrap());
        assert!(!nested
            .same_directory(&parent.child_directory("b").unwrap())
            .unwrap());
        nested
            .create_file("hello")
            .unwrap()
            .write_all(b"source")
            .unwrap();
        nested
            .create_file("existing")
            .unwrap()
            .write_all(b"destination")
            .unwrap();
        assert!(nested.create_file("existing").is_err());
        assert!(nested.rename_child("hello", "existing").is_err());
        let mut data = String::new();
        nested
            .open_file("existing")
            .unwrap()
            .read_to_string(&mut data)
            .unwrap();
        assert_eq!(data, "destination");
        nested.rename_child("hello", "renamed").unwrap();
        assert_eq!(nested.kind("hello").unwrap(), None);
        assert!(nested.open_file("renamed").is_ok());
        drop(nested);
        assert!(parent.delete_child("a").is_err());
        let nested = parent.child_directory("a").unwrap();
        nested.delete_child("renamed").unwrap();
        nested.delete_child("existing").unwrap();
        drop(nested);
        parent.rename_child("a", "c").unwrap();
        parent.delete_child("c").unwrap();
        assert_eq!(parent.kind("c").unwrap(), None);
        assert_eq!(parent.kind("b").unwrap(), Some(EntryKind::Directory));
    }

    #[test]
    fn explicit_replace_publishes_only_over_an_existing_regular_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = LocalRoot::new(temp.path()).unwrap();
        let dir = &root.root;
        dir.create_directory("folder").unwrap();
        dir.create_file("old").unwrap().write_all(b"old").unwrap();
        dir.create_file("staged")
            .unwrap()
            .write_all(b"new")
            .unwrap();
        assert!(dir.replace_file("staged", "absent").is_err());
        assert!(dir.replace_file("staged", "folder").is_err());
        assert!(dir.replace_file("folder", "old").is_err());
        dir.replace_file("staged", "old").unwrap();
        assert_eq!(dir.kind("staged").unwrap(), None);
        assert_eq!(fs::read(dir.path().join("old")).unwrap(), b"new");
    }

    #[cfg(windows)]
    #[test]
    fn publishing_a_staging_directory_requires_the_original_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = LocalRoot::new(temp.path()).unwrap();
        let dir = &root.root;
        dir.create_directory("staged").unwrap();
        let identity = dir.delete_snapshot("staged").unwrap().identity;
        dir.rename_child("staged", "original").unwrap();
        dir.create_directory("staged").unwrap();
        assert!(dir.publish_directory("staged", "final", identity).is_err());
        assert_eq!(dir.kind("final").unwrap(), None);
        dir.publish_directory("original", "final", identity)
            .unwrap();
        assert_eq!(dir.delete_snapshot("final").unwrap().identity, identity);
        assert_eq!(dir.kind("staged").unwrap(), Some(EntryKind::Directory));
    }

    #[test]
    fn closing_revokes_outstanding_directory_handles() {
        let temp = tempfile::tempdir().unwrap();
        let root = Arc::new(LocalRoot::new(temp.path()).unwrap());
        let id = Uuid::new_v4();
        let roots = LocalRoots::default();
        roots.0.lock().unwrap().insert(id, root.clone());
        let permit = roots.get(id).unwrap();
        let dir = permit
            .write_dir(path_string(root.root.path()).unwrap())
            .unwrap();
        let token = permit.cancellation_token();
        revoke(&roots, id);
        assert!(token.is_cancelled());
        assert!(roots.get(id).is_err());
        assert!(dir.list_entries().is_err());
        assert!(dir.create_directory("forbidden").is_err());
        assert!(!temp.path().join("forbidden").exists());
    }

    #[cfg(unix)]
    #[test]
    fn links_and_interposed_paths_are_never_followed() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let chosen = temp.path().join("chosen");
        let outside = temp.path().join("outside");
        fs::create_dir_all(chosen.join("held")).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret"), b"outside").unwrap();
        symlink(&outside, chosen.join("linked-directory")).unwrap();
        symlink(outside.join("secret"), chosen.join("linked-file")).unwrap();
        let root = LocalRoot::new(&chosen).unwrap();
        let dir = &root.root;
        assert_eq!(
            dir.kind("linked-directory").unwrap(),
            Some(EntryKind::Other)
        );
        assert!(dir.child_directory("linked-directory").is_err());
        assert!(dir.open_file("linked-file").is_err());
        assert!(dir.delete_child("linked-file").is_err());
        assert!(dir.rename_child("linked-file", "renamed-link").is_err());
        dir.create_file("staged").unwrap();
        assert!(dir.replace_file("staged", "linked-file").is_err());
        assert!(dir.replace_file("linked-file", "staged").is_err());
        let held = dir.child_directory("held").unwrap();
        fs::rename(chosen.join("held"), chosen.join("moved")).unwrap();
        symlink(&outside, chosen.join("held")).unwrap();
        assert!(root.list(path_string(held.path()).unwrap()).is_err());
        held.create_file("created").unwrap();
        assert!(chosen.join("moved").join("created").exists());
        assert!(!outside.join("created").exists());
        assert_eq!(fs::read(outside.join("secret")).unwrap(), b"outside");
    }

    #[cfg(unix)]
    #[test]
    fn staging_directory_denies_group_and_other_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = LocalRoot::new(temp.path()).unwrap();
        root.root.create_private_directory("staging").unwrap();
        let mode = fs::metadata(temp.path().join("staging"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0);
    }

    #[cfg(unix)]
    #[test]
    fn unrepresentable_entries_make_directory_listing_incomplete() {
        use std::os::unix::ffi::OsStrExt;

        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path()
                .join(std::ffi::OsStr::from_bytes(b"invalid-\xff")),
            b"hidden",
        )
        .unwrap();
        let root = LocalRoot::new(temp.path()).unwrap();
        let (entries, truncated) = root.root.list_entries().unwrap();
        assert!(entries.is_empty());
        assert!(truncated);
    }
}
