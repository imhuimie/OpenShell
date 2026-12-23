use crate::hosts::JumpPath;
use openshell_ssh::{Endpoint, HostTrust};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{self, BufReader},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const MAX_PENDING: usize = 64;
const CHALLENGE_TTL: Duration = Duration::from_secs(300);

pub(crate) struct TrustStore {
    path: PathBuf,
    pending: HashMap<String, (String, Instant)>,
}

#[derive(Serialize)]
pub(crate) struct KnownHost {
    endpoint: String,
    fingerprint: String,
}

impl TrustStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            pending: HashMap::new(),
        }
    }

    pub(crate) fn list(&self) -> Result<Vec<KnownHost>, String> {
        let _lock = self
            .lock()
            .map_err(|_| "无法锁定主机信任记录。".to_owned())?;
        Ok(self
            .read_known()?
            .into_iter()
            .map(|(endpoint, fingerprint)| KnownHost {
                endpoint,
                fingerprint,
            })
            .collect())
    }

    #[cfg(test)]
    fn prepare(
        &mut self,
        endpoint: &Endpoint,
        confirmation: Option<&str>,
    ) -> Result<HostTrust, String> {
        self.prepare_via(endpoint, None, confirmation)
    }

    pub(crate) fn prepare_via(
        &mut self,
        endpoint: &Endpoint,
        jump: Option<&JumpPath>,
        confirmation: Option<&str>,
    ) -> Result<HostTrust, String> {
        let key = key_for(endpoint, jump);
        let _lock = self
            .lock()
            .map_err(|_| "无法锁定主机信任记录。".to_owned())?;
        let mut known = self.read_known()?;
        if let Some(expected) = known.get(&key) {
            if confirmation.is_some_and(|fingerprint| fingerprint != expected) {
                return Err("已保存的主机指纹与待确认的指纹不同，未更新信任记录。".into());
            }
            return Ok(HostTrust::Known(expected.clone()));
        }

        let Some(confirmation) = confirmation else {
            return Ok(HostTrust::Unknown);
        };
        self.expire_challenges();
        if !self
            .pending
            .get(&key)
            .is_some_and(|(fingerprint, _)| fingerprint == confirmation)
        {
            return Err("待确认的主机指纹无效或已过期，请重新连接。".into());
        }
        known.insert(key.clone(), confirmation.to_owned());
        write_known(&self.path, &known).map_err(|_| "无法保存主机信任记录。".to_owned())?;
        self.pending.remove(&key);
        Ok(HostTrust::Known(confirmation.to_owned()))
    }

    #[cfg(test)]
    fn challenge(&mut self, endpoint: &Endpoint, fingerprint: String) {
        self.challenge_via(endpoint, None, fingerprint);
    }

    pub(crate) fn challenge_via(
        &mut self,
        endpoint: &Endpoint,
        jump: Option<&JumpPath>,
        fingerprint: String,
    ) {
        self.expire_challenges();
        if self.pending.len() == MAX_PENDING {
            if let Some(key) = self
                .pending
                .iter()
                .min_by_key(|(_, (_, time))| *time)
                .map(|(key, _)| key.clone())
            {
                self.pending.remove(&key);
            }
        }
        self.pending
            .insert(key_for(endpoint, jump), (fingerprint, Instant::now()));
    }

    fn expire_challenges(&mut self) {
        self.pending
            .retain(|_, (_, time)| time.elapsed() < CHALLENGE_TTL);
    }

    fn lock(&self) -> io::Result<File> {
        fs::create_dir_all(self.path.parent().expect("data path must have a parent"))?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.path.with_extension("lock"))?;
        file.lock()?;
        Ok(file)
    }

    fn read_known(&self) -> Result<BTreeMap<String, String>, String> {
        match File::open(&self.path) {
            Ok(file) => serde_json::from_reader(BufReader::new(file))
                .map_err(|_| "主机信任记录已损坏，未尝试连接。".to_owned()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(_) => Err("无法读取主机信任记录。".into()),
        }
    }
}

fn key_for(endpoint: &Endpoint, jump: Option<&JumpPath>) -> String {
    let mut key = format!("[{}]:{}", endpoint.host, endpoint.port);
    if let Some(path) = jump {
        if let Some(proxy) = &path.proxy {
            let protocol = match proxy.kind {
                openshell_ssh::ProxyKind::Socks5 => "SOCKS5",
                openshell_ssh::ProxyKind::Http => "HTTP",
            };
            key.push_str(&format!(" via {protocol} [{}]:{}", proxy.host, proxy.port));
            if let Some(user) = &proxy.username {
                key.push_str(" user ");
                key.push_str(&serde_json::to_string(user).expect("a string is valid JSON"));
            }
        }
        for hop in path.endpoints() {
            key.push_str(&format!(" via [{}]:{}", hop.host, hop.port));
        }
    }
    key
}

fn write_known(path: &Path, known: &BTreeMap<String, String>) -> io::Result<()> {
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(file.as_file_mut(), known)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_projects_only_persisted_endpoint_and_fingerprint_without_rewriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known-hosts.json");
        let mut store = TrustStore::new(path.clone());
        let mut endpoint = Endpoint {
            host: "::1".into(),
            port: 2222,
            username: "user".into(),
        };
        store.challenge(&endpoint, "SHA256:verified".into());
        assert!(store.list().unwrap().is_empty());
        assert!(!path.exists());
        assert!(matches!(
            store.prepare(&endpoint, Some("SHA256:verified")),
            Ok(HostTrust::Known(_))
        ));

        endpoint.port = 22;
        store.challenge(&endpoint, "SHA256:pending".into());
        let before = fs::read(&path).unwrap();
        let listed = serde_json::to_value(store.list().unwrap()).unwrap();
        assert_eq!(
            listed,
            serde_json::json!([{ "endpoint": "[::1]:2222", "fingerprint": "SHA256:verified" }])
        );
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(matches!(
            store.prepare(&endpoint, Some("SHA256:pending")),
            Ok(HostTrust::Known(_))
        ));
    }

    #[test]
    fn jump_challenges_and_keys_are_scoped_to_the_route() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = TrustStore::new(dir.path().join("known-hosts.json"));
        let target = Endpoint {
            host: "internal.test".into(),
            port: 22,
            username: "ops".into(),
        };
        let first = Endpoint {
            host: "gateway.test".into(),
            ..target.clone()
        };
        let second = Endpoint {
            port: 2222,
            ..first.clone()
        };
        let path = |hops: &[&Endpoint]| {
            let mut path = JumpPath::default();
            for hop in hops {
                path.push(None, (*hop).clone()).unwrap();
            }
            path
        };
        let chain = path(&[&first, &second]);
        let reversed = path(&[&second, &first]);
        let first = path(&[&first]);
        let second = path(&[&second]);
        let fingerprint = "SHA256:target";
        store.challenge_via(&target, Some(&first), fingerprint.into());
        assert!(store.prepare(&target, Some(fingerprint)).is_err());
        assert!(store
            .prepare_via(&target, Some(&second), Some(fingerprint))
            .is_err());
        assert!(matches!(
            store.prepare_via(&target, Some(&first), Some(fingerprint)),
            Ok(HostTrust::Known(_))
        ));
        assert!(matches!(
            store.prepare(&target, None),
            Ok(HostTrust::Unknown)
        ));
        assert!(matches!(
            store.prepare_via(&target, Some(&second), None),
            Ok(HostTrust::Unknown)
        ));
        assert_eq!(
            store.list().unwrap()[0].endpoint,
            "[internal.test]:22 via [gateway.test]:22"
        );
        store.challenge_via(&target, Some(&chain), fingerprint.into());
        for wrong in [&second, &reversed] {
            assert!(store
                .prepare_via(&target, Some(wrong), Some(fingerprint))
                .is_err());
        }
        assert!(matches!(
            store.prepare_via(&target, Some(&chain), Some(fingerprint)),
            Ok(HostTrust::Known(_))
        ));
        let mut reopened = TrustStore::new(dir.path().join("known-hosts.json"));
        assert!(matches!(
            reopened.prepare_via(&target, Some(&chain), None),
            Ok(HostTrust::Known(_))
        ));
        for wrong in [&second, &reversed] {
            assert!(matches!(
                reopened.prepare_via(&target, Some(wrong), None),
                Ok(HostTrust::Unknown)
            ));
        }
    }

    #[test]
    fn proxy_trust_binds_protocol_endpoint_account_and_jump_chain() {
        use crate::hosts::ProxyProfile;
        use openshell_ssh::ProxyKind;
        let dir = tempfile::tempdir().unwrap();
        let mut store = TrustStore::new(dir.path().join("known-hosts.json"));
        let endpoint = Endpoint {
            host: "internal.test".into(),
            port: 22,
            username: "ops".into(),
        };
        let proxy = ProxyProfile {
            kind: ProxyKind::Socks5,
            host: "proxy.test".into(),
            port: 1080,
            username: Some("desk".into()),
        };
        let mut path = JumpPath::default();
        path.proxy = Some(proxy.clone());
        assert!(!path.is_direct());
        let mut chain = path.clone();
        chain
            .push(
                None,
                Endpoint {
                    host: "jump.test".into(),
                    ..endpoint.clone()
                },
            )
            .unwrap();
        let fingerprint = "SHA256:proxied";
        store.challenge_via(&endpoint, Some(&path), fingerprint.into());
        let mut others = vec![JumpPath::default(), chain.clone()];
        for alternate in [
            ProxyProfile {
                kind: ProxyKind::Http,
                ..proxy.clone()
            },
            ProxyProfile {
                port: 1081,
                ..proxy.clone()
            },
            ProxyProfile {
                host: "other.test".into(),
                ..proxy.clone()
            },
            ProxyProfile {
                username: None,
                ..proxy.clone()
            },
        ] {
            let mut other = JumpPath::default();
            other.proxy = Some(alternate);
            others.push(other);
        }
        for other in &others {
            assert!(store
                .prepare_via(&endpoint, Some(other), Some(fingerprint))
                .is_err());
        }
        store
            .prepare_via(&endpoint, Some(&path), Some(fingerprint))
            .unwrap();
        for other in &others {
            assert!(matches!(
                store.prepare_via(&endpoint, Some(other), None),
                Ok(HostTrust::Unknown)
            ));
        }
        let mut without_proxy = chain.clone();
        without_proxy.proxy = None;
        assert_ne!(
            key_for(&endpoint, Some(&chain)),
            key_for(&endpoint, Some(&without_proxy))
        );
    }

    #[test]
    fn trust_requires_exact_challenge_and_persists_per_endpoint() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known-hosts.json");
        let mut store = TrustStore::new(path.clone());
        let mut endpoint = Endpoint {
            host: "localhost".into(),
            port: 22,
            username: "user".into(),
        };
        assert!(matches!(
            store.prepare(&endpoint, None),
            Ok(HostTrust::Unknown)
        ));
        store.challenge(&endpoint, "SHA256:verified".into());
        assert!(store.prepare(&endpoint, Some("SHA256:different")).is_err());
        endpoint.port = 2222;
        assert!(store.prepare(&endpoint, Some("SHA256:verified")).is_err());
        endpoint.port = 22;
        assert!(matches!(
            store.prepare(&endpoint, Some("SHA256:verified")),
            Ok(HostTrust::Known(_))
        ));
        let mut reopened = TrustStore::new(path);
        endpoint.username = "another".into();
        assert!(
            matches!(reopened.prepare(&endpoint, None), Ok(HostTrust::Known(key)) if key == "SHA256:verified")
        );
        reopened.challenge(&endpoint, "SHA256:different".into());
        assert!(reopened
            .prepare(&endpoint, Some("SHA256:different"))
            .is_err());
        assert!(
            matches!(reopened.prepare(&endpoint, None), Ok(HostTrust::Known(key)) if key == "SHA256:verified")
        );
    }
}
