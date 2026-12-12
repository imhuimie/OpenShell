#![forbid(unsafe_code)]

mod forwarding;
mod monitor;
pub mod sftp;

pub use forwarding::{ForwardInfo, LocalForwards};
pub use monitor::MonitorExec;

type SharedClient = Arc<tokio::sync::RwLock<Option<client::Handle<HostVerifier>>>>;

use std::{
    collections::VecDeque,
    fmt,
    io::ErrorKind,
    net::{IpAddr, Shutdown},
    sync::Arc,
    time::Duration,
};

use russh::{
    ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Disconnect, Preferred, client,
    keys::{
        Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
        decode_secret_key,
        key::safe_rng,
        ssh_key::{EcdsaCurve, LineEnding, private::RsaKeypair},
    },
};
use serde::{Deserialize, Serialize};
use tokio::{
    net::TcpStream,
    sync::{Mutex, watch},
    time::timeout,
};
use zeroize::Zeroizing;

const PACKET_SIZE: usize = 32 * 1024;
const CHANNEL_BUFFER: usize = 8;
const OPEN_TIMEOUT: Duration = Duration::from_secs(30);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub host: String,
    pub port: u16,
    pub username: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalSize {
    pub cols: u16,
    pub rows: u16,
}

pub enum Auth {
    Password(String),
    PrivateKey {
        key: String,
        passphrase: Option<String>,
    },
}

pub struct GeneratedKey {
    pub private_key: Zeroizing<String>,
    pub public_key: String,
    pub fingerprint: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyAlgorithm {
    #[default]
    Ed25519,
    EcdsaP256,
    Rsa2048,
}

impl KeyAlgorithm {
    fn matches(self, key: &PrivateKey) -> bool {
        match self {
            Self::Ed25519 => key.algorithm() == Algorithm::Ed25519,
            Self::EcdsaP256 => {
                key.algorithm()
                    == Algorithm::Ecdsa {
                        curve: EcdsaCurve::NistP256,
                    }
            }
            Self::Rsa2048 => key
                .public_key()
                .key_data()
                .rsa()
                .is_some_and(|key| key.key_size() == 2048),
        }
    }
}

pub fn generate_key(
    algorithm: KeyAlgorithm,
    passphrase: Option<&str>,
) -> Result<GeneratedKey, russh::keys::ssh_key::Error> {
    let mut rng = safe_rng();
    let key = match algorithm {
        KeyAlgorithm::Ed25519 => PrivateKey::random(&mut rng, Algorithm::Ed25519)?,
        KeyAlgorithm::EcdsaP256 => PrivateKey::random(
            &mut rng,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        )?,
        KeyAlgorithm::Rsa2048 => PrivateKey::new(RsaKeypair::random(&mut rng, 2048)?.into(), "")?,
    };
    let public_key = key.public_key().to_openssh()?;
    let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let private_key = match passphrase {
        Some(passphrase) => key
            .encrypt(&mut rng, passphrase)?
            .to_openssh(LineEnding::LF)?,
        None => key.to_openssh(LineEnding::LF)?,
    };
    Ok(GeneratedKey {
        private_key,
        public_key,
        fingerprint,
    })
}

pub fn private_key_matches(
    private_key: &[u8],
    algorithm: KeyAlgorithm,
    encrypted: bool,
    public_key: &str,
    fingerprint: &str,
) -> bool {
    PrivateKey::from_openssh(private_key).is_ok_and(|key| {
        key.is_encrypted() == encrypted
            && algorithm.matches(&key)
            && key.public_key().fingerprint(HashAlg::Sha256).to_string() == fingerprint
            && key
                .public_key()
                .to_openssh()
                .is_ok_and(|key| key == public_key)
    })
}

pub fn is_encrypted_openssh_key(private_key: &str) -> bool {
    PrivateKey::from_openssh(private_key).is_ok_and(|key| key.is_encrypted())
}

#[cfg(test)]
mod key_tests {
    use super::*;

    #[test]
    fn generates_encrypted_openssh_keys_with_matching_public_metadata() {
        for (algorithm, prefix) in [
            (KeyAlgorithm::Ed25519, "ssh-ed25519 "),
            (KeyAlgorithm::EcdsaP256, "ecdsa-sha2-nistp256 "),
            (KeyAlgorithm::Rsa2048, "ssh-rsa "),
        ] {
            let generated = generate_key(algorithm, Some("test-key-passphrase")).unwrap();
            assert!(generated.public_key.starts_with(prefix));
            assert!(generated.private_key.len() < 2048);
            assert!(is_encrypted_openssh_key(&generated.private_key));
            assert!(private_key_matches(
                generated.private_key.as_bytes(),
                algorithm,
                true,
                &generated.public_key,
                &generated.fingerprint,
            ));
            assert!(!private_key_matches(
                generated.private_key.as_bytes(),
                algorithm,
                false,
                &generated.public_key,
                &generated.fingerprint,
            ));
            assert!(decode_secret_key(&generated.private_key, Some("wrong")).is_err());
            let decoded =
                decode_secret_key(&generated.private_key, Some("test-key-passphrase")).unwrap();
            assert!(algorithm.matches(&decoded));
            assert_eq!(
                decoded.public_key().to_openssh().unwrap(),
                generated.public_key
            );
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostTrust {
    Known(String),
    Confirmed(String),
    Unknown,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    UnknownHost { fingerprint: String },
    HostKeyChanged { expected: String, actual: String },
    InvalidEndpoint,
    InvalidTerminalSize,
    Connect(ErrorKind),
    SetupTimeout,
    Transport,
    InvalidPrivateKey,
    NoModernRsaSignature,
    AuthenticationRejected,
    ChannelOpenFailed,
    PtyRejected,
    ShellRejected,
    SftpRejected,
    SftpHandshake,
    TooMuchEarlyOutput,
    OversizedOutput,
    SessionClosed,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownHost { fingerprint } => write!(f, "Unknown SSH host key: {fingerprint}"),
            Self::HostKeyChanged { expected, actual } => {
                write!(
                    f,
                    "SSH host key changed: expected {expected}, received {actual}"
                )
            }
            Self::InvalidEndpoint => f.write_str("SSH host, port and username are required"),
            Self::InvalidTerminalSize => f.write_str("SSH terminal size must be nonzero"),
            Self::Connect(kind) => write!(f, "Could not open the SSH socket: {kind}"),
            Self::SetupTimeout => f.write_str("SSH session setup timed out"),
            Self::Transport => f.write_str("SSH transport failed"),
            Self::InvalidPrivateKey => {
                f.write_str("Could not decode the SSH private key or passphrase")
            }
            Self::NoModernRsaSignature => {
                f.write_str("The SSH server does not support an RSA SHA-2 signature")
            }
            Self::AuthenticationRejected => f.write_str("SSH authentication was rejected"),
            Self::ChannelOpenFailed => f.write_str("Could not open the SSH session channel"),
            Self::PtyRejected => f.write_str("The SSH server rejected the terminal request"),
            Self::ShellRejected => f.write_str("The SSH server rejected the shell request"),
            Self::SftpRejected => f.write_str("服务器拒绝了 SFTP 子系统请求。"),
            Self::SftpHandshake => f.write_str("无法初始化 SFTP 连接。"),
            Self::TooMuchEarlyOutput => {
                f.write_str("The SSH server sent too much output before confirming the terminal")
            }
            Self::OversizedOutput => {
                f.write_str("The SSH server exceeded the advertised channel packet size")
            }
            Self::SessionClosed => f.write_str("The SSH session is closed"),
        }
    }
}

impl std::error::Error for Error {}

impl From<russh::Error> for Error {
    fn from(_: russh::Error) -> Self {
        Self::Transport
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum SessionEvent {
    Output(Vec<u8>),
    Closed(Option<u32>),
}

struct HostVerifier(HostTrust);

impl client::Handler for HostVerifier {
    type Error = Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Error> {
        let actual = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        match &self.0 {
            HostTrust::Known(expected) | HostTrust::Confirmed(expected) if *expected == actual => {
                Ok(true)
            }
            HostTrust::Known(expected) | HostTrust::Confirmed(expected) => {
                Err(Error::HostKeyChanged {
                    expected: expected.clone(),
                    actual,
                })
            }
            HostTrust::Unknown => Err(Error::UnknownHost {
                fingerprint: actual,
            }),
        }
    }
}

// Russh owns its transport task; shutting down this socket also wakes it during cancellation or backpressure.
struct SocketGuard(std::net::TcpStream);

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

pub struct Session {
    monitor: MonitorExec,
    forwards: LocalForwards,
    read: ChannelReadHalf,
    write: SessionWriter,
    fingerprint: String,
    early_output: VecDeque<Vec<u8>>,
    exit_status: Option<u32>,
    closed: watch::Sender<bool>,
    _socket: SocketGuard,
}

#[derive(Clone)]
pub struct SessionWriter {
    inner: Arc<WriteState>,
    closed: watch::Receiver<bool>,
}

struct WriteState {
    channel: ChannelWriteHalf<client::Msg>,
    input: Mutex<()>,
    size: Mutex<TerminalSize>,
}

enum Credentials {
    Password(Zeroizing<String>),
    PrivateKey {
        key: Zeroizing<String>,
        passphrase: Option<Zeroizing<String>>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionStage {
    ResolveAddress,
    ConnectTcp,
    Handshake,
    Authenticate,
    OpenChannel,
    RequestPty,
    StartShell,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Keepalive {
    Off,
    Short,
    #[default]
    Standard,
    Long,
}

impl Keepalive {
    fn interval(self) -> Option<Duration> {
        match self {
            Self::Off => None,
            Self::Short => Some(Duration::from_secs(15)),
            Self::Standard => Some(Duration::from_secs(30)),
            Self::Long => Some(Duration::from_secs(60)),
        }
    }
}

#[test]
fn keepalive_presets_preserve_default_and_disable_explicitly() {
    assert_eq!(
        Keepalive::default().interval(),
        Some(Duration::from_secs(30))
    );
    assert_eq!(Keepalive::Off.interval(), None);
    assert_eq!(Keepalive::Short.interval(), Some(Duration::from_secs(15)));
    assert_eq!(Keepalive::Long.interval(), Some(Duration::from_secs(60)));
}

pub async fn open(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
) -> Result<Session, Error> {
    open_with_progress(endpoint, auth, size, trust, Keepalive::default(), |_| {}).await
}

pub async fn open_with_progress(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
    keepalive: Keepalive,
    mut progress: impl FnMut(ConnectionStage),
) -> Result<Session, Error> {
    validate_size(size)?;
    timeout(
        OPEN_TIMEOUT,
        open_session(endpoint, auth, size, trust, keepalive, &mut progress),
    )
    .await
    .map_err(|_| Error::SetupTimeout)?
}

async fn authenticate(
    endpoint: Endpoint,
    auth: Auth,
    trust: HostTrust,
    keepalive: Keepalive,
    progress: &mut impl FnMut(ConnectionStage),
) -> Result<(client::Handle<HostVerifier>, String, SocketGuard), Error> {
    let credentials = match auth {
        Auth::Password(password) => Credentials::Password(Zeroizing::new(password)),
        Auth::PrivateKey { key, passphrase } => Credentials::PrivateKey {
            key: Zeroizing::new(key),
            passphrase: passphrase.map(Zeroizing::new),
        },
    };
    if endpoint.host.is_empty() || endpoint.port == 0 || endpoint.username.is_empty() {
        return Err(Error::InvalidEndpoint);
    }
    let stream = if let Ok(ip) = endpoint.host.parse::<IpAddr>() {
        progress(ConnectionStage::ConnectTcp);
        TcpStream::connect((ip, endpoint.port)).await
    } else {
        progress(ConnectionStage::ResolveAddress);
        let addresses: Vec<_> = tokio::net::lookup_host((endpoint.host.as_str(), endpoint.port))
            .await
            .map_err(|error| Error::Connect(error.kind()))?
            .collect();
        if addresses.is_empty() {
            return Err(Error::Connect(ErrorKind::InvalidInput));
        }
        progress(ConnectionStage::ConnectTcp);
        TcpStream::connect(addresses.as_slice()).await
    }
    .map_err(|error| Error::Connect(error.kind()))?;
    stream
        .set_nodelay(true)
        .map_err(|error| Error::Connect(error.kind()))?;
    let socket = stream
        .into_std()
        .map_err(|error| Error::Connect(error.kind()))?;
    let transport = socket
        .try_clone()
        .map_err(|error| Error::Connect(error.kind()))?;
    let socket = SocketGuard(socket);
    let stream = TcpStream::from_std(transport).map_err(|error| Error::Connect(error.kind()))?;
    let mut preferred = Preferred::DEFAULT;
    preferred
        .key
        .to_mut()
        .retain(|key| !matches!(key, Algorithm::Rsa { hash: None }));
    let config = Arc::new(client::Config {
        preferred,
        channel_buffer_size: CHANNEL_BUFFER,
        window_size: (PACKET_SIZE * CHANNEL_BUFFER) as u32,
        maximum_packet_size: PACKET_SIZE as u32,
        keepalive_interval: keepalive.interval(),
        ..client::Config::default()
    });
    progress(ConnectionStage::Handshake);
    let mut client = client::connect_stream(config, stream, HostVerifier(trust.clone())).await?;
    let fingerprint = match trust {
        HostTrust::Known(fingerprint) | HostTrust::Confirmed(fingerprint) => fingerprint,
        HostTrust::Unknown => return Err(Error::Transport),
    };
    progress(ConnectionStage::Authenticate);
    let authenticated = match credentials {
        Credentials::Password(mut password) => {
            client
                .authenticate_password(endpoint.username, std::mem::take(&mut *password))
                .await?
        }
        Credentials::PrivateKey { key, passphrase } => {
            let private_key =
                decode_secret_key(&key, passphrase.as_ref().map(|secret| secret.as_str()))
                    .map_err(|_| Error::InvalidPrivateKey)?;
            drop((key, passphrase));
            let hash = if matches!(private_key.algorithm(), Algorithm::Rsa { .. }) {
                match client.best_supported_rsa_hash().await? {
                    Some(Some(hash)) => Some(hash),
                    Some(None) => return Err(Error::NoModernRsaSignature),
                    None => Some(HashAlg::Sha512),
                }
            } else {
                None
            };
            client
                .authenticate_publickey(
                    endpoint.username,
                    PrivateKeyWithHashAlg::new(Arc::new(private_key), hash),
                )
                .await?
        }
    };
    if !authenticated.success() {
        return Err(Error::AuthenticationRejected);
    }
    Ok((client, fingerprint, socket))
}

async fn open_session(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
    keepalive: Keepalive,
    progress: &mut impl FnMut(ConnectionStage),
) -> Result<Session, Error> {
    let (client, fingerprint, socket) =
        authenticate(endpoint, auth, trust, keepalive, progress).await?;
    progress(ConnectionStage::OpenChannel);
    let channel = client
        .channel_open_session()
        .await
        .map_err(|_| Error::ChannelOpenFailed)?;
    let (read, channel) = channel.split();
    let (closed, closed_receiver) = watch::channel(false);
    let write = SessionWriter {
        inner: Arc::new(WriteState {
            channel,
            input: Mutex::new(()),
            size: Mutex::new(size),
        }),
        closed: closed_receiver.clone(),
    };
    let client = Arc::new(tokio::sync::RwLock::new(Some(client)));
    let mut session = Session {
        forwards: LocalForwards::new(client.clone(), closed_receiver.clone()),
        monitor: MonitorExec::new(client, closed_receiver),
        read,
        write,
        fingerprint,
        early_output: VecDeque::new(),
        exit_status: None,
        closed,
        _socket: socket,
    };
    progress(ConnectionStage::RequestPty);
    session
        .write
        .inner
        .channel
        .request_pty(
            true,
            "xterm-256color",
            size.cols.into(),
            size.rows.into(),
            0,
            0,
            &[],
        )
        .await?;
    session.confirm_request(Error::PtyRejected).await?;
    progress(ConnectionStage::StartShell);
    session.write.inner.channel.request_shell(true).await?;
    session.confirm_request(Error::ShellRejected).await?;
    Ok(session)
}

impl Session {
    async fn confirm_request(&mut self, rejected: Error) -> Result<(), Error> {
        loop {
            match self.read.wait().await {
                Some(ChannelMsg::Success) => return Ok(()),
                Some(ChannelMsg::Failure) => return Err(rejected),
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                    if self.early_output.len() == CHANNEL_BUFFER {
                        return Err(Error::TooMuchEarlyOutput);
                    }
                    self.early_output.push_back(output_bytes(&data)?);
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    self.exit_status = Some(exit_status)
                }
                Some(ChannelMsg::Close) | None => return Err(Error::SessionClosed),
                _ => {}
            }
        }
    }

    pub async fn write(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.write.write(bytes).await
    }

    pub async fn resize(&mut self, size: TerminalSize) -> Result<(), Error> {
        self.write.resize(size).await
    }

    pub fn writer(&self) -> SessionWriter {
        self.write.clone()
    }

    pub fn forwards(&self) -> LocalForwards {
        self.forwards.clone()
    }

    pub fn monitor(&self) -> MonitorExec {
        self.monitor.clone()
    }

    pub async fn next(&mut self) -> Result<SessionEvent, Error> {
        if *self.closed.borrow() {
            return Err(Error::SessionClosed);
        }
        if let Some(data) = self.early_output.pop_front() {
            return Ok(SessionEvent::Output(data));
        }
        loop {
            match self.read.wait().await {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                    return output_bytes(&data).map(SessionEvent::Output);
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    self.exit_status = Some(exit_status)
                }
                Some(ChannelMsg::Close) | None => {
                    self.closed.send_replace(true);
                    return Ok(SessionEvent::Closed(self.exit_status));
                }
                // EOF only closes the remote output direction; exit status and close can still follow.
                _ => {}
            }
        }
    }

    pub async fn close(self) {
        let Self {
            read,
            write,
            monitor,
            closed,
            _socket,
            ..
        } = self;
        let was_closed = closed.send_replace(true);
        drop(read);
        let _ = timeout(CLOSE_TIMEOUT, async {
            if !was_closed {
                let _ = write.inner.channel.close().await;
            }
            if let Some(client) = monitor.take_client().await {
                let _ = client.disconnect(Disconnect::ByApplication, "", "").await;
                let _ = client.await;
            }
        })
        .await;
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }
}

impl SessionWriter {
    pub async fn write(&self, bytes: &[u8]) -> Result<(), Error> {
        self.while_open(async {
            let _input = self.inner.input.lock().await;
            for chunk in bytes.chunks(PACKET_SIZE) {
                self.inner.channel.data_bytes(chunk.to_vec()).await?;
            }
            Ok(())
        })
        .await
    }

    pub async fn resize(&self, size: TerminalSize) -> Result<(), Error> {
        validate_size(size)?;
        self.while_open(async {
            let mut previous = self.inner.size.lock().await;
            if *previous != size {
                self.inner
                    .channel
                    .window_change(size.cols.into(), size.rows.into(), 0, 0)
                    .await?;
                *previous = size;
            }
            Ok(())
        })
        .await
    }

    async fn while_open(
        &self,
        operation: impl Future<Output = Result<(), Error>>,
    ) -> Result<(), Error> {
        let mut closed = self.closed.clone();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err(Error::SessionClosed),
            result = operation => result,
        }
    }
}

fn validate_size(size: TerminalSize) -> Result<(), Error> {
    if size.cols == 0 || size.rows == 0 {
        return Err(Error::InvalidTerminalSize);
    }
    Ok(())
}

fn output_bytes(data: &[u8]) -> Result<Vec<u8>, Error> {
    if data.len() > PACKET_SIZE {
        return Err(Error::OversizedOutput);
    }
    Ok(data.to_vec())
}
