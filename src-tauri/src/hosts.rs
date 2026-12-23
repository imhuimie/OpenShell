use crate::{bridge::checked_endpoint, keys::KeyStore};
#[cfg(target_os = "macos")]
use keyring::macos::MacCredential as NativeCredential;
#[cfg(target_os = "linux")]
use keyring::secret_service::SsCredential as NativeCredential;
#[cfg(target_os = "windows")]
use keyring::windows::WinCredential as NativeCredential;
use openshell_ssh::{Auth, Endpoint, Proxy, ProxyKind};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, BufReader},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

const SERVICE: &str = "app.openshell.desktop";
const MAX_PASSWORD: usize = 16 * 1024;
const MAX_KEY: usize = 128 * 1024;
const MAX_GROUP_LENGTH: usize = 80;
const MAX_TAGS: usize = 12;
const MAX_TAG_LENGTH: usize = 32;
const MISSING_CREDENTIAL: &str = "系统凭据库中找不到已保存的凭据，请重新保存或清除引用。";
const UNAVAILABLE_CREDENTIAL: &str = "系统凭据库不可用或已锁定，请解锁后重试。";
const INVALID_CREDENTIAL: &str = "系统凭据与主机档案不匹配或已损坏，请重新保存或清除引用。";
const INVALID_FILE: &str = "主机档案已损坏，未尝试更新或连接。";
const NO_HOST: &str = "找不到指定的主机档案。";
const CHANGED_HOST: &str = "主机档案的地址或认证方式已变更，请刷新后重新连接。";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AuthMethod {
    Password,
    PrivateKey,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum HostCredential {
    Password {
        password: String,
    },
    PrivateKey {
        key: String,
        passphrase: Option<String>,
    },
}

impl HostCredential {
    fn validate(&self) -> Result<AuthMethod, String> {
        match self {
            Self::Password { password }
                if !password.is_empty() && password.len() <= MAX_PASSWORD =>
            {
                Ok(AuthMethod::Password)
            }
            Self::PrivateKey { key, passphrase }
                if !key.is_empty()
                    && key.len() <= MAX_KEY
                    && passphrase.as_ref().is_none_or(|s| s.len() <= MAX_PASSWORD) =>
            {
                Ok(AuthMethod::PrivateKey)
            }
            _ => Err("凭据为空或超过大小限制。".into()),
        }
    }

    pub(crate) fn into_auth(mut self) -> Result<Auth, String> {
        self.validate()?;
        Ok(match &mut self {
            Self::Password { password } => Auth::Password(std::mem::take(password)),
            Self::PrivateKey { key, passphrase } => Auth::PrivateKey {
                key: std::mem::take(key),
                passphrase: passphrase.take(),
            },
        })
    }
}

impl Drop for HostCredential {
    fn drop(&mut self) {
        match self {
            Self::Password { password } => password.zeroize(),
            Self::PrivateKey { key, passphrase } => {
                key.zeroize();
                passphrase.zeroize();
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum CredentialUpdate {
    Keep,
    Clear,
    Replace {
        secret: HostCredential,
    },
    Generated {
        #[serde(rename = "keyId")]
        key_id: Uuid,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProxyProfile {
    pub(crate) kind: ProxyKind,
    pub(crate) host: String,
    pub(crate) port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) username: Option<String>,
}

impl ProxyProfile {
    fn normalize(&mut self, jump: Option<Uuid>, target: &Endpoint) -> Result<(), String> {
        if jump.is_some() {
            return Err("不能同时设置代理和跳板。".into());
        }
        if self
            .username
            .as_ref()
            .is_some_and(|name| name.contains(':') || !valid_proxy_field(name))
        {
            return Err("代理用户名应为 1 至 255 字节，不能包含冒号或控制字符。".into());
        }
        let endpoint = checked_endpoint(
            self.host.clone(),
            self.port,
            self.username.clone().unwrap_or_else(|| "anonymous".into()),
        )?;
        self.host = endpoint.host;
        for host in [&self.host, &target.host] {
            if host
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'.')
                && host.parse::<std::net::Ipv4Addr>().is_err()
            {
                return Err("请输入有效的代理和目标主机名或 IP 地址。".into());
            }
        }
        if self.username.is_some() {
            self.username = Some(endpoint.username);
        }
        if self.matches(target) {
            return Err("代理与目标不能使用同一地址和端口。".into());
        }
        Ok(())
    }

    fn matches(&self, target: &Endpoint) -> bool {
        self.port == target.port
            && self.host.trim_end_matches('.') == target.host.trim_end_matches('.')
    }
}

fn valid_proxy_field(value: &str) -> bool {
    (1..=255).contains(&value.len()) && !value.chars().any(char::is_control)
}

fn proxy_password<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Zeroizing<String>>, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?.map(Zeroizing::new))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveHostRequest {
    id: Option<Uuid>,
    name: String,
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    jump_host_id: Option<Uuid>,
    proxy: Option<ProxyProfile>,
    #[serde(default)]
    clear_proxy: bool,
    #[serde(default, deserialize_with = "proxy_password")]
    proxy_password: Option<Zeroizing<String>>,
    credential: CredentialUpdate,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostProfile {
    id: Uuid,
    name: String,
    #[serde(skip_serializing_if = "group_is_empty")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    jump_host_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<ProxyProfile>,
    has_stored_credential: bool,
    needs_passphrase: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedHost {
    profile: HostProfile,
    cleanup_pending: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeletedHost {
    cleanup_pending: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostRecord {
    name: String,
    #[serde(skip_serializing_if = "group_is_empty")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    jump_host_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<ProxyProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy_credential_ref: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_ref: Option<Uuid>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    needs_passphrase: bool,
}

impl HostRecord {
    fn profile(&self, id: Uuid) -> HostProfile {
        HostProfile {
            id,
            name: self.name.clone(),
            group: self.group.clone(),
            tags: self.tags.clone(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            auth_method: self.auth_method,
            jump_host_id: self.jump_host_id,
            proxy: self.proxy.clone(),
            has_stored_credential: self.credential_ref.is_some(),
            needs_passphrase: self.credential_ref.is_some() && self.needs_passphrase,
        }
    }

    fn slot(&self, host_id: Uuid) -> Option<CredentialSlot> {
        self.credential_ref.map(|generation| CredentialSlot {
            host_id,
            generation,
        })
    }

    fn proxy_slot(&self, host_id: Uuid) -> Option<CredentialSlot> {
        self.proxy_credential_ref.map(|generation| CredentialSlot {
            host_id,
            generation,
        })
    }

    fn resolve_proxy(
        &self,
        id: Uuid,
        credentials: &dyn CredentialStore,
    ) -> Result<Option<Proxy>, String> {
        let Some(proxy) = &self.proxy else {
            return Ok(None);
        };
        let password = if let Some(slot) = self.proxy_slot(id) {
            let bytes = credentials.get(slot).map_err(StoreError::message)?;
            let stored: ProxySecretRead =
                serde_json::from_slice(&bytes).map_err(|_| INVALID_CREDENTIAL)?;
            if stored.slot != slot || &stored.proxy != proxy {
                return Err(INVALID_CREDENTIAL.into());
            }
            Some(
                stored
                    .password
                    .filter(|value| valid_proxy_field(value))
                    .ok_or(INVALID_CREDENTIAL)?,
            )
        } else {
            None
        };
        Ok(Some(Proxy {
            kind: proxy.kind,
            host: proxy.host.clone(),
            port: proxy.port,
            username: proxy.username.clone(),
            password,
        }))
    }

    fn same_identity(&self, other: &Self) -> bool {
        self.host == other.host
            && self.port == other.port
            && self.username == other.username
            && self.auth_method == other.auth_method
    }
}

fn group_is_empty(group: &Option<String>) -> bool {
    group.as_deref().is_none_or(|group| group.trim().is_empty())
}

fn normalize_tags(tags: Vec<String>) -> Result<Vec<String>, String> {
    let mut seen = BTreeSet::new();
    let mut normalized = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if tag.chars().any(char::is_control) || trimmed.encode_utf16().count() > MAX_TAG_LENGTH {
            return Err(
                "主机标签无效：不能包含控制字符，每个标签最多 32 个 UTF-16 代码单元。".into(),
            );
        }
        if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
            if normalized.len() == MAX_TAGS {
                return Err("每个主机最多可添加 12 个标签。".into());
            }
            normalized.push(trimmed.to_owned());
        }
    }
    Ok(normalized)
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CredentialSlot {
    host_id: Uuid,
    generation: Uuid,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostFile {
    hosts: BTreeMap<Uuid, HostRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    cleanup: Vec<CredentialSlot>,
}

const REQUIRED_JUMP: &str = "请按配置的路径依次连接跳板，再使用最后一级的就绪会话连接。";

pub(crate) enum JumpUse {
    Terminal(JumpPath),
    Sftp(JumpPath),
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) struct JumpPath {
    pub(crate) proxy: Option<ProxyProfile>,
    hops: Vec<(Option<Uuid>, Endpoint)>,
}

impl JumpPath {
    pub(crate) fn endpoints(&self) -> impl Iterator<Item = &Endpoint> {
        self.hops.iter().map(|(_, endpoint)| endpoint)
    }

    pub(crate) fn is_direct(&self) -> bool {
        self.proxy.is_none() && self.hops.is_empty()
    }

    pub(crate) fn push(&mut self, id: Option<Uuid>, endpoint: Endpoint) -> Result<(), String> {
        if self.hops.len() >= openshell_ssh::MAX_JUMP_HOPS {
            return Err(format!(
                "SSH 路径最多允许 {} 个跳板。",
                openshell_ssh::MAX_JUMP_HOPS
            ));
        }
        self.check_target(id, &endpoint)?;
        self.hops.push((id, endpoint));
        Ok(())
    }

    pub(crate) fn check_target(&self, id: Option<Uuid>, target: &Endpoint) -> Result<(), String> {
        if self
            .proxy
            .as_ref()
            .is_some_and(|proxy| proxy.matches(target))
            || self.hops.iter().any(|(profile, hop)| {
                (id.is_some() && *profile == id)
                    || (hop.port == target.port
                        && hop.host.trim_end_matches('.') == target.host.trim_end_matches('.'))
            })
        {
            return Err("SSH 路径不能循环或重复使用同一地址和端口。".into());
        }
        Ok(())
    }
}

impl HostFile {
    fn is_jump(&self, id: Uuid) -> bool {
        self.hosts
            .values()
            .any(|host| host.jump_host_id == Some(id))
    }

    fn jump_path(&self, id: Uuid, target: &Endpoint, jump_id: Uuid) -> Result<JumpPath, String> {
        let mut path = JumpPath::default();
        let mut next = Some(jump_id);
        while let Some(parent) = next {
            let jump = self.hosts.get(&parent).ok_or("跳板主机不存在。")?;
            let endpoint = checked_endpoint(jump.host.clone(), jump.port, jump.username.clone())?;
            if let Some(proxy) = &jump.proxy {
                if jump.jump_host_id.is_some() || path.endpoints().any(|hop| proxy.matches(hop)) {
                    return Err(INVALID_FILE.into());
                }
                path.proxy = Some(proxy.clone());
            }
            path.push(Some(parent), endpoint)?;
            next = jump.jump_host_id;
        }
        path.check_target(Some(id), target)?;
        path.hops.reverse();
        Ok(path)
    }
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct SecretBinding {
    slot: CredentialSlot,
    host: String,
    port: u16,
    username: String,
}

impl SecretBinding {
    fn new(slot: CredentialSlot, endpoint: &Endpoint) -> Self {
        Self {
            slot,
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum SecretToStore<'a> {
    Password {
        password: &'a str,
    },
    PrivateKey {
        key: &'a str,
        passphrase: Option<&'a str>,
    },
}

#[derive(Serialize)]
struct SecretWrite<'a> {
    binding: SecretBinding,
    secret: SecretToStore<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SecretRead {
    binding: SecretBinding,
    secret: HostCredential,
}

#[derive(Serialize)]
struct ProxySecretWrite<'a> {
    slot: CredentialSlot,
    proxy: &'a ProxyProfile,
    password: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProxySecretRead {
    slot: CredentialSlot,
    proxy: ProxyProfile,
    #[serde(deserialize_with = "proxy_password")]
    password: Option<Zeroizing<String>>,
}

enum StoreError {
    Missing,
    Unavailable,
    TooLarge(u32),
}

impl StoreError {
    fn message(self) -> String {
        match self {
            Self::Missing => MISSING_CREDENTIAL.into(),
            Self::Unavailable => UNAVAILABLE_CREDENTIAL.into(),
            Self::TooLarge(limit) => {
                format!("凭据超过系统凭据库的大小限制（{limit} 字节），未保存。")
            }
        }
    }
}

impl From<keyring::Error> for StoreError {
    fn from(error: keyring::Error) -> Self {
        match error {
            keyring::Error::NoEntry => Self::Missing,
            keyring::Error::TooLong(_, limit) => Self::TooLarge(limit),
            _ => Self::Unavailable,
        }
    }
}

trait CredentialStore: Send + Sync {
    fn put(&self, slot: CredentialSlot, secret: &[u8]) -> Result<(), StoreError>;
    fn get(&self, slot: CredentialSlot) -> Result<Zeroizing<Vec<u8>>, StoreError>;
    fn delete(&self, slot: CredentialSlot) -> Result<(), StoreError>;
}

struct SystemStore;

impl SystemStore {
    fn entry(slot: CredentialSlot) -> Result<keyring::Entry, StoreError> {
        let account = format!("{}:{}", slot.host_id, slot.generation);
        let native = NativeCredential::new_with_target(None, SERVICE, &account)?;
        Ok(keyring::Entry::new_with_credential(Box::new(native)))
    }
}

impl CredentialStore for SystemStore {
    fn put(&self, slot: CredentialSlot, secret: &[u8]) -> Result<(), StoreError> {
        Ok(Self::entry(slot)?.set_secret(secret)?)
    }

    fn get(&self, slot: CredentialSlot) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        Ok(Zeroizing::new(Self::entry(slot)?.get_secret()?))
    }

    fn delete(&self, slot: CredentialSlot) -> Result<(), StoreError> {
        Ok(Self::entry(slot)?.delete_credential()?)
    }
}

#[derive(Clone)]
pub(crate) struct HostStore(Arc<HostStoreInner>);

struct HostStoreInner {
    path: PathBuf,
    credentials: Box<dyn CredentialStore>,
}

impl HostStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self::with_backend(path, Box::new(SystemStore))
    }

    fn with_backend(path: PathBuf, credentials: Box<dyn CredentialStore>) -> Self {
        Self(Arc::new(HostStoreInner { path, credentials }))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn resolve(
        &self,
        id: Uuid,
        expected: &Endpoint,
        expected_method: AuthMethod,
        supplied: Option<HostCredential>,
        passphrase: Option<Zeroizing<String>>,
        parent: Option<JumpUse>,
        expected_proxy: Option<&ProxyProfile>,
    ) -> Result<(Endpoint, Auth, Option<Proxy>), String> {
        self.run(|store, file| {
            let host = file.hosts.get(&id).ok_or(NO_HOST)?;
            let endpoint = checked_endpoint(host.host.clone(), host.port, host.username.clone())?;
            if &endpoint != expected || host.auth_method != expected_method || host.proxy.as_ref() != expected_proxy || (host.proxy.is_some() && parent.is_some()) {
                return Err(CHANGED_HOST.into());
            }
            if let Some(jump_id) = host.jump_host_id {
                let required = file.jump_path(id, &endpoint, jump_id)?;
                if !matches!(parent, Some(JumpUse::Terminal(path) | JumpUse::Sftp(path)) if path == required) {
                    return Err(REQUIRED_JUMP.into());
                }
            } else if matches!(parent, Some(JumpUse::Sftp(_))) {
                return Err("此主机未配置 SFTP 跳板，请刷新主机档案后重新连接。".into());
            }
            let mut secret = if let Some(slot) = host.slot(id) {
                if supplied.is_some() {
                    return Err("此主机使用已保存的凭据，无法用临时凭据替代。".into());
                }
                let bytes = store.credentials.get(slot).map_err(StoreError::message)?;
                let stored: SecretRead =
                    serde_json::from_slice(&bytes).map_err(|_| INVALID_CREDENTIAL.to_owned())?;
                if stored.binding != SecretBinding::new(slot, &endpoint)
                    || stored.secret.validate().ok() != Some(host.auth_method)
                {
                    return Err(INVALID_CREDENTIAL.into());
                }
                stored.secret
            } else {
                let secret = supplied.ok_or("此主机没有已保存的凭据，请为本次连接输入凭据。")?;
                if secret.validate()? != host.auth_method {
                    return Err("凭据类型与主机的认证方式不匹配。".into());
                }
                secret
            };
            match (&mut secret, passphrase, host.needs_passphrase) {
                (
                    HostCredential::PrivateKey {
                        passphrase: saved @ None,
                        ..
                    },
                    Some(value),
                    true,
                ) if host.credential_ref.is_some()
                    && !value.is_empty()
                    && value.len() <= MAX_PASSWORD =>
                {
                    *saved = Some(value.to_string());
                }
                (_, _, true) => return Err("请输入此主机私钥的有效口令。".into()),
                (_, Some(_), false) => {
                    return Err("此主机无需临时私钥口令，请刷新后重新连接。".into())
                }
                (_, None, false) => {}
            }
            let proxy = host.resolve_proxy(id, store.credentials.as_ref())?;
            Ok((endpoint, secret.into_auth()?, proxy))
        })
    }

    fn list(&self) -> Result<Vec<HostProfile>, String> {
        self.run(|_, file| {
            Ok(file
                .hosts
                .iter()
                .map(|(&id, host)| host.profile(id))
                .collect())
        })
    }

    fn save(&self, request: SaveHostRequest) -> Result<SavedHost, String> {
        let endpoint = checked_endpoint(request.host, request.port, request.username)?;
        let name = request.name.trim();
        if name.is_empty() || name.len() > 255 || name.chars().any(char::is_control) {
            return Err("主机档案名称无效。".into());
        }
        let group = request
            .group
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if group.is_some_and(|s| {
            s.encode_utf16().count() > MAX_GROUP_LENGTH || s.chars().any(char::is_control)
        }) {
            return Err("主机分组名称无效。".into());
        }
        let tags = normalize_tags(request.tags)?;
        let mut proxy = request.proxy;
        if let Some(proxy) = &mut proxy {
            if request.clear_proxy {
                return Err("不能同时设置和清除代理。".into());
            }
            proxy.normalize(request.jump_host_id, &endpoint)?;
        }
        if let Some(password) = &request.proxy_password {
            if proxy
                .as_ref()
                .and_then(|proxy| proxy.username.as_ref())
                .is_none()
                || !valid_proxy_field(password)
            {
                return Err("代理密码需要用户名，且应为 1 至 255 字节，不能包含控制字符。".into());
            }
        }
        self.run(|store, mut file| {
            let (id, old) = match request.id {
                Some(id) => (id, Some(file.hosts.get(&id).ok_or(NO_HOST)?)),
                None => (Uuid::new_v4(), None),
            };
            let old_slot = old.and_then(|host| host.slot(id));
            let old_proxy_slot = old.and_then(|host| host.proxy_slot(id));
            if old.is_some_and(|host| host.proxy.is_some())
                && proxy.is_none()
                && !request.clear_proxy
            {
                return Err("此主机已配置代理，请刷新档案后显式清除代理。".into());
            }
            let mut host = HostRecord {
                name: name.into(),
                group: group.map(str::to_owned),
                tags,
                host: endpoint.host.clone(),
                port: endpoint.port,
                username: endpoint.username.clone(),
                auth_method: request.auth_method,
                jump_host_id: request.jump_host_id,
                proxy,
                proxy_credential_ref: None,
                credential_ref: None,
                needs_passphrase: false,
            };
            if file.is_jump(id)
                && !old.is_some_and(|old| {
                    old.jump_host_id == host.jump_host_id
                        && old.proxy == host.proxy
                        && old.same_identity(&host)
                })
            {
                return Err("此主机正被用作跳板，请先解除引用再更改连接身份或设置跳板。".into());
            }
            if let Some(jump_id) = host.jump_host_id {
                file.jump_path(id, &endpoint, jump_id)?;
            }
            let mut staged = Vec::new();
            if let Some(proxy) = host.proxy.as_ref().filter(|proxy| proxy.username.is_some()) {
                if let Some(password) = request.proxy_password {
                    let slot = CredentialSlot {
                        host_id: id,
                        generation: Uuid::new_v4(),
                    };
                    let mut bytes = Zeroizing::new(Vec::new());
                    serde_json::to_writer(
                        &mut *bytes,
                        &ProxySecretWrite {
                            slot,
                            proxy,
                            password: &password,
                        },
                    )
                    .map_err(|_| "无法处理代理凭据。")?;
                    host.proxy_credential_ref = Some(slot.generation);
                    staged.push((slot, bytes));
                } else {
                    host.proxy_credential_ref = Some(
                        old.filter(|old| old.proxy == host.proxy)
                            .and_then(|old| old.proxy_credential_ref)
                            .ok_or("请为此代理用户名设置密码。")?,
                    );
                }
            }
            match request.credential {
                CredentialUpdate::Keep => {
                    if let Some(slot) = old_slot {
                        if !old.is_some_and(|old| host.same_identity(old)) {
                            return Err(
                                "更改主机地址、端口、用户名或认证方式时，请重新保存或清除凭据。"
                                    .into(),
                            );
                        }
                        host.credential_ref = Some(slot.generation);
                        host.needs_passphrase = old.unwrap().needs_passphrase;
                    }
                }
                CredentialUpdate::Clear => {}
                CredentialUpdate::Replace { secret } => {
                    if secret.validate()? != host.auth_method {
                        return Err("凭据类型与主机的认证方式不匹配。".into());
                    }
                    let slot = CredentialSlot {
                        host_id: id,
                        generation: Uuid::new_v4(),
                    };
                    let secret = match &secret {
                        HostCredential::Password { password } => {
                            SecretToStore::Password { password }
                        }
                        HostCredential::PrivateKey { key, passphrase } => {
                            host.needs_passphrase = passphrase.as_deref().is_none_or(str::is_empty)
                                && openshell_ssh::is_encrypted_openssh_key(key);
                            SecretToStore::PrivateKey {
                                key,
                                passphrase: passphrase.as_deref().filter(|value| !value.is_empty()),
                            }
                        }
                    };
                    let mut bytes = Zeroizing::new(Vec::new());
                    serde_json::to_writer(
                        &mut *bytes,
                        &SecretWrite {
                            binding: SecretBinding::new(slot, &endpoint),
                            secret,
                        },
                    )
                    .map_err(|_| "无法处理凭据。".to_owned())?;

                    host.credential_ref = Some(slot.generation);
                    staged.push((slot, bytes));
                }
                CredentialUpdate::Generated { .. } => return Err("无法读取密钥库凭据。".into()),
            }
            if !staged.is_empty() {
                // Journal both slots before the first keyring write so a partial update is recoverable.
                let before = file.cleanup.len();
                file.cleanup.extend(staged.iter().map(|(slot, _)| *slot));
                store.write(&file)?;
                for (slot, bytes) in staged {
                    if let Err(error) = store.credentials.put(slot, &bytes) {
                        store.clean(&mut file);
                        return Err(error.message());
                    }
                }
                file.cleanup.truncate(before);
            }
            if let Some(slot) =
                old_proxy_slot.filter(|slot| host.proxy_credential_ref != Some(slot.generation))
            {
                file.cleanup.push(slot);
            }
            if let Some(slot) = old_slot.filter(|slot| host.credential_ref != Some(slot.generation))
            {
                file.cleanup.push(slot);
            }
            let profile = host.profile(id);
            file.hosts.insert(id, host);
            store.write(&file)?;
            Ok(SavedHost {
                profile,
                cleanup_pending: store.clean(&mut file),
            })
        })
    }

    fn delete(&self, id: Uuid) -> Result<DeletedHost, String> {
        self.run(|store, mut file| {
            if file.is_jump(id) {
                return Err("此主机正被用作跳板，请先解除引用再删除。".into());
            }
            if let Some(host) = file.hosts.remove(&id) {
                file.cleanup.extend(host.slot(id));
                file.cleanup.extend(host.proxy_slot(id));
                store.write(&file)?;
            } else if !file.cleanup.iter().any(|slot| slot.host_id == id) {
                return Err(NO_HOST.into());
            }
            Ok(DeletedHost {
                cleanup_pending: store.clean(&mut file),
            })
        })
    }

    fn run<T>(
        &self,
        f: impl FnOnce(&HostStoreInner, HostFile) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = self.0.lock().map_err(|_| "无法锁定本地主机档案。")?;
        f(&self.0, self.0.read()?)
    }
}

impl HostStoreInner {
    fn lock(&self) -> io::Result<File> {
        fs::create_dir_all(parent_dir(&self.path))?;
        let mut lock_path = self.path.as_os_str().to_owned();
        lock_path.push(".lock");
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)?;
        lock.lock()?;
        Ok(lock)
    }

    fn read(&self) -> Result<HostFile, String> {
        let mut file: HostFile = match File::open(&self.path) {
            Ok(file) => serde_json::from_reader(BufReader::new(file)).map_err(|_| INVALID_FILE)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HostFile::default()),
            Err(_) => return Err("无法读取主机档案。".into()),
        };
        for host in file.hosts.values_mut() {
            if let Some(proxy) = &mut host.proxy {
                let target = checked_endpoint(host.host.clone(), host.port, host.username.clone())
                    .map_err(|_| INVALID_FILE)?;
                proxy
                    .normalize(host.jump_host_id, &target)
                    .map_err(|_| INVALID_FILE)?;
            }
            if host
                .proxy
                .as_ref()
                .is_some_and(|proxy| proxy.username.is_some())
                != host.proxy_credential_ref.is_some()
                || (host.proxy_credential_ref.is_some()
                    && host.proxy_credential_ref == host.credential_ref)
            {
                return Err(INVALID_FILE.into());
            }
        }
        if file.cleanup.iter().any(|slot| {
            file.hosts.get(&slot.host_id).is_some_and(|host| {
                host.credential_ref == Some(slot.generation)
                    || host.proxy_credential_ref == Some(slot.generation)
            })
        }) {
            return Err(INVALID_FILE.into());
        }
        Ok(file)
    }

    fn write(&self, file: &HostFile) -> Result<(), String> {
        write_atomic(&self.path, file).map_err(|_| "无法确认主机档案已保存，请刷新后重试。".into())
    }

    fn clean(&self, file: &mut HostFile) -> bool {
        let before = file.cleanup.len();
        file.cleanup.retain(|&slot| {
            !matches!(
                self.credentials.delete(slot),
                Ok(()) | Err(StoreError::Missing)
            )
        });
        (before != file.cleanup.len() && self.write(file).is_err()) || !file.cleanup.is_empty()
    }
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn write_atomic(path: &Path, file: &HostFile) -> io::Result<()> {
    let dir = parent_dir(path);
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(temp.as_file_mut(), file)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn hosts_list(state: State<'_, HostStore>) -> Result<Vec<HostProfile>, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.list())
        .await
        .map_err(|_| "无法读取主机档案。".to_owned())?
}

#[tauri::command]
pub(crate) async fn hosts_save(
    state: State<'_, HostStore>,
    keys: State<'_, KeyStore>,
    mut request: SaveHostRequest,
) -> Result<SavedHost, String> {
    let store = state.inner().clone();
    let keys = keys.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let CredentialUpdate::Generated { key_id } = &request.credential {
            if request.auth_method != AuthMethod::PrivateKey {
                return Err("生成的密钥只能用于私钥认证。".into());
            }
            request.credential = CredentialUpdate::Replace {
                secret: keys.credential(*key_id)?,
            };
        }
        store.save(request)
    })
    .await
    .map_err(|_| "无法保存主机档案。".to_owned())?
}

#[tauri::command]
pub(crate) async fn hosts_delete(
    state: State<'_, HostStore>,
    id: Uuid,
) -> Result<DeletedHost, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.delete(id))
        .await
        .map_err(|_| "无法删除主机档案。".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::{sync::Barrier, thread};

    #[derive(Default, Clone)]
    struct TestStore(Arc<Mutex<TestStoreInner>>);

    #[derive(Default)]
    struct TestStoreInner {
        entries: BTreeMap<(Uuid, Uuid), Vec<u8>>,
        unavailable: bool,
        fail_delete: bool,
        puts_until_failure: Option<usize>,
    }

    fn key(slot: CredentialSlot) -> (Uuid, Uuid) {
        (slot.host_id, slot.generation)
    }

    impl CredentialStore for TestStore {
        fn put(&self, slot: CredentialSlot, secret: &[u8]) -> Result<(), StoreError> {
            let mut inner = self.0.lock().unwrap();
            if inner.unavailable {
                return Err(StoreError::Unavailable);
            }
            if let Some(remaining) = inner.puts_until_failure.take() {
                if remaining == 1 {
                    return Err(StoreError::Unavailable);
                }
                inner.puts_until_failure = Some(remaining - 1);
            }
            inner.entries.insert(key(slot), secret.to_vec());
            Ok(())
        }

        fn get(&self, slot: CredentialSlot) -> Result<Zeroizing<Vec<u8>>, StoreError> {
            let inner = self.0.lock().unwrap();
            if inner.unavailable {
                return Err(StoreError::Unavailable);
            }
            inner
                .entries
                .get(&key(slot))
                .cloned()
                .map(Zeroizing::new)
                .ok_or(StoreError::Missing)
        }

        fn delete(&self, slot: CredentialSlot) -> Result<(), StoreError> {
            let mut inner = self.0.lock().unwrap();
            if inner.unavailable || inner.fail_delete {
                return Err(StoreError::Unavailable);
            }
            inner
                .entries
                .remove(&key(slot))
                .map(|_| ())
                .ok_or(StoreError::Missing)
        }
    }

    fn fixture() -> (tempfile::TempDir, TestStore, HostStore) {
        let dir = tempfile::tempdir().unwrap();
        let backend = TestStore::default();
        let store =
            HostStore::with_backend(dir.path().join("hosts.json"), Box::new(backend.clone()));
        (dir, backend, store)
    }

    fn request(
        id: Option<Uuid>,
        auth_method: AuthMethod,
        credential: CredentialUpdate,
    ) -> SaveHostRequest {
        SaveHostRequest {
            id,
            name: "Server".into(),
            group: None,
            tags: Vec::new(),
            host: "EXAMPLE.test".into(),
            port: 22,
            username: "user".into(),
            auth_method,
            jump_host_id: None,
            proxy: None,
            clear_proxy: false,
            proxy_password: None,
            credential,
        }
    }

    fn password(value: &str) -> HostCredential {
        HostCredential::Password {
            password: value.into(),
        }
    }

    fn replacement(value: &str) -> CredentialUpdate {
        CredentialUpdate::Replace {
            secret: password(value),
        }
    }

    fn save_password(store: &HostStore, id: Option<Uuid>, secret: &str) -> SavedHost {
        store
            .save(request(id, AuthMethod::Password, replacement(secret)))
            .unwrap()
    }

    fn active_slot(store: &HostStore, id: Uuid) -> CredentialSlot {
        store.0.read().unwrap().hosts[&id].slot(id).unwrap()
    }

    fn endpoint(host: &str, username: &str) -> Endpoint {
        Endpoint {
            host: host.into(),
            port: 22,
            username: username.into(),
        }
    }

    fn resolve(
        store: &HostStore,
        id: Uuid,
        supplied: Option<HostCredential>,
    ) -> Result<(Endpoint, Auth), String> {
        store
            .resolve(
                id,
                &endpoint("example.test", "user"),
                AuthMethod::Password,
                supplied,
                None,
                None,
                None,
            )
            .map(|(endpoint, auth, proxy)| {
                assert!(proxy.is_none());
                (endpoint, auth)
            })
    }

    fn proxied(id: Option<Uuid>, password: Option<&str>) -> SaveHostRequest {
        let mut req = request(id, AuthMethod::Password, CredentialUpdate::Keep);
        req.proxy = Some(ProxyProfile {
            kind: ProxyKind::Http,
            host: "PROXY.test.".into(),
            port: 8080,
            username: Some("account".into()),
        });
        req.proxy_password = password.map(|s| Zeroizing::new(s.into()));
        req
    }

    #[test]
    fn second_put_failure_preserves_both_credentials_and_reclaims_staged_slots() {
        let (_dir, backend, store) = fixture();
        let mut initial = proxied(None, Some("old-proxy"));
        initial.credential = replacement("old-ssh");
        let profile = store.save(initial).unwrap().profile;
        let previous = backend
            .0
            .lock()
            .unwrap()
            .entries
            .keys()
            .copied()
            .collect::<Vec<_>>();
        assert_eq!(previous.len(), 2);
        let mut update = proxied(Some(profile.id), Some("new-proxy"));
        update.credential = replacement("new-ssh");
        backend.0.lock().unwrap().puts_until_failure = Some(2);
        assert_eq!(
            store.save(update).err().as_deref(),
            Some(UNAVAILABLE_CREDENTIAL)
        );
        assert!(store.0.read().unwrap().cleanup.is_empty());
        assert!(backend
            .0
            .lock()
            .unwrap()
            .entries
            .keys()
            .copied()
            .eq(previous));
        let connection = store.resolve(
            profile.id,
            &endpoint("example.test", "user"),
            AuthMethod::Password,
            None,
            None,
            None,
            profile.proxy.as_ref(),
        );
        assert!(
            matches!(connection, Ok((_, Auth::Password(value), Some(Proxy { password: Some(pass), .. }))) if value == "old-ssh" && pass.as_str() == "old-proxy")
        );
    }

    #[test]
    fn proxy_password_is_separate_bound_and_cleared_only_explicitly() {
        let (dir, backend, store) = fixture();
        let input = serde_json::json!({
            "name":"Server", "host":"example.test", "username":"user", "port":22,
            "authMethod":"password", "credential":{"type":"replace", "secret":{"type":"password", "password":"ssh-marker"}},
            "proxy":{"kind":"http", "host":"PROXY.test.", "port":8080, "username":"account"}, "proxyPassword":"proxy-marker"
        });
        let saved = store.save(serde_json::from_value(input).unwrap()).unwrap();
        let id = saved.profile.id;
        let ipc = serde_json::to_string(&saved).unwrap();
        let path = dir.path().join("hosts.json");
        let disk = fs::read_to_string(&path).unwrap();
        for marker in ["proxy-marker", "ssh-marker", "proxyPassword"] {
            assert!(!ipc.contains(marker) && !disk.contains(marker));
        }
        assert!(!ipc.contains("proxyCredentialRef"));
        let store = HostStore::with_backend(path, Box::new(backend.clone()));
        let proxy = store.list().unwrap().pop().unwrap().proxy.unwrap();
        assert_eq!(proxy.host, "proxy.test.");
        let connect = || {
            store.resolve(
                id,
                &endpoint("example.test", "user"),
                AuthMethod::Password,
                None,
                None,
                None,
                Some(&proxy),
            )
        };
        assert_eq!(backend.0.lock().unwrap().entries.len(), 2);
        assert!(store.save(proxied(Some(id), None)).is_ok());
        assert!(
            matches!(connect(), Ok((_, Auth::Password(value), Some(Proxy {password: Some(pass), ..}))) if value == "ssh-marker" && pass.as_str() == "proxy-marker")
        );
        let mut edit = proxied(Some(id), None);
        edit.proxy.as_mut().unwrap().kind = ProxyKind::Socks5;
        assert!(store.save(edit).is_err());
        let old = store.0.read().unwrap().hosts[&id].proxy_slot(id).unwrap();
        let old_bytes = backend.0.lock().unwrap().entries[&key(old)].clone();
        store.save(proxied(Some(id), Some("replacement"))).unwrap();
        let new = store.0.read().unwrap().hosts[&id].proxy_slot(id).unwrap();
        assert!(old != new);
        backend
            .0
            .lock()
            .unwrap()
            .entries
            .insert(key(new), old_bytes);
        assert_eq!(connect().err().as_deref(), Some(INVALID_CREDENTIAL));
        let mut anonymous = proxied(Some(id), None);
        anonymous.proxy.as_mut().unwrap().username = None;
        backend.0.lock().unwrap().fail_delete = true;
        assert!(store.save(anonymous).unwrap().cleanup_pending);
        assert!(store
            .save(request(
                Some(id),
                AuthMethod::Password,
                CredentialUpdate::Keep
            ))
            .is_err());
        backend.0.lock().unwrap().fail_delete = false;
        let mut clear = request(Some(id), AuthMethod::Password, CredentialUpdate::Keep);
        clear.clear_proxy = true;
        assert!(!store.save(clear).unwrap().cleanup_pending);
        assert_eq!(backend.0.lock().unwrap().entries.len(), 1);
        assert!(resolve(&store, id, None).is_ok());
    }

    #[test]
    fn proxy_identity_is_checked_before_credentials_and_preserved_across_hops() {
        let (_dir, backend, store) = fixture();
        let mut req = proxied(None, Some("proxy-marker"));
        req.credential = replacement("ssh-marker");
        let root = store.save(req).unwrap().profile;
        let mut target = request(None, AuthMethod::Password, replacement("target-marker"));
        target.host = "target.test".into();
        target.jump_host_id = Some(root.id);
        let id = store.save(target).unwrap().profile.id;
        let mut edit = proxied(Some(root.id), Some("replacement"));
        edit.proxy.as_mut().unwrap().port += 1;
        assert!(store.save(edit).is_err());
        let mut route = JumpPath {
            proxy: root.proxy.clone(),
            hops: vec![],
        };
        assert!(!route.is_direct());
        let first = endpoint("example.test", "user");
        route.push(Some(root.id), first.clone()).unwrap();
        let connect = |path| {
            store.resolve(
                id,
                &endpoint("target.test", "user"),
                AuthMethod::Password,
                None,
                None,
                Some(JumpUse::Sftp(path)),
                None,
            )
        };
        assert!(connect(route.clone()).is_ok());
        backend.0.lock().unwrap().unavailable = true;
        assert_eq!(
            resolve(&store, root.id, None).err().as_deref(),
            Some(CHANGED_HOST)
        );
        assert_eq!(
            store
                .resolve(
                    root.id,
                    &first,
                    AuthMethod::Password,
                    None,
                    None,
                    Some(JumpUse::Terminal(JumpPath::default())),
                    root.proxy.as_ref()
                )
                .err()
                .as_deref(),
            Some(CHANGED_HOST)
        );
        route.proxy.as_mut().unwrap().username = None;
        assert_eq!(connect(route.clone()).err().as_deref(), Some(REQUIRED_JUMP));
        route.proxy = None;
        assert_eq!(connect(route).err().as_deref(), Some(REQUIRED_JUMP));
        backend.0.lock().unwrap().unavailable = false;
        let mut file = store.0.read().unwrap();
        let slot = file.hosts[&root.id].proxy_slot(root.id).unwrap();
        file.hosts
            .get_mut(&root.id)
            .unwrap()
            .proxy
            .as_mut()
            .unwrap()
            .kind = ProxyKind::Socks5;
        store.0.write(&file).unwrap();
        assert_eq!(
            store
                .resolve(
                    root.id,
                    &first,
                    AuthMethod::Password,
                    None,
                    None,
                    None,
                    file.hosts[&root.id].proxy.as_ref()
                )
                .err()
                .as_deref(),
            Some(INVALID_CREDENTIAL)
        );
        file.cleanup.push(slot);
        store.0.write(&file).unwrap();
        assert_eq!(store.list().err().as_deref(), Some(INVALID_FILE));
    }

    #[test]
    fn proxy_validation_rejects_invalid_endpoints_and_credentials() {
        let (_dir, backend, store) = fixture();
        assert!(store.save(proxied(None, None)).is_err());
        for value in ["", "a\rb", &"é".repeat(128)] {
            assert!(store.save(proxied(None, Some(value))).is_err());
            let mut req = proxied(None, Some("valid"));
            req.proxy.as_mut().unwrap().username = Some(value.into());
            assert!(store.save(req).is_err());
        }
        for name in [None, Some("user:name".into())] {
            let mut req = proxied(None, Some("valid"));
            req.proxy.as_mut().unwrap().username = name;
            assert!(store.save(req).is_err());
        }
        for host in ["EXAMPLE.test.", "http://proxy.test", "127.1"] {
            let mut req = proxied(None, Some("valid"));
            let proxy = req.proxy.as_mut().unwrap();
            proxy.host = host.into();
            proxy.port = 22;
            assert!(store.save(req).is_err());
        }
        for host in ["127.1", "127.0.0.1."] {
            let mut req = proxied(None, Some("valid"));
            req.host = host.into();
            assert!(store.save(req).is_err());
        }
        let mut req = proxied(None, Some("valid"));
        req.jump_host_id = Some(Uuid::new_v4());
        assert!(store.save(req).err().unwrap().contains("不能同时"));
        assert!(backend.0.lock().unwrap().entries.is_empty());
        let mut req = proxied(None, Some(&"x".repeat(255)));
        req.proxy.as_mut().unwrap().host = "[2001:db8::1]".into();
        let profile = store.save(req).unwrap().profile;
        assert_eq!(profile.proxy.unwrap().host, "2001:db8::1");
        store.delete(profile.id).unwrap();
        assert!(backend.0.lock().unwrap().entries.is_empty());
    }

    #[test]
    fn saved_jump_requires_matching_live_profile_before_keyring_access() {
        let (_dir, backend, store) = fixture();
        let mut jump = request(None, AuthMethod::Password, CredentialUpdate::Clear);
        jump.host = "jump.test".into();
        let jump_id = store.save(jump).unwrap().profile.id;
        let mut target = request(None, AuthMethod::Password, replacement("test"));
        target.jump_host_id = Some(jump_id);
        let profile = store.save(target).unwrap().profile;
        assert_eq!(
            serde_json::to_value(&profile).unwrap()["jumpHostId"],
            jump_id.to_string()
        );
        let id = profile.id;
        let connect = |parent: Option<&JumpPath>| {
            store.resolve(
                id,
                &endpoint("example.test", "user"),
                AuthMethod::Password,
                None,
                None,
                parent.cloned().map(JumpUse::Terminal),
                None,
            )
        };
        let via = |id, username| JumpPath {
            proxy: None,
            hops: vec![(Some(id), endpoint("jump.test", username))],
        };
        let live = via(jump_id, "user");
        backend.0.lock().unwrap().unavailable = true;
        for parent in [
            None,
            Some(via(Uuid::new_v4(), "user")),
            Some(via(jump_id, "other")),
        ] {
            assert_eq!(
                connect(parent.as_ref()).err().as_deref(),
                Some(REQUIRED_JUMP)
            );
        }
        backend.0.lock().unwrap().unavailable = false;
        assert!(connect(Some(&live)).is_ok());
        store
            .save(request(
                Some(id),
                AuthMethod::Password,
                CredentialUpdate::Keep,
            ))
            .unwrap();
        assert!(connect(None).is_ok());
        assert!(connect(Some(&live)).is_ok());
        backend.0.lock().unwrap().unavailable = true;
        let stale = store.resolve(
            id,
            &endpoint("example.test", "user"),
            AuthMethod::Password,
            None,
            None,
            Some(JumpUse::Sftp(live)),
            None,
        );
        assert!(stale.err().unwrap().contains("未配置 SFTP 跳板"));
        backend.0.lock().unwrap().unavailable = false;
        assert!(store.delete(jump_id).is_ok());
    }

    #[test]
    fn saved_chain_requires_every_live_hop_in_order_before_credentials() {
        let (dir, backend, store) = fixture();
        let mut parent = None;
        let mut path = JumpPath::default();
        for host in ["first.test", "last.test"] {
            let mut hop = request(None, AuthMethod::Password, CredentialUpdate::Clear);
            hop.host = host.into();
            hop.jump_host_id = parent;
            parent = Some(store.save(hop).unwrap().profile.id);
            path.push(parent, endpoint(host, "user")).unwrap();
        }
        let mut target = request(None, AuthMethod::Password, replacement("test"));
        target.jump_host_id = parent;
        let id = store.save(target).unwrap().profile.id;
        let reopened =
            HostStore::with_backend(dir.path().join("hosts.json"), Box::new(backend.clone()));
        let connect = |route: &JumpPath| {
            reopened.resolve(
                id,
                &endpoint("example.test", "user"),
                AuthMethod::Password,
                None,
                None,
                Some(JumpUse::Sftp(route.clone())),
                None,
            )
        };
        backend.0.lock().unwrap().unavailable = true;
        let mut wrong_id = path.clone();
        wrong_id.hops[0].0 = None;
        let mut stale = path.clone();
        stale.hops[0].1.username = "other".into();
        let mut reversed = path.clone();
        reversed.hops.reverse();
        let mut partial = path.clone();
        partial.hops.remove(0);
        for wrong in [wrong_id, stale, reversed, partial] {
            assert_eq!(connect(&wrong).err().as_deref(), Some(REQUIRED_JUMP));
        }
        backend.0.lock().unwrap().unavailable = false;
        assert!(connect(&path).is_ok());
        assert!(path
            .check_target(None, &endpoint("first.test.", "other"))
            .is_err());
        assert!(path
            .check_target(parent, &endpoint("new.test", "user"))
            .is_err());
    }

    #[test]
    fn jump_references_require_distinct_hosts_and_protect_identity() {
        let (_dir, _, store) = fixture();
        let jump = save_password(&store, None, "test").profile.id;
        let via = |id, host: &str, parent| {
            let mut req = request(id, AuthMethod::Password, CredentialUpdate::Clear);
            req.host = host.into();
            req.jump_host_id = Some(parent);
            store.save(req)
        };
        assert!(via(Some(jump), "other.test", jump).is_err());
        assert!(via(None, "example.test.", jump).is_err());
        assert!(via(None, "other.test", Uuid::new_v4()).is_err());
        let target = via(None, "other.test", jump).unwrap().profile.id;
        let third = via(None, "third.test", target).unwrap().profile.id;
        assert!(via(None, "example.test.", third).is_err());
        assert!(via(Some(target), "other.test", jump).is_ok());
        assert!(via(Some(target), "other.test", third).is_err());
        let fourth = via(None, "fourth.test", third).unwrap().profile.id;
        let fifth = via(None, "fifth.test", fourth).unwrap().profile.id;
        assert!(via(None, "sixth.test", fifth).is_err());
        assert!(store.delete(target).is_err());
        assert!(via(Some(jump), "example.test", target).is_err());
        assert!(store.delete(jump).is_err());
        let mut edit = request(Some(jump), AuthMethod::Password, CredentialUpdate::Clear);
        edit.username = "other".into();
        assert!(store.save(edit).is_err());
        assert!(resolve(&store, jump, None).is_ok());
    }

    #[test]
    fn cyclic_or_missing_ancestor_on_disk_cannot_be_used() {
        let (_dir, _, store) = fixture();
        let root = save_password(&store, None, "test").profile.id;
        let mut middle = request(None, AuthMethod::Password, CredentialUpdate::Clear);
        middle.host = "middle.test".into();
        middle.jump_host_id = Some(root);
        let last = store.save(middle).unwrap().profile.id;
        let mut file = store.0.read().unwrap();
        let target = endpoint("target.test", "user");
        let id = Uuid::new_v4();
        file.hosts.get_mut(&root).unwrap().jump_host_id = Some(last);
        assert!(file.jump_path(id, &target, last).is_err());
        file.hosts.remove(&root);
        assert!(file.jump_path(id, &target, last).is_err());
    }

    #[test]
    fn legacy_host_files_and_save_requests_do_not_require_group_or_tags() {
        let (dir, _, store) = fixture();
        let id = Uuid::new_v4();
        let path = dir.path().join("hosts.json");
        let mut record = serde_json::json!({
            "name": "Legacy host", "host": "example.test", "port": 22, "username": "user",
            "authMethod": "password"
        });
        let legacy_file = serde_json::json!({ "hosts": { (id.to_string()): record } });
        fs::write(&path, legacy_file.to_string()).unwrap();
        let profiles = serde_json::to_value(store.list().unwrap()).unwrap();
        assert_eq!(profiles[0]["id"], id.to_string());
        assert!(profiles[0].get("group").is_none());
        assert!(profiles[0].get("tags").is_none());

        record["id"] = serde_json::json!(id);
        record["credential"] = serde_json::json!({ "type": "keep" });
        let legacy_request = serde_json::from_value(record).unwrap();
        let saved = serde_json::to_value(store.save(legacy_request).unwrap()).unwrap();
        assert_eq!(saved["profile"]["id"], id.to_string());
        assert!(saved["profile"].get("group").is_none());
        assert!(saved["profile"].get("tags").is_none());
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(disk["hosts"][id.to_string()].get("group").is_none());
        assert!(disk["hosts"][id.to_string()].get("tags").is_none());
    }

    #[test]
    fn group_persists_and_can_be_renamed_or_cleared_without_changing_credentials() {
        let (dir, backend, store) = fixture();
        let path = dir.path().join("hosts.json");
        let mut create = request(None, AuthMethod::Password, replacement("group-secret"));
        create.group = Some("  生产环境  ".into());
        let saved = store.save(create).unwrap();
        assert_eq!(saved.profile.group.as_deref(), Some("生产环境"));
        let id = saved.profile.id;
        let slot = active_slot(&store, id);
        let original_secret = backend.get(slot).ok().unwrap();
        drop(store);

        let store = HostStore::with_backend(path.clone(), Box::new(backend.clone()));
        assert_eq!(store.list().unwrap()[0].group.as_deref(), Some("生产环境"));
        let rename = serde_json::from_value(serde_json::json!({
            "id": id, "name": "Server", "group": "Production / EU", "host": "example.test",
            "port": 22, "username": "user", "authMethod": "password",
            "credential": { "type": "keep" }
        }))
        .unwrap();
        let response = serde_json::to_value(store.save(rename).unwrap()).unwrap();
        assert_eq!(response["profile"]["group"], "Production / EU");
        assert_eq!(response["profile"]["hasStoredCredential"], true);
        assert_eq!(response["cleanupPending"], false);
        let ipc = response.to_string();
        assert!(!ipc.contains("credentialRef"));
        assert!(!ipc.contains("group-secret"));
        let disk = fs::read_to_string(&path).unwrap();
        assert!(!disk.contains("group-secret"));
        let disk: serde_json::Value = serde_json::from_str(&disk).unwrap();
        assert_eq!(disk["hosts"][id.to_string()]["group"], "Production / EU");
        assert!(active_slot(&store, id) == slot);
        assert_eq!(
            backend.get(slot).ok().unwrap().as_slice(),
            original_secret.as_slice()
        );
        assert!(
            matches!(resolve(&store, id, None), Ok((_, Auth::Password(value))) if value == "group-secret")
        );

        let mut clear_group = request(Some(id), AuthMethod::Password, CredentialUpdate::Keep);
        clear_group.group = Some("  \t ".into());
        let saved = serde_json::to_value(store.save(clear_group).unwrap()).unwrap();
        assert!(saved["profile"].get("group").is_none());
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(disk["hosts"][id.to_string()].get("group").is_none());
        assert!(active_slot(&store, id) == slot);
    }

    #[test]
    fn group_matches_the_frontend_length_limit_and_rejects_control_characters() {
        let (_dir, _, store) = fixture();
        let mut valid = request(None, AuthMethod::Password, CredentialUpdate::Keep);
        valid.group = Some("组".repeat(80));
        assert!(store.save(valid).is_ok());
        for group in ["组".repeat(81), "🖥".repeat(41), "Line\nbreak".into()] {
            let mut invalid = request(None, AuthMethod::Password, CredentialUpdate::Keep);
            invalid.group = Some(group);
            assert_eq!(
                store.save(invalid).err().as_deref(),
                Some("主机分组名称无效。")
            );
        }
        assert_eq!(store.list().unwrap().len(), 1);
    }

    #[test]
    fn tags_round_trip_and_can_be_changed_or_cleared_without_rebinding_credentials() {
        let (dir, backend, store) = fixture();
        let path = dir.path().join("hosts.json");
        let id = save_password(&store, None, "tag-secret").profile.id;
        let slot = active_slot(&store, id);
        let original_secret = backend.get(slot).ok().unwrap();
        let mut update = serde_json::json!({
            "id": id, "name": "Server", "host": "example.test", "port": 22,
            "username": "user", "authMethod": "password", "credential": { "type": "keep" },
            "tags": ["  Prod ", "prod", "  ", "EU", "eu", " Étage ", "étage", "核心"]
        });
        let expected = serde_json::json!(["Prod", "EU", "Étage", "核心"]);
        let mut invalid = update.clone();
        invalid["tags"] = serde_json::json!("not an array");
        assert!(serde_json::from_value::<SaveHostRequest>(invalid).is_err());
        let request = serde_json::from_value(update.clone()).unwrap();
        let saved = serde_json::to_value(store.save(request).unwrap()).unwrap();
        assert_eq!(saved["profile"]["tags"], expected);
        assert_eq!(saved["profile"]["hasStoredCredential"], true);
        assert_eq!(saved["cleanupPending"], false);
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(disk["hosts"][id.to_string()]["tags"], expected);
        drop(store);

        let store = HostStore::with_backend(path.clone(), Box::new(backend.clone()));
        let listed = serde_json::to_value(store.list().unwrap()).unwrap();
        assert_eq!(listed[0]["tags"], expected);
        assert!(active_slot(&store, id) == slot);
        assert_eq!(backend.get(slot).ok().unwrap(), original_secret);
        assert!(
            matches!(resolve(&store, id, None), Ok((_, Auth::Password(value))) if value == "tag-secret")
        );

        update["tags"] = serde_json::json!([]);
        let request = serde_json::from_value(update).unwrap();
        let saved = serde_json::to_value(store.save(request).unwrap()).unwrap();
        assert!(saved["profile"].get("tags").is_none());
        let disk: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(disk["hosts"][id.to_string()].get("tags").is_none());
        assert!(active_slot(&store, id) == slot);
        assert_eq!(backend.get(slot).ok().unwrap(), original_secret);
    }

    #[test]
    fn tag_validation_caps_distinct_values_and_utf16_length_and_rejects_controls() {
        let (dir, backend, store) = fixture();
        let path = dir.path().join("hosts.json");
        let mut valid = request(None, AuthMethod::Password, CredentialUpdate::Keep);
        let max_length = "🖥".repeat(16);
        valid.tags = (1..MAX_TAGS).map(|n| format!("tag {n}")).collect();
        valid
            .tags
            .extend([format!(" {max_length} "), "TAG 1".into(), " ".into()]);
        let saved = store.save(valid).unwrap();
        assert_eq!(saved.profile.tags.len(), MAX_TAGS);
        assert_eq!(saved.profile.tags.last(), Some(&max_length));
        let before = fs::read(&path).unwrap();

        let mut invalid_tags = vec![
            vec!["🖥".repeat(17)],
            vec!["组".repeat(33)],
            vec!["line\nbreak".into()],
            vec!["\ttrimmed control".into()],
            vec!["c1\u{0085}control".into()],
        ];
        invalid_tags.push((0..=MAX_TAGS).map(|n| n.to_string()).collect());
        for tags in invalid_tags {
            let mut invalid = request(
                Some(saved.profile.id),
                AuthMethod::Password,
                replacement("unused-secret"),
            );
            invalid.tags = tags;
            assert!(store.save(invalid).is_err());
        }
        assert_eq!(fs::read(path).unwrap(), before);
        assert!(backend.0.lock().unwrap().entries.is_empty());
    }

    #[test]
    fn disk_and_ipc_contain_no_secrets_and_both_auth_kinds_resolve_after_reopen() {
        let (dir, backend, store) = fixture();
        let password_id = save_password(&store, None, "pw-marker1").profile.id;
        let key_id = store
            .save(request(
                None,
                AuthMethod::PrivateKey,
                CredentialUpdate::Replace {
                    secret: HostCredential::PrivateKey {
                        key: "private-key-marker2\n".into(),
                        passphrase: Some("passphrase-marker3".into()),
                    },
                },
            ))
            .unwrap()
            .profile
            .id;
        drop(store);
        let path = dir.path().join("hosts.json");
        let disk = fs::read_to_string(&path).unwrap();
        assert!(disk.contains("credentialRef"));
        assert!(!disk.contains("\"secret\""));
        let store = HostStore::with_backend(path, Box::new(backend));
        let profiles = store.list().unwrap();
        assert_eq!(profiles.len(), 2);
        assert!(profiles
            .iter()
            .all(|profile| profile.has_stored_credential && profile.host == "example.test"));
        let ipc = serde_json::to_string(&profiles).unwrap();
        assert!(!ipc.contains("credentialRef"));
        for marker in ["pw-marker1", "private-key-marker2", "passphrase-marker3"] {
            assert!(!disk.contains(marker));
            assert!(!ipc.contains(marker));
        }
        assert!(
            matches!(resolve(&store, password_id, None), Ok((endpoint, Auth::Password(value)))
            if endpoint.host == "example.test" && endpoint.port == 22 && endpoint.username == "user" && value == "pw-marker1")
        );
        assert!(
            matches!(store.resolve(key_id, &endpoint("example.test", "user"), AuthMethod::PrivateKey, None, None, None, None), Ok((_, Auth::PrivateKey { key, passphrase }, None))
            if key == "private-key-marker2\n" && passphrase.as_deref() == Some("passphrase-marker3"))
        );
    }

    #[test]
    fn protected_saved_keys_require_only_a_transient_passphrase_when_not_remembered() {
        use openshell_ssh::{generate_key, KeyAlgorithm};
        let (dir, backend, store) = fixture();
        let target = endpoint("example.test", "user");
        let passphrase = "unlock-fixture-only";
        let private_key = generate_key(KeyAlgorithm::Rsa2048, Some(passphrase))
            .unwrap()
            .private_key;
        for remembered in [false, true] {
            let mut input = request(
                None,
                AuthMethod::PrivateKey,
                CredentialUpdate::Replace {
                    secret: HostCredential::PrivateKey {
                        key: private_key.to_string(),
                        passphrase: remembered.then(|| passphrase.to_owned()),
                    },
                },
            );
            input.host = target.host.clone();
            input.username = target.username.clone();
            let profile = store.save(input).unwrap().profile;
            assert_eq!(profile.needs_passphrase, !remembered);
            let bytes =
                backend.0.lock().unwrap().entries[&key(active_slot(&store, profile.id))].clone();
            assert!(
                bytes.len() <= 2560,
                "Windows credential blob: {} bytes",
                bytes.len()
            );
            assert_eq!(
                std::str::from_utf8(&bytes).unwrap().contains(passphrase),
                remembered
            );
            assert!(!fs::read_to_string(dir.path().join("hosts.json"))
                .unwrap()
                .contains(passphrase));
            let connect = |value: Option<&str>| {
                store.resolve(
                    profile.id,
                    &target,
                    AuthMethod::PrivateKey,
                    None,
                    value.map(|value| Zeroizing::new(value.to_owned())),
                    None,
                    None,
                )
            };
            assert_eq!(connect(None).is_ok(), remembered);
            assert_eq!(connect(Some(passphrase)).is_ok(), !remembered);
            assert!(
                matches!(connect((!remembered).then_some(passphrase)), Ok((_, Auth::PrivateKey { passphrase: Some(value), .. }, None)) if value == passphrase)
            );
        }
    }

    #[test]
    fn ipc_saves_only_metadata_and_does_not_accept_a_reference() {
        let (_dir, _, store) = fixture();
        let mut request_json = serde_json::json!({
            "name": "Wire host", "host": "example.test", "port": 2222, "username": "user",
            "authMethod": "privateKey",
            "credential": { "type": "replace", "secret": { "type": "privateKey", "key": "key-marker" } }
        });
        let request = serde_json::from_value(request_json.clone()).unwrap();
        let response = serde_json::to_value(store.save(request).unwrap()).unwrap();
        assert_eq!(response["cleanupPending"], false);
        assert_eq!(response["profile"]["authMethod"], "privateKey");
        assert_eq!(response["profile"]["hasStoredCredential"], true);
        let json = response.to_string();
        assert!(!json.contains("key-marker"));
        assert!(!json.contains("credentialRef"));
        request_json["credentialRef"] = serde_json::json!(Uuid::new_v4());
        assert!(serde_json::from_value::<SaveHostRequest>(request_json).is_err());
    }

    #[test]
    fn missing_or_unavailable_credentials_are_not_downgraded() {
        let (_dir, backend, store) = fixture();
        let id = save_password(&store, None, "old-secret").profile.id;
        backend.0.lock().unwrap().unavailable = true;
        assert_eq!(
            resolve(&store, id, None).err().as_deref(),
            Some(UNAVAILABLE_CREDENTIAL)
        );
        assert!(resolve(&store, id, Some(password("fallback"))).is_err());
        assert!(store.list().unwrap()[0].has_stored_credential);
        assert_eq!(
            store
                .save(request(
                    Some(id),
                    AuthMethod::Password,
                    replacement("new-secret")
                ))
                .err()
                .as_deref(),
            Some(UNAVAILABLE_CREDENTIAL)
        );
        backend.0.lock().unwrap().unavailable = false;
        assert!(
            matches!(resolve(&store, id, None), Ok((_, Auth::Password(value))) if value == "old-secret")
        );
        backend.0.lock().unwrap().entries.clear();
        assert_eq!(
            resolve(&store, id, None).err().as_deref(),
            Some(MISSING_CREDENTIAL)
        );
        assert!(resolve(&store, id, Some(password("fallback"))).is_err());
        assert!(store.list().unwrap()[0].has_stored_credential);
    }

    #[test]
    fn only_explicit_clear_detaches_an_existing_reference_for_temporary_auth() {
        let (_dir, backend, store) = fixture();
        let id = save_password(&store, None, "old-secret").profile.id;
        let mut rename = request(Some(id), AuthMethod::Password, CredentialUpdate::Keep);
        rename.name = "Renamed".into();
        assert!(store.save(rename).unwrap().profile.has_stored_credential);
        let mut wrong_host = request(Some(id), AuthMethod::Password, CredentialUpdate::Keep);
        wrong_host.host = "elsewhere.test".into();
        assert!(store.save(wrong_host).is_err());
        let wrong_type = request(Some(id), AuthMethod::PrivateKey, CredentialUpdate::Keep);
        assert!(store.save(wrong_type).is_err());
        assert!(
            matches!(resolve(&store, id, None), Ok((endpoint, Auth::Password(value)))
            if endpoint.host == "example.test" && value == "old-secret")
        );
        let mut clear = request(Some(id), AuthMethod::PrivateKey, CredentialUpdate::Clear);
        clear.host = "elsewhere.test".into();
        assert!(!store.save(clear).unwrap().profile.has_stored_credential);
        assert!(backend.0.lock().unwrap().entries.is_empty());
        let expected = endpoint("elsewhere.test", "user");
        assert!(store
            .resolve(
                id,
                &expected,
                AuthMethod::PrivateKey,
                None,
                None,
                None,
                None
            )
            .is_err());
        assert!(store
            .resolve(
                id,
                &expected,
                AuthMethod::PrivateKey,
                Some(password("wrong-type")),
                None,
                None,
                None
            )
            .is_err());
        let temporary = HostCredential::PrivateKey {
            key: "one-time-key".into(),
            passphrase: None,
        };
        assert!(
            matches!(store.resolve(id, &expected, AuthMethod::PrivateKey, Some(temporary), None, None, None), Ok((endpoint, Auth::PrivateKey { key, .. }, None))
            if endpoint.host == "elsewhere.test" && key == "one-time-key")
        );
        assert!(backend.0.lock().unwrap().entries.is_empty());
    }

    #[test]
    fn copied_reference_or_rebound_keyring_entry_cannot_supply_another_hosts_secret() {
        let (_dir, backend, store) = fixture();
        let first = save_password(&store, None, "first-secret").profile.id;
        let second = save_password(&store, None, "second-secret").profile.id;
        let first_slot = active_slot(&store, first);
        let second_slot = active_slot(&store, second);
        {
            let mut inner = backend.0.lock().unwrap();
            let copied_bytes = inner.entries[&key(first_slot)].clone();
            inner.entries.insert(key(second_slot), copied_bytes);
        }
        assert_eq!(
            resolve(&store, second, None).err().as_deref(),
            Some(INVALID_CREDENTIAL)
        );
        let mut file = store.0.read().unwrap();
        file.hosts.get_mut(&second).unwrap().credential_ref = Some(first_slot.generation);
        file.hosts.get_mut(&first).unwrap().username = "somebody-else".into();
        store.0.write(&file).unwrap();
        assert_eq!(
            resolve(&store, second, None).err().as_deref(),
            Some(MISSING_CREDENTIAL)
        );
        assert_eq!(
            store
                .resolve(
                    first,
                    &endpoint("example.test", "somebody-else"),
                    AuthMethod::Password,
                    None,
                    None,
                    None,
                    None
                )
                .err()
                .as_deref(),
            Some(INVALID_CREDENTIAL)
        );
    }

    #[test]
    fn stale_address_or_method_is_rejected_before_keyring_or_temporary_auth() {
        let (_dir, backend, store) = fixture();
        let id = save_password(&store, None, "initial-secret").profile.id;
        let before = endpoint("example.test", "user");
        backend.0.lock().unwrap().unavailable = true;
        assert_eq!(
            store
                .resolve(id, &before, AuthMethod::PrivateKey, None, None, None, None)
                .err()
                .as_deref(),
            Some(CHANGED_HOST)
        );
        let mut moved = request(Some(id), AuthMethod::Password, CredentialUpdate::Clear);
        moved.host = "elsewhere.test".into();
        assert!(store.save(moved).unwrap().cleanup_pending);
        assert_eq!(
            store
                .resolve(
                    id,
                    &before,
                    AuthMethod::Password,
                    Some(password("for-old-target")),
                    None,
                    None,
                    None
                )
                .err()
                .as_deref(),
            Some(CHANGED_HOST)
        );
        let current = endpoint("elsewhere.test", "user");
        assert!(
            matches!(store.resolve(id, &current, AuthMethod::Password, Some(password("for-current-target")), None, None, None),
            Ok((_, Auth::Password(value), None)) if value == "for-current-target")
        );
    }

    #[test]
    fn replacement_and_deletion_keep_retryable_state_when_cleanup_fails() {
        let (dir, backend, store) = fixture();
        let id = save_password(&store, None, "old-secret").profile.id;
        let old = active_slot(&store, id);
        backend.0.lock().unwrap().fail_delete = true;
        let saved = save_password(&store, Some(id), "new-secret");
        assert!(saved.cleanup_pending);
        let new = active_slot(&store, id);
        assert!(old != new);
        assert!(backend.get(old).is_ok());
        assert!(
            matches!(resolve(&store, id, None), Ok((_, Auth::Password(value))) if value == "new-secret")
        );
        assert!(store.delete(id).unwrap().cleanup_pending);
        assert!(store.list().unwrap().is_empty());
        assert_eq!(resolve(&store, id, None).err().as_deref(), Some(NO_HOST));
        assert!(backend.get(new).is_ok());
        drop(store);
        backend.0.lock().unwrap().fail_delete = false;
        let reopened =
            HostStore::with_backend(dir.path().join("hosts.json"), Box::new(backend.clone()));
        assert!(!reopened.delete(id).unwrap().cleanup_pending);
        assert!(backend.0.lock().unwrap().entries.is_empty());
        assert!(reopened.0.read().unwrap().cleanup.is_empty());
    }

    #[test]
    fn separate_store_instances_do_not_lose_concurrent_saves() {
        let (dir, backend, first) = fixture();
        let second =
            HostStore::with_backend(dir.path().join("hosts.json"), Box::new(backend.clone()));
        let start = Barrier::new(2);
        thread::scope(|scope| {
            for store in [&first, &second] {
                let start = &start;
                scope.spawn(move || {
                    start.wait();
                    for _ in 0..8 {
                        assert!(!save_password(store, None, "unique-slot").cleanup_pending);
                    }
                });
            }
        });
        assert_eq!(first.list().unwrap().len(), 16);
        assert_eq!(backend.0.lock().unwrap().entries.len(), 16);
    }

    #[test]
    fn interrupted_write_leaves_old_reference_and_reclaims_uncommitted_slot() {
        let (_dir, backend, store) = fixture();
        let id = save_password(&store, None, "active-secret").profile.id;
        let active = active_slot(&store, id);
        let staged = CredentialSlot {
            host_id: id,
            generation: Uuid::new_v4(),
        };
        let mut file = store.0.read().unwrap();
        file.cleanup.push(staged);
        store.0.write(&file).unwrap();
        assert!(backend.put(staged, b"uncommitted-secret").is_ok());
        assert!(
            matches!(resolve(&store, id, None), Ok((_, Auth::Password(value))) if value == "active-secret")
        );
        assert!(
            !store
                .save(request(
                    Some(id),
                    AuthMethod::Password,
                    CredentialUpdate::Keep
                ))
                .unwrap()
                .cleanup_pending
        );
        assert!(matches!(backend.get(staged), Err(StoreError::Missing)));
        assert!(backend.get(active).is_ok());
    }
}
