use crate::hosts::HostCredential;
#[cfg(target_os = "macos")]
use keyring::macos::MacCredential as NativeCredential;
#[cfg(target_os = "linux")]
use keyring::secret_service::SsCredential as NativeCredential;
#[cfg(target_os = "windows")]
use keyring::windows::WinCredential as NativeCredential;
use openshell_ssh::{generate_key, private_key_matches, KeyAlgorithm};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, BufReader},
    path::PathBuf,
    sync::Arc,
};
use tauri::State;
use uuid::Uuid;
use zeroize::Zeroizing;

const SERVICE: &str = "app.openshell.desktop.generated-key";
const MAX_LABEL_LENGTH: usize = 80;
const MAX_PASSPHRASE_BYTES: usize = 256;
const INVALID_LABEL: &str = "SSH 密钥名称无效，最多可输入 80 个字符。";
const INVALID_FILE: &str = "SSH 密钥档案已损坏，未尝试修改密钥。";
const WRITE_FAILED: &str = "无法确认 SSH 密钥档案已保存，请刷新后重试。";
const NO_KEY: &str = "找不到指定的 SSH 密钥。";
const MISSING_SECRET: &str = "系统凭据库中找不到此 SSH 私钥，请选择其他密钥。";
const INVALID_SECRET: &str = "系统凭据库中的 SSH 私钥已损坏或与所选密钥不匹配。";
const UNAVAILABLE: &str = "系统凭据库不可用或已锁定，请解锁后重试。";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyProfile {
    id: Uuid,
    #[serde(flatten)]
    record: KeyRecord,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyRecord {
    label: String,
    public_key: String,
    fingerprint: String,
    #[serde(default)]
    algorithm: KeyAlgorithm,
    #[serde(default)]
    encrypted: bool,
    #[serde(default)]
    has_saved_passphrase: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KeyOptions {
    algorithm: KeyAlgorithm,
    passphrase: Option<String>,
    #[serde(default)]
    save_passphrase: bool,
}

impl Drop for KeyOptions {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.passphrase.zeroize();
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyFile {
    keys: BTreeMap<Uuid, KeyRecord>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    staged: BTreeSet<Uuid>,
}

trait Keyring: Send + Sync {
    fn put(&self, id: Uuid, secret: &[u8]) -> keyring::Result<()>;
    fn get(&self, id: Uuid) -> keyring::Result<Zeroizing<Vec<u8>>>;
    fn delete(&self, id: Uuid) -> keyring::Result<()>;
}

struct NativeKeyring;

impl NativeKeyring {
    fn entry(id: Uuid) -> keyring::Result<keyring::Entry> {
        let native = NativeCredential::new_with_target(None, SERVICE, &id.to_string())?;
        Ok(keyring::Entry::new_with_credential(Box::new(native)))
    }
}

impl Keyring for NativeKeyring {
    fn put(&self, id: Uuid, secret: &[u8]) -> keyring::Result<()> {
        Self::entry(id)?.set_secret(secret)
    }

    fn get(&self, id: Uuid) -> keyring::Result<Zeroizing<Vec<u8>>> {
        Self::entry(id)?.get_secret().map(Zeroizing::new)
    }

    fn delete(&self, id: Uuid) -> keyring::Result<()> {
        Self::entry(id)?.delete_credential()
    }
}

#[derive(Clone)]
pub(crate) struct KeyStore(Arc<KeyStoreInner>);

struct KeyStoreInner {
    path: PathBuf,
    keyring: Box<dyn Keyring>,
}

impl KeyStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self::with_keyring(path, Box::new(NativeKeyring))
    }

    fn with_keyring(path: PathBuf, keyring: Box<dyn Keyring>) -> Self {
        Self(Arc::new(KeyStoreInner { path, keyring }))
    }

    fn list(&self) -> Result<Vec<KeyProfile>, String> {
        self.run(|_, file| {
            Ok(file
                .keys
                .into_iter()
                .map(|(id, record)| KeyProfile { id, record })
                .collect())
        })
    }

    fn generate(&self, label: String, options: KeyOptions) -> Result<KeyProfile, String> {
        let label = label.trim();
        if label.is_empty()
            || label.encode_utf16().count() > MAX_LABEL_LENGTH
            || label.chars().any(char::is_control)
        {
            return Err(INVALID_LABEL.into());
        }
        let passphrase = options
            .passphrase
            .as_deref()
            .filter(|value| !value.is_empty());
        if passphrase
            .is_some_and(|value| value.len() > MAX_PASSPHRASE_BYTES || value.contains('\0'))
        {
            return Err("密钥口令不能超过 256 字节或包含空字符。".into());
        }
        let generated =
            generate_key(options.algorithm, passphrase).map_err(|_| "无法生成 SSH 密钥。")?;
        let saved_passphrase = passphrase.filter(|_| options.save_passphrase);
        let record = KeyRecord {
            label: label.into(),
            public_key: generated.public_key,
            fingerprint: generated.fingerprint,
            algorithm: options.algorithm,
            encrypted: passphrase.is_some(),
            has_saved_passphrase: saved_passphrase.is_some(),
        };
        let mut secret = Zeroizing::new(generated.private_key.as_bytes().to_vec());
        if let Some(passphrase) = saved_passphrase {
            // OpenSSH text never contains NUL; the old keyring entries need no rewrite.
            secret.push(0);
            secret.extend_from_slice(passphrase.as_bytes());
        }
        self.run(|store, mut file| {
            store.reclaim_staged(&mut file);
            let id = Uuid::new_v4();
            // Journal the slot first so an interrupted generation cannot orphan its private key.
            file.staged.insert(id);
            store.write(&file)?;
            if let Err(error) = store.keyring.put(id, &secret) {
                store.reclaim_staged(&mut file);
                let _ = store.write(&file);
                return Err(match error {
                    keyring::Error::TooLong(_, limit) => {
                        format!("密钥超过系统凭据库的大小限制（{limit} 字节），未保存。")
                    }
                    _ => UNAVAILABLE.into(),
                });
            }
            file.staged.remove(&id);
            file.keys.insert(id, record.clone());
            store.write(&file)?;
            Ok(KeyProfile { id, record })
        })
    }

    fn delete(&self, id: Uuid) -> Result<(), String> {
        self.run(|store, mut file| {
            if file.keys.remove(&id).is_none() {
                return Ok(());
            }
            // Keep the row on a keyring error; if metadata removal fails, NoEntry makes retry safe.
            match store.keyring.delete(id) {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(_) => return Err(UNAVAILABLE.into()),
            }
            store.reclaim_staged(&mut file);
            store.write(&file)
        })
    }

    pub(crate) fn credential(&self, id: Uuid) -> Result<HostCredential, String> {
        self.run(|store, file| {
            let record = file.keys.get(&id).ok_or(NO_KEY)?;
            let secret = store.keyring.get(id).map_err(|error| match error {
                keyring::Error::NoEntry => MISSING_SECRET,
                _ => UNAVAILABLE,
            })?;
            let mut parts = secret.splitn(2, |byte| *byte == 0);
            let private_key = parts.next().unwrap();
            let passphrase = parts
                .next()
                .map(std::str::from_utf8)
                .transpose()
                .map_err(|_| INVALID_SECRET)?;
            if passphrase.is_some() != record.has_saved_passphrase
                || passphrase.is_some_and(|value| {
                    !record.encrypted
                        || value.is_empty()
                        || value.len() > MAX_PASSPHRASE_BYTES
                        || value.contains('\0')
                })
                || !private_key_matches(
                    private_key,
                    record.algorithm,
                    record.encrypted,
                    &record.public_key,
                    &record.fingerprint,
                )
            {
                return Err(INVALID_SECRET.into());
            }
            Ok(HostCredential::PrivateKey {
                key: std::str::from_utf8(private_key)
                    .map_err(|_| INVALID_SECRET)?
                    .to_owned(),
                passphrase: passphrase.map(str::to_owned),
            })
        })
    }

    fn run<T>(
        &self,
        f: impl FnOnce(&KeyStoreInner, KeyFile) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = self.0.lock().map_err(|_| "无法锁定本地 SSH 密钥档案。")?;
        f(&self.0, self.0.read()?)
    }
}

impl KeyStoreInner {
    fn lock(&self) -> io::Result<File> {
        fs::create_dir_all(self.path.parent().unwrap())?;
        let mut path = self.path.as_os_str().to_owned();
        path.push(".lock");
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        file.lock()?;
        Ok(file)
    }

    fn read(&self) -> Result<KeyFile, String> {
        let file: KeyFile = match File::open(&self.path) {
            Ok(file) => serde_json::from_reader(BufReader::new(file)).map_err(|_| INVALID_FILE)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(KeyFile::default()),
            Err(_) => return Err("无法读取本地 SSH 密钥档案。".into()),
        };
        if file.staged.iter().any(|id| file.keys.contains_key(id)) {
            return Err(INVALID_FILE.into());
        }
        Ok(file)
    }

    fn write(&self, file: &KeyFile) -> Result<(), String> {
        let write = || -> io::Result<()> {
            let dir = self.path.parent().unwrap();
            let mut temp = tempfile::NamedTempFile::new_in(dir)?;
            serde_json::to_writer(temp.as_file_mut(), file)?;
            temp.as_file().sync_all()?;
            temp.persist(&self.path)?;
            #[cfg(unix)]
            File::open(dir)?.sync_all()?;
            Ok(())
        };
        write().map_err(|_| WRITE_FAILED.into())
    }

    fn reclaim_staged(&self, file: &mut KeyFile) {
        file.staged.retain(|&id| {
            !matches!(
                self.keyring.delete(id),
                Ok(()) | Err(keyring::Error::NoEntry)
            )
        });
    }
}

#[tauri::command]
pub(crate) async fn keys_list(state: State<'_, KeyStore>) -> Result<Vec<KeyProfile>, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.list())
        .await
        .map_err(|_| "无法读取本地 SSH 密钥档案。".to_owned())?
}

#[tauri::command]
pub(crate) async fn keys_generate(
    state: State<'_, KeyStore>,
    label: String,
    options: KeyOptions,
) -> Result<KeyProfile, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.generate(label, options))
        .await
        .map_err(|_| "无法生成 SSH 密钥。".to_owned())?
}

#[tauri::command]
pub(crate) async fn keys_delete(state: State<'_, KeyStore>, id: Uuid) -> Result<(), String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.delete(id))
        .await
        .map_err(|_| "无法删除 SSH 密钥。".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Barrier, Mutex};

    #[derive(Clone, Default)]
    struct TestKeyring(Arc<Mutex<TestKeyringInner>>);

    #[derive(Default)]
    struct TestKeyringInner {
        secrets: BTreeMap<Uuid, Zeroizing<Vec<u8>>>,
        fail_after_put: bool,
        fail_delete: bool,
        fail_get: bool,
    }

    impl Keyring for TestKeyring {
        fn put(&self, id: Uuid, secret: &[u8]) -> keyring::Result<()> {
            let mut inner = self.0.lock().unwrap();
            inner.secrets.insert(id, Zeroizing::new(secret.to_vec()));
            if inner.fail_after_put {
                return Err(keyring::Error::Invalid("fixture".into(), "put".into()));
            }
            Ok(())
        }

        fn get(&self, id: Uuid) -> keyring::Result<Zeroizing<Vec<u8>>> {
            let inner = self.0.lock().unwrap();
            if inner.fail_get {
                return Err(keyring::Error::Invalid("fixture".into(), "get".into()));
            }
            inner
                .secrets
                .get(&id)
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }

        fn delete(&self, id: Uuid) -> keyring::Result<()> {
            let mut inner = self.0.lock().unwrap();
            if inner.fail_delete {
                return Err(keyring::Error::Invalid("fixture".into(), "delete".into()));
            }
            inner
                .secrets
                .remove(&id)
                .map(|_| ())
                .ok_or(keyring::Error::NoEntry)
        }
    }

    fn fixture() -> (tempfile::TempDir, TestKeyring, KeyStore) {
        let dir = tempfile::tempdir().unwrap();
        let keyring = TestKeyring::default();
        let store = KeyStore::with_keyring(dir.path().join("keys.json"), Box::new(keyring.clone()));
        (dir, keyring, store)
    }

    #[test]
    fn generated_keys_are_independent_and_only_public_metadata_is_serialized() {
        let (dir, keyring, store) = fixture();
        let first = store
            .generate("  Work laptop  ".into(), KeyOptions::default())
            .unwrap();
        let second = store
            .generate("Work laptop".into(), KeyOptions::default())
            .unwrap();
        assert_ne!(first.id, second.id);
        assert_ne!(first.record.public_key, second.record.public_key);
        assert_ne!(first.record.fingerprint, second.record.fingerprint);
        assert!(first.record.public_key.starts_with("ssh-ed25519 "));
        assert!(first.record.fingerprint.starts_with("SHA256:"));
        assert_eq!(first.record.label, "Work laptop");
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 7);
        assert_eq!(json["algorithm"], "ed25519");
        assert_eq!(json["encrypted"], false);
        assert_eq!(json["hasSavedPassphrase"], false);
        assert_eq!(json["id"], first.id.to_string());
        assert_eq!(json["label"], first.record.label);
        assert_eq!(json["publicKey"], first.record.public_key);
        assert_eq!(json["fingerprint"], first.record.fingerprint);
        drop(store);

        let path = dir.path().join("keys.json");
        let reopened = KeyStore::with_keyring(path.clone(), Box::new(keyring.clone()));
        let saved_secret = keyring.get(first.id).unwrap();
        let disk = fs::read_to_string(path).unwrap();
        let ipc = serde_json::to_string(&reopened.list().unwrap()).unwrap();
        for public_output in [&disk, &ipc] {
            assert!(!public_output.contains("PRIVATE KEY"));
            assert!(!public_output.contains("privateKey"));
            let secret = std::str::from_utf8(&saved_secret).unwrap();
            assert!(!public_output.contains(secret.lines().nth(1).unwrap()));
        }
        assert!(matches!(reopened.credential(first.id).as_ref(),
            Ok(HostCredential::PrivateKey { key, passphrase: None })
            if key.as_bytes() == saved_secret.as_slice()));
    }

    #[test]
    fn encrypted_keys_keep_only_explicitly_saved_passphrases_in_keyring() {
        let (dir, keyring, store) = fixture();
        for save_passphrase in [false, true] {
            let marker = "unlock-fixture-only";
            let profile = store
                .generate(
                    "Protected".into(),
                    KeyOptions {
                        algorithm: KeyAlgorithm::EcdsaP256,
                        passphrase: Some(marker.into()),
                        save_passphrase,
                    },
                )
                .unwrap();
            assert_eq!(profile.record.algorithm, KeyAlgorithm::EcdsaP256);
            assert!(profile.record.encrypted);
            assert_eq!(profile.record.has_saved_passphrase, save_passphrase);
            let entry = keyring.get(profile.id).unwrap();
            assert_eq!(entry.ends_with(marker.as_bytes()), save_passphrase);
            assert!(!fs::read_to_string(dir.path().join("keys.json"))
                .unwrap()
                .contains(marker));
            assert!(!serde_json::to_string(&profile).unwrap().contains(marker));
            assert!(matches!(store.credential(profile.id).as_ref(),
                Ok(HostCredential::PrivateKey { key, passphrase })
                if openshell_ssh::is_encrypted_openssh_key(key) && passphrase.as_deref() == save_passphrase.then_some(marker)));
        }
    }

    #[test]
    fn legacy_key_metadata_and_keyring_entry_remain_readable() {
        let (dir, keyring, store) = fixture();
        let generated = generate_key(KeyAlgorithm::Ed25519, None).unwrap();
        let id = Uuid::new_v4();
        let old_file = serde_json::json!({"keys": {(id.to_string()): {
            "label": "Existing", "publicKey": generated.public_key, "fingerprint": generated.fingerprint,
        }}});
        fs::write(dir.path().join("keys.json"), old_file.to_string()).unwrap();
        keyring.put(id, generated.private_key.as_bytes()).unwrap();
        let key = store.list().unwrap().pop().unwrap();
        assert_eq!(key.record.algorithm, KeyAlgorithm::Ed25519);
        assert!(!key.record.encrypted && !key.record.has_saved_passphrase);
        assert!(matches!(
            store.credential(id).as_ref(),
            Ok(HostCredential::PrivateKey {
                passphrase: None,
                ..
            })
        ));
        assert_eq!(
            fs::read_to_string(dir.path().join("keys.json")).unwrap(),
            old_file.to_string()
        );
    }

    #[test]
    fn invalid_labels_do_not_touch_metadata_or_keyring() {
        let (dir, keyring, store) = fixture();
        for label in ["  ".into(), "x\ny".into(), "密".repeat(81), "🔒".repeat(41)] {
            assert_eq!(
                store
                    .generate(label, KeyOptions::default())
                    .err()
                    .as_deref(),
                Some(INVALID_LABEL)
            );
        }
        assert!(!dir.path().join("keys.json").exists());
        assert!(keyring.0.lock().unwrap().secrets.is_empty());
        assert!(store
            .generate("密".repeat(80), KeyOptions::default())
            .is_ok());
    }

    #[test]
    fn wrong_missing_and_unavailable_private_keys_fail_closed() {
        let (_dir, keyring, store) = fixture();
        let first = store
            .generate("First".into(), KeyOptions::default())
            .unwrap();
        let second = store
            .generate("Second".into(), KeyOptions::default())
            .unwrap();
        let first_secret = keyring.get(first.id).unwrap();
        keyring.put(second.id, &first_secret).unwrap();
        assert_eq!(
            store.credential(second.id).err().as_deref(),
            Some(INVALID_SECRET)
        );
        keyring.delete(second.id).unwrap();
        assert_eq!(
            store.credential(second.id).err().as_deref(),
            Some(MISSING_SECRET)
        );
        keyring.0.lock().unwrap().fail_get = true;
        assert_eq!(
            store.credential(first.id).err().as_deref(),
            Some(UNAVAILABLE)
        );
        assert_eq!(
            store.credential(Uuid::new_v4()).err().as_deref(),
            Some(NO_KEY)
        );
        assert_eq!(store.list().unwrap().len(), 2);
    }

    #[test]
    fn failed_keyring_write_rolls_back_or_journals_cleanup_across_reopen() {
        let (_dir, keyring, store) = fixture();
        keyring.0.lock().unwrap().fail_after_put = true;
        assert_eq!(
            store
                .generate("Rejected".into(), KeyOptions::default())
                .err()
                .as_deref(),
            Some(UNAVAILABLE)
        );
        assert!(keyring.0.lock().unwrap().secrets.is_empty());
        assert!(store.0.read().unwrap().staged.is_empty());

        keyring.0.lock().unwrap().fail_delete = true;
        assert!(store
            .generate("Rejected again".into(), KeyOptions::default())
            .is_err());
        let file = store.0.read().unwrap();
        let staged = *file.staged.iter().next().unwrap();
        assert!(keyring.get(staged).is_ok());
        assert!(store.list().unwrap().is_empty());
        assert_eq!(store.credential(staged).err().as_deref(), Some(NO_KEY));

        let reopened = KeyStore::with_keyring(store.0.path.clone(), Box::new(keyring.clone()));
        {
            let mut inner = keyring.0.lock().unwrap();
            inner.fail_after_put = false;
            inner.fail_delete = false;
        }
        let active = reopened
            .generate("Recovered".into(), KeyOptions::default())
            .unwrap();
        assert!(matches!(keyring.get(staged), Err(keyring::Error::NoEntry)));
        assert!(reopened.0.read().unwrap().staged.is_empty());
        assert!(reopened.credential(active.id).is_ok());
    }

    #[test]
    fn failed_delete_keeps_entry_retryable_and_missing_keyring_entry_can_be_removed() {
        let (_dir, keyring, store) = fixture();
        let id = store
            .generate("Delete me".into(), KeyOptions::default())
            .unwrap()
            .id;
        keyring.0.lock().unwrap().fail_delete = true;
        assert_eq!(store.delete(id).err().as_deref(), Some(UNAVAILABLE));
        assert_eq!(store.list().unwrap()[0].id, id);
        assert!(store.credential(id).is_ok());

        keyring.0.lock().unwrap().fail_delete = false;
        keyring.delete(id).unwrap();
        store.delete(id).unwrap();
        store.delete(id).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert_eq!(store.credential(id).err().as_deref(), Some(NO_KEY));
    }

    #[test]
    fn overlapping_staged_and_active_metadata_is_rejected_without_deleting_secret() {
        let (_dir, keyring, store) = fixture();
        let id = store
            .generate("Retained".into(), KeyOptions::default())
            .unwrap()
            .id;
        let mut file = store.0.read().unwrap();
        file.staged.insert(id);
        store.0.write(&file).unwrap();
        assert_eq!(store.delete(id).err().as_deref(), Some(INVALID_FILE));
        assert_eq!(
            store
                .generate("Other".into(), KeyOptions::default())
                .err()
                .as_deref(),
            Some(INVALID_FILE)
        );
        assert!(keyring.get(id).is_ok());
    }

    #[test]
    fn separate_store_instances_do_not_lose_concurrent_generations() {
        let (_dir, keyring, first) = fixture();
        let second = KeyStore::with_keyring(first.0.path.clone(), Box::new(keyring.clone()));
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            for store in [&first, &second] {
                let start = &start;
                scope.spawn(move || {
                    start.wait();
                    for _ in 0..4 {
                        store
                            .generate("Concurrent".into(), KeyOptions::default())
                            .unwrap();
                    }
                });
            }
        });
        assert_eq!(first.list().unwrap().len(), 8);
        assert_eq!(keyring.0.lock().unwrap().secrets.len(), 8);
    }
}
