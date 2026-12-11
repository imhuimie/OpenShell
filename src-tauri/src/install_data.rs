use std::{
    fs::{self, Metadata},
    io,
    path::{Path, PathBuf},
};

const DATA: &str = "data";
const OWNER_MARKER: &str = ".openshell";
const OWNER_ID: &[u8] = b"app.openshell.desktop\n";
const LOCAL_STORAGE: &str = "EBWebView/Default/Local Storage/leveldb";

pub(crate) fn prepare(install: &Path, legacy: Option<&Path>) -> io::Result<PathBuf> {
    let data = install.join(DATA);
    match fs::symlink_metadata(&data) {
        Ok(metadata) => {
            check_owned(&data, &metadata)?;
            secure(&data)?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let stage = tempfile::Builder::new()
                .prefix(".openshell-data-")
                .tempdir_in(install)?;
            secure(stage.path())?;
            if let Some(old) = legacy {
                import_previous(old, stage.path())?;
            }
            fs::write(stage.path().join(OWNER_MARKER), OWNER_ID)?;
            match fs::rename(stage.path(), &data) {
                Ok(()) => {}
                Err(error) => match fs::symlink_metadata(&data) {
                    Ok(metadata) => {
                        check_owned(&data, &metadata)?;
                        secure(&data)?;
                    }
                    Err(_) => return Err(error),
                },
            }
        }
        Err(error) => return Err(error),
    }
    tempfile::NamedTempFile::new_in(&data)?;
    Ok(data)
}

pub(crate) fn remove_install_data(install: &Path) -> io::Result<()> {
    let data = install.join(DATA);
    if let Some(metadata) = optional_metadata(&data)? {
        check_owned(&data, &metadata)?;
        fs::remove_dir_all(data)?;
    }
    Ok(())
}

fn check_owned(path: &Path, metadata: &Metadata) -> io::Result<()> {
    check_dir(metadata)?;
    let marker = path.join(OWNER_MARKER);
    let owned = match optional_metadata(&marker)? {
        Some(metadata) if metadata.len() == OWNER_ID.len() as u64 => {
            check_file(&metadata)?;
            fs::read(marker)? == OWNER_ID
        }
        _ => false,
    };
    if !owned {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "安装目录下已有其他 data 文件夹，未修改其内容或权限。请改选单独的 OpenShell 安装目录。",
        ));
    }
    Ok(())
}

fn import_previous(old: &Path, stage: &Path) -> io::Result<()> {
    let Some(metadata) = optional_metadata(old)? else {
        return Ok(());
    };
    check_dir(&metadata)?;
    for name in ["hosts.json", "known-hosts.json"] {
        let path = old.join(name);
        if let Some(metadata) = optional_metadata(&path)? {
            check_file(&metadata)?;
            copy_file(&path, &stage.join(name))?;
        }
    }

    let mut from = old.to_path_buf();
    for component in Path::new(LOCAL_STORAGE).components() {
        from.push(component);
        let Some(metadata) = optional_metadata(&from)? else {
            return Ok(());
        };
        check_dir(&metadata)?;
    }
    let lock_path = from.join("LOCK");
    let _previous_storage = if let Some(metadata) = optional_metadata(&lock_path)? {
        check_file(&metadata)?;
        Some(lock_browser_storage(&lock_path)?)
    } else {
        None
    };
    let to = stage.join(LOCAL_STORAGE);
    fs::create_dir_all(&to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        // The new WebView owns its own lock and diagnostic log files.
        if name == "LOCK" || name == "LOG" || name == "LOG.old" {
            continue;
        }
        check_file(&fs::symlink_metadata(entry.path())?)?;
        copy_file(&entry.path(), &to.join(name))?;
    }
    Ok(())
}

fn lock_browser_storage(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = options.open(path)?;
    file.try_lock().map_err(io::Error::from)?;
    Ok(file)
}

fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    let mut source = fs::File::open(from)?;
    let mut target = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to)?;
    io::copy(&mut source, &mut target)?;
    target.sync_all()
}

#[cfg(windows)]
fn secure(path: &Path) -> io::Result<()> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree, HANDLE},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            },
            GetTokenInformation, SetFileSecurityW, TokenUser, DACL_SECURITY_INFORMATION,
            PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    struct ProcessToken(HANDLE);
    impl Drop for ProcessToken {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    let mut raw = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = ProcessToken(raw);
    let mut size = 0;
    unsafe {
        GetTokenInformation(token.0, TokenUser, ptr::null_mut(), 0, &mut size);
    }
    if size == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut user = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            user.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut sid = ptr::null_mut();
    if unsafe { ConvertSidToStringSidW((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut sid) }
        == 0
    {
        return Err(io::Error::last_os_error());
    }
    let sid_string = unsafe {
        let len = (0..).find(|&index| *sid.add(index) == 0).unwrap();
        let result = String::from_utf16_lossy(std::slice::from_raw_parts(sid, len));
        LocalFree(sid.cast());
        result
    };

    let policy: Vec<u16> = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{sid_string})")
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
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // Sensitive descendants inherit the protected ACL, even on a shared NTFS drive.
    unsafe {
        let ok = SetFileSecurityW(
            name.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        );
        let result = if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        };
        LocalFree(descriptor);
        result
    }
}

#[cfg(not(windows))]
fn secure(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

fn optional_metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn direct(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & REPARSE_POINT == 0
    }
    #[cfg(not(windows))]
    {
        !metadata.file_type().is_symlink()
    }
}

fn check_dir(metadata: &Metadata) -> io::Result<()> {
    if metadata.is_dir() && direct(metadata) {
        Ok(())
    } else {
        Err(io::Error::other(
            "expected a regular OpenShell data directory",
        ))
    }
}

fn check_file(metadata: &Metadata) -> io::Result<()> {
    if metadata.is_file() && direct(metadata) {
        Ok(())
    } else {
        Err(io::Error::other("expected a regular OpenShell data file"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_install_creates_data_beside_executable() {
        let install = tempfile::tempdir().unwrap();
        let data = prepare(install.path(), None).unwrap();
        assert_eq!(data, install.path().join(DATA));
        assert_eq!(fs::read(data.join(OWNER_MARKER)).unwrap(), OWNER_ID);
        assert_eq!(fs::read_dir(data).unwrap().count(), 1);
    }

    #[test]
    fn uninstall_removes_only_owned_install_data() {
        let install = tempfile::tempdir().unwrap();
        let data = prepare(install.path(), None).unwrap();
        fs::create_dir(data.join("cache")).unwrap();
        fs::write(data.join("cache/state"), "test cache").unwrap();
        fs::write(install.path().join("keep.txt"), "unrelated").unwrap();

        remove_install_data(install.path()).unwrap();
        assert!(!data.exists());
        assert_eq!(
            fs::read_to_string(install.path().join("keep.txt")).unwrap(),
            "unrelated"
        );
        remove_install_data(install.path()).unwrap();
    }

    #[test]
    fn leaves_an_unrelated_data_directory_untouched() {
        let install = tempfile::tempdir().unwrap();
        let data = install.path().join(DATA);
        fs::create_dir(&data).unwrap();
        fs::write(data.join("keep.txt"), "unrelated").unwrap();
        let error = prepare(install.path(), None).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(
            remove_install_data(install.path()).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(
            fs::read_to_string(data.join("keep.txt")).unwrap(),
            "unrelated"
        );
        assert!(!data.join(OWNER_MARKER).exists());
    }

    #[test]
    fn upgrade_keeps_legacy_copy_and_only_imports_persistent_state_once() {
        let install = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        let storage = old.path().join(LOCAL_STORAGE);
        fs::create_dir_all(&storage).unwrap();
        fs::write(old.path().join("hosts.json"), "old hosts").unwrap();
        fs::write(old.path().join("known-hosts.json"), "old trust").unwrap();
        fs::write(old.path().join("cache.tmp"), "rebuildable").unwrap();
        fs::write(storage.join("000001.log"), b"snippet state").unwrap();
        fs::write(storage.join("LOCK"), b"").unwrap();
        let data = prepare(install.path(), Some(old.path())).unwrap();
        assert_eq!(
            fs::read_to_string(data.join("hosts.json")).unwrap(),
            "old hosts"
        );
        assert_eq!(
            fs::read_to_string(data.join("known-hosts.json")).unwrap(),
            "old trust"
        );
        assert_eq!(
            fs::read(data.join(LOCAL_STORAGE).join("000001.log")).unwrap(),
            b"snippet state"
        );
        assert!(!data.join(LOCAL_STORAGE).join("LOCK").exists());
        assert!(!data.join("cache.tmp").exists());
        assert_eq!(
            fs::read_to_string(old.path().join("hosts.json")).unwrap(),
            "old hosts"
        );
        fs::write(data.join("hosts.json"), "new hosts").unwrap();
        prepare(install.path(), Some(old.path())).unwrap();
        assert_eq!(
            fs::read_to_string(data.join("hosts.json")).unwrap(),
            "new hosts"
        );
    }

    #[test]
    fn failed_migration_keeps_source_and_does_not_publish_partial_data() {
        let install = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("hosts.json"), "preserve").unwrap();
        fs::create_dir(old.path().join("known-hosts.json")).unwrap();
        assert!(prepare(install.path(), Some(old.path())).is_err());
        assert!(!install.path().join(DATA).exists());
        assert_eq!(
            fs::read_to_string(old.path().join("hosts.json")).unwrap(),
            "preserve"
        );
    }

    #[test]
    fn refuses_to_copy_an_active_browser_database() {
        let install = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        let storage = old.path().join(LOCAL_STORAGE);
        fs::create_dir_all(&storage).unwrap();
        let lock = storage.join("LOCK");
        fs::write(&lock, b"").unwrap();
        let in_use = lock_browser_storage(&lock).unwrap();
        assert!(prepare(install.path(), Some(old.path())).is_err());
        assert!(!install.path().join(DATA).exists());
        drop(in_use);
        assert!(prepare(install.path(), Some(old.path())).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn uninstall_does_not_follow_links_inside_owned_data() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let data = prepare(install.path(), None).unwrap();
        fs::write(outside.path().join("keep.txt"), "unrelated").unwrap();
        std::os::unix::fs::symlink(outside.path(), data.join("link")).unwrap();

        remove_install_data(install.path()).unwrap();
        assert!(!data.exists());
        assert!(outside.path().join("keep.txt").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn refuse_linked_source_and_destination() {
        let install = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(other.path(), old.path().join("EBWebView")).unwrap();
        assert!(prepare(install.path(), Some(old.path())).is_err());
        std::os::unix::fs::symlink(other.path(), install.path().join(DATA)).unwrap();
        assert!(prepare(install.path(), None).is_err());
        assert!(remove_install_data(install.path()).is_err());
        assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    }
}
