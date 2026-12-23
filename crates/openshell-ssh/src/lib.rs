#![forbid(unsafe_code)]

mod forwarding;
mod monitor;
mod proxy;
pub use proxy::{Proxy, ProxyKind};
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

pub const MAX_JUMP_HOPS: usize = 4;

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
    InvalidProxy,
    ProxyConnect(ErrorKind),
    ProxyAuthenticationRejected,
    ProxyHandshake,
    InvalidTerminalSize,
    Connect(ErrorKind),
    SetupTimeout,
    Transport,
    NetworkInterrupted,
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
            Self::InvalidProxy => f.write_str("代理配置或连接路径无效。"),
            Self::ProxyConnect(_) => f.write_str("无法连接代理服务器，未回落直连。"),
            Self::ProxyAuthenticationRejected => f.write_str("代理服务器拒绝了身份验证。"),
            Self::ProxyHandshake => f.write_str("代理隧道建立失败，未回落直连。"),
            Self::InvalidEndpoint => f.write_str("SSH host, port and username are required"),
            Self::InvalidTerminalSize => f.write_str("SSH terminal size must be nonzero"),
            Self::Connect(kind) => write!(f, "Could not open the SSH socket: {kind}"),
            Self::SetupTimeout => f.write_str("SSH session setup timed out"),
            Self::Transport => f.write_str("SSH transport failed"),
            Self::NetworkInterrupted => f.write_str("SSH 网络连接中断。"),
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

fn network_error(kind: ErrorKind) -> bool {
    matches!(
        kind,
        ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
            | ErrorKind::NetworkDown
            | ErrorKind::NetworkUnreachable
            | ErrorKind::HostUnreachable
            | ErrorKind::TimedOut
            | ErrorKind::BrokenPipe
            | ErrorKind::UnexpectedEof
    )
}

impl Error {
    pub fn retryable(&self) -> bool {
        match self {
            Self::Connect(kind) | Self::ProxyConnect(kind) => {
                *kind == ErrorKind::ConnectionRefused || network_error(*kind)
            }
            Self::NetworkInterrupted => true,
            _ => false,
        }
    }
}

impl From<russh::Error> for Error {
    fn from(error: russh::Error) -> Self {
        match error {
            russh::Error::KeepaliveTimeout => Self::NetworkInterrupted,
            russh::Error::IO(error) if network_error(error.kind()) => Self::NetworkInterrupted,
            _ => Self::Transport,
        }
    }
}

#[test]
fn retryable_requires_a_specific_network_failure() {
    assert!(Error::Connect(ErrorKind::ConnectionRefused).retryable());
    assert!(Error::Connect(ErrorKind::NetworkUnreachable).retryable());
    assert!(Error::from(russh::Error::KeepaliveTimeout).retryable());
    assert!(Error::from(russh::Error::IO(ErrorKind::ConnectionReset.into())).retryable());
    for error in [
        Error::Connect(ErrorKind::InvalidInput),
        Error::from(russh::Error::IO(ErrorKind::InvalidData.into())),
        Error::from(russh::Error::Disconnect),
        Error::from(russh::Error::SendError),
        Error::SetupTimeout,
        Error::InvalidPrivateKey,
        Error::AuthenticationRejected,
        Error::SessionClosed,
        Error::UnknownHost {
            fingerprint: String::new(),
        },
        Error::HostKeyChanged {
            expected: String::new(),
            actual: String::new(),
        },
    ] {
        assert!(!error.retryable(), "{error:?}");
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

#[derive(Clone)]
pub struct JumpHost {
    hops: usize,
    slots: Arc<tokio::sync::Semaphore>,
    client: SharedClient,
    closed: watch::Receiver<bool>,
}

impl JumpHost {
    async fn connect(
        mut self,
        endpoint: &Endpoint,
    ) -> Result<(tokio::io::DuplexStream, TransportGuard), Error> {
        let slot = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::ChannelOpenFailed)?;
        let host = endpoint.host.clone();
        let port = endpoint.port;
        let (ready, opened) = tokio::sync::oneshot::channel();
        let (cancel, cancelled) = tokio::sync::oneshot::channel::<()>();
        // Even after cancellation, collect a late open confirmation so russh can close the channel.
        tokio::spawn(async move {
            let _slot = slot;
            let channel = tokio::select! {
                biased;
                _ = self.closed.wait_for(|closed| *closed) => return,
                result = async {
                    let client = self.client.read().await;
                    let handle = client.as_ref().ok_or(Error::SessionClosed)?;
                    handle.channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
                        .await.map_err(|_| Error::ChannelOpenFailed)
                } => result,
            };
            let mut channel = match channel {
                Ok(channel) => channel.into_stream(),
                Err(error) => {
                    let _ = ready.send(Err(error));
                    return;
                }
            };
            let (stream, mut relay) = tokio::io::duplex(PACKET_SIZE);
            if ready.send(Ok(stream)).is_err() {
                return;
            }
            tokio::select! {
                biased;
                _ = self.closed.wait_for(|closed| *closed) => {},
                _ = cancelled => {},
                _ = tokio::io::copy_bidirectional(&mut relay, &mut channel) => {},
            }
        });
        let stream = opened.await.map_err(|_| Error::SessionClosed)??;
        Ok((stream, TransportGuard::Jump { _cancel: cancel }))
    }
}

enum TransportGuard {
    Tcp {
        socket: SocketGuard,
        proxied: bool,
    },
    Jump {
        _cancel: tokio::sync::oneshot::Sender<()>,
    },
}

pub struct Session {
    jump_host: Option<JumpHost>,
    monitor: MonitorExec,
    forwards: LocalForwards,
    read: ChannelReadHalf,
    write: SessionWriter,
    fingerprint: String,
    early_output: VecDeque<Vec<u8>>,
    exit_status: Option<u32>,
    remote_ended: bool,
    ending_client: Option<client::Handle<HostVerifier>>,
    closed: watch::Sender<bool>,
    _transport: TransportGuard,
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
    OpenJumpChannel,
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

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SetupTimeout {
    Short,
    #[default]
    Standard,
    Long,
    Extended,
}

impl SetupTimeout {
    pub fn duration(self) -> Duration {
        match self {
            Self::Short => Duration::from_secs(10),
            Self::Standard => OPEN_TIMEOUT,
            Self::Long => Duration::from_secs(60),
            Self::Extended => Duration::from_secs(120),
        }
    }
}

#[derive(Clone, Default)]
pub struct SessionOptions {
    pub jump: Option<JumpHost>,
    pub proxy: Option<Proxy>,
    pub keepalive: Keepalive,
    pub setup_timeout: SetupTimeout,
}

pub async fn open(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
) -> Result<Session, Error> {
    open_with_progress(
        endpoint,
        auth,
        size,
        trust,
        SessionOptions::default(),
        |_| {},
    )
    .await
}

pub async fn open_with_progress(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
    options: SessionOptions,
    mut progress: impl FnMut(ConnectionStage),
) -> Result<Session, Error> {
    validate_size(size)?;
    timeout(
        options.setup_timeout.duration(),
        open_session(endpoint, auth, size, trust, options, &mut progress),
    )
    .await
    .map_err(|_| Error::SetupTimeout)?
}

async fn authenticate(
    endpoint: Endpoint,
    auth: Auth,
    trust: HostTrust,
    options: SessionOptions,
    progress: &mut impl FnMut(ConnectionStage),
) -> Result<(client::Handle<HostVerifier>, String, TransportGuard), Error> {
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
        keepalive_interval: options.keepalive.interval(),
        ..client::Config::default()
    });
    let verifier = HostVerifier(trust.clone());
    let (mut client, transport) = if let Some(jump) = options.jump {
        if options.proxy.is_some() {
            return Err(Error::InvalidProxy);
        }
        progress(ConnectionStage::OpenJumpChannel);
        let (stream, guard) = jump.connect(&endpoint).await?;
        progress(ConnectionStage::Handshake);
        (
            client::connect_stream(config, stream, verifier).await?,
            guard,
        )
    } else {
        let proxied = options.proxy.is_some();
        let (stream, socket) = match options.proxy {
            Some(proxy) => proxy.connect(&endpoint, progress).await?,
            None => connect_tcp(&endpoint.host, endpoint.port, progress).await?,
        };
        progress(ConnectionStage::Handshake);
        (
            client::connect_stream(config, stream, verifier).await?,
            TransportGuard::Tcp { socket, proxied },
        )
    };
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
    Ok((client, fingerprint, transport))
}

async fn connect_tcp(
    host: &str,
    port: u16,
    progress: &mut impl FnMut(ConnectionStage),
) -> Result<(TcpStream, SocketGuard), Error> {
    let stream = if let Ok(ip) = host.parse::<IpAddr>() {
        progress(ConnectionStage::ConnectTcp);
        TcpStream::connect((ip, port)).await
    } else {
        progress(ConnectionStage::ResolveAddress);
        let addresses: Vec<_> = tokio::net::lookup_host((host, port))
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
    Ok((stream, socket))
}

async fn open_session(
    endpoint: Endpoint,
    auth: Auth,
    size: TerminalSize,
    trust: HostTrust,
    options: SessionOptions,
    progress: &mut impl FnMut(ConnectionStage),
) -> Result<Session, Error> {
    let hops = options.jump.as_ref().map_or(0, |parent| parent.hops + 1);
    let (client, fingerprint, transport) =
        authenticate(endpoint, auth, trust, options, progress).await?;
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
        jump_host: (hops < MAX_JUMP_HOPS).then(|| JumpHost {
            hops,
            slots: Arc::new(tokio::sync::Semaphore::new(16)),
            client: client.clone(),
            closed: closed_receiver.clone(),
        }),
        forwards: LocalForwards::new(client.clone(), closed_receiver.clone()),
        monitor: MonitorExec::new(client, closed_receiver),
        read,
        write,
        fingerprint,
        early_output: VecDeque::new(),
        exit_status: None,
        remote_ended: false,
        ending_client: None,
        closed,
        _transport: transport,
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
                Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Eof) => self.remote_ended = true,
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

    pub fn jump_host(&self) -> Option<JumpHost> {
        self.jump_host.clone().filter(|_| !*self.closed.borrow())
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
                Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Eof) => self.remote_ended = true,
                end @ (Some(ChannelMsg::Close) | None) => {
                    // Only the russh task knows why the sender vanished; batching may cancel next().
                    if end.is_none()
                        && matches!(self._transport, TransportGuard::Tcp { .. })
                        && !self.remote_ended
                        && self.exit_status.is_none()
                    {
                        if self.ending_client.is_none() {
                            self.ending_client = self.monitor.take_client().await;
                        }
                        if let Some(client) = &mut self.ending_client {
                            let result = client.await;
                            self.closed.send_replace(true);
                            result?;
                            return Ok(SessionEvent::Closed(None));
                        }
                    }
                    self.closed.send_replace(true);
                    return Ok(SessionEvent::Closed(self.exit_status));
                }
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
            _transport,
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
