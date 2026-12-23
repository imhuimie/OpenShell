use std::{future::Future, sync::Arc, time::Duration};

use openshell_monitor::{MAX_STDERR_BYTES, MonitorErrorKind, Request, Response};
use openshell_ssh::{
    Auth, ConnectionStage, Endpoint, Error, HostTrust, KeyAlgorithm, Session, SessionEvent,
    TerminalSize, generate_key, open, open_with_progress, sftp,
};
use russh::{
    Channel, ChannelId, Pty,
    keys::{Algorithm, HashAlg, PrivateKey, PublicKey},
    server::{self, ChannelOpenHandle, Msg, VerifiedPublicKey},
};
use tokio::{
    net::TcpListener,
    sync::mpsc::{self, UnboundedReceiver, UnboundedSender},
    task::JoinHandle,
    time::timeout,
};

#[path = "loopback/proxy.rs"]
mod proxy;

const SIZE: TerminalSize = TerminalSize { cols: 84, rows: 26 };
const OUTPUT_SIZE: usize = 2 * 1024 * 1024;
const PASSWORD: &str = "loopback fixture password";
const PASSPHRASE: &str = "loopback fixture passphrase";

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Auth(usize),
    Pty(usize, String, u32, u32, u32, u32),
    Shell(usize),
    Resize(usize, u32, u32, u32, u32),
    OutputStarted(usize),
    OutputFinished(usize),
    InputFinished(usize),
    JumpOpening,
    JumpClosed,
    MonitorOpening,
    MonitorRequested,
    MonitorClosed,
    Sftp(usize),
    Disconnected(usize),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shell {
    Echo,
    Jump(u16),
    RejectPty,
    DenyStart,
    Flood,
    Duplex,
    Monitor(Probe),
    #[cfg(target_os = "linux")]
    KernelPty,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Probe {
    Overview,
    #[cfg(target_os = "linux")]
    Inventory,
    OversizedStderr,
    Pending,
    DelayedOpen,
    Reject,
}

#[cfg(target_os = "linux")]
struct KernelPty {
    _master: std::os::fd::OwnedFd,
    slave: std::fs::File,
}

#[cfg(target_os = "linux")]
impl KernelPty {
    fn new() -> Self {
        use rustix::pty::{OpenptFlags, ioctl_tiocgptpeer, openpt, unlockpt};

        let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC;
        let master = openpt(flags).unwrap();
        unlockpt(&master).unwrap();
        let slave = ioctl_tiocgptpeer(&master, flags).unwrap().into();
        Self {
            _master: master,
            slave,
        }
    }

    fn resize(&self, cols: u32, rows: u32, width: u32, height: u32) {
        use rustix::termios::{Winsize, tcsetwinsize};

        tcsetwinsize(
            &self.slave,
            Winsize {
                ws_row: rows.try_into().unwrap(),
                ws_col: cols.try_into().unwrap(),
                ws_xpixel: width.try_into().unwrap(),
                ws_ypixel: height.try_into().unwrap(),
            },
        )
        .unwrap();
    }

    fn stty_size(&self) -> Vec<u8> {
        let output = std::process::Command::new("stty")
            .arg("size")
            .stdin(self.slave.try_clone().unwrap())
            .output()
            .unwrap();
        assert!(output.status.success());
        output.stdout
    }
}

struct Handler {
    id: usize,
    events: UnboundedSender<Event>,
    shell: Shell,
    user_key: Option<PublicKey>,
    channel: Option<Channel<Msg>>,
    sftp_server: Option<std::path::PathBuf>,
    sftp_channel: Option<ChannelId>,
    monitor_channel: Option<ChannelId>,
    open_gate: Option<tokio::sync::oneshot::Receiver<()>>,
    input_bytes: usize,
    #[cfg(target_os = "linux")]
    pty: Option<KernelPty>,
}

impl Drop for Handler {
    fn drop(&mut self) {
        let _ = self.events.send(Event::Disconnected(self.id));
    }
}

impl server::Handler for Handler {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        self.events.send(Event::Auth(self.id)).unwrap();
        if user == "test" && password == PASSWORD {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<server::Auth, Self::Error> {
        self.events.send(Event::Auth(self.id)).unwrap();
        if user == "test" && self.user_key.as_ref() == Some(key.public_key) {
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        target: &str,
        port: u32,
        source: &str,
        _: u32,
        reply: ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if let Shell::Jump(allowed) = self.shell {
            assert_eq!(source, "127.0.0.1");
            assert_eq!(port, u32::from(allowed));
            self.events.send(Event::JumpOpening).unwrap();
            if target == "127.0.0.1" {
                return Ok(());
            }
            let gate = match target {
                "delayed.invalid" => self.open_gate.take(),
                "target.invalid" => None,
                _ => panic!("unexpected jump destination"),
            };
            tokio::spawn(async move {
                if let Some(gate) = gate {
                    gate.await.unwrap();
                }
                let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", allowed))
                    .await
                    .unwrap();
                reply.accept().await;
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut socket).await;
            });
            return Ok(());
        }
        assert_eq!((target, source), ("127.0.0.1", "127.0.0.1"));
        if port == 8080 {
            reply.accept().await;
            tokio::spawn(async move {
                let mut stream = channel.into_stream();
                let (mut read, mut write) = tokio::io::split(&mut stream);
                let _ = tokio::io::copy(&mut read, &mut write).await;
            });
        }
        Ok(())
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if self.channel.is_some()
            && let Shell::Monitor(probe) = self.shell
        {
            self.monitor_channel = Some(channel.id());
            self.events.send(Event::MonitorOpening).unwrap();
            if probe == Probe::DelayedOpen
                && let Some(gate) = self.open_gate.take()
            {
                tokio::spawn(async move {
                    if gate.await.is_ok() {
                        reply.accept().await;
                    }
                });
                return Ok(());
            }
        } else {
            self.channel = Some(channel);
        }
        reply.accept().await;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        id: ChannelId,
        name: &str,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.events.send(Event::Sftp(self.id)).unwrap();
        let Some(executable) = &self.sftp_server else {
            return session.channel_failure(id);
        };
        assert_eq!(name, "sftp");
        let channel = self.channel.take().unwrap();
        assert_eq!(channel.id(), id);
        self.sftp_channel = Some(id);
        session.channel_success(id)?;
        let mut child = tokio::process::Command::new(executable)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let (mut remote_read, mut remote_write) = tokio::io::split(channel.into_stream());
            tokio::select! {
                _ = tokio::io::copy(&mut remote_read, &mut input) => {},
                _ = tokio::io::copy(&mut output, &mut remote_write) => {},
            }
            let _ = remote_write.shutdown().await;
        });
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        let Shell::Monitor(probe) = self.shell else {
            return session.channel_failure(channel);
        };
        assert_eq!(Some(channel), self.monitor_channel);
        assert_ne!(Some(channel), self.channel.as_ref().map(Channel::id));
        let expected = match probe {
            #[cfg(target_os = "linux")]
            Probe::Inventory => Request::Inventory,
            _ => Request::Overview,
        };
        assert_eq!(data, expected.command().unwrap().as_bytes());
        self.events.send(Event::MonitorRequested).unwrap();
        if probe == Probe::Reject {
            return session.channel_failure(channel);
        }
        session.channel_success(channel)?;
        match probe {
            #[cfg(target_os = "linux")]
            Probe::Inventory => {
                // Only execute the fixed local collector, never bytes received over SSH.
                let output = tokio::process::Command::new("/bin/sh")
                    .arg("-c")
                    .arg(Request::Inventory.command().unwrap())
                    .kill_on_drop(true)
                    .output()
                    .await
                    .unwrap();
                session.data(channel, output.stdout)?;
                session.extended_data(channel, 1, output.stderr)?;
                session.eof(channel)?;
                session.exit_status_request(channel, output.status.code().unwrap() as u32)?;
                session.close(channel)
            }
            Probe::Overview => {
                session.data(channel, b"1700000000\n100.00 0.00\n0.05 0.06 0.07 1/1 1\nMemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\ncpu 1 2 3 4 5 6 7 8\ncpu0 1 2 3 4 5 6 7 8\n".as_slice())?;
                session.extended_data(channel, 1, b"\nopenshell-monitor-status:0\n".as_slice())?;
                session.eof(channel)?;
                session.exit_status_request(channel, 0)?;
                session.close(channel)
            }
            Probe::OversizedStderr => {
                session.extended_data(channel, 1, vec![b'x'; MAX_STDERR_BYTES + 1])
            }
            Probe::Pending => Ok(()),
            Probe::DelayedOpen | Probe::Reject => unreachable!(),
        }
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if matches!(self.shell, Shell::Jump(_))
            && self.channel.as_ref().map(Channel::id) != Some(channel)
        {
            let _ = self.events.send(Event::JumpClosed);
        }
        if Some(channel) == self.monitor_channel {
            self.events.send(Event::MonitorClosed).unwrap();
        }
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        width: u32,
        height: u32,
        _: &[(Pty, u32)],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.events
            .send(Event::Pty(self.id, term.into(), cols, rows, width, height))
            .unwrap();
        if self.shell == Shell::RejectPty {
            session.channel_failure(channel)
        } else {
            #[cfg(target_os = "linux")]
            if self.shell == Shell::KernelPty {
                let pty = KernelPty::new();
                pty.resize(cols, rows, width, height);
                self.pty = Some(pty);
            }
            session.channel_success(channel)
        }
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.events.send(Event::Shell(self.id)).unwrap();
        match self.shell {
            Shell::DenyStart => session.channel_failure(channel),
            Shell::Flood | Shell::Duplex => {
                session.channel_success(channel)?;
                let close_after_output = self.shell == Shell::Flood;
                let (_, write) = self.channel.take().unwrap().split();
                let events = self.events.clone();
                let id = self.id;
                tokio::spawn(async move {
                    let _ = events.send(Event::OutputStarted(id));
                    let data = (0..OUTPUT_SIZE)
                        .map(|index| index as u8)
                        .collect::<Vec<_>>();
                    if write.data_bytes(data).await.is_ok() {
                        let _ = events.send(Event::OutputFinished(id));
                        if close_after_output {
                            let _ = write.exit_status(0).await;
                            let _ = write.close().await;
                        }
                    }
                });
                Ok(())
            }
            #[cfg(target_os = "linux")]
            Shell::KernelPty => session.channel_success(channel),
            _ => {
                session.data(channel, b"ready".as_slice())?;
                session.channel_success(channel)
            }
        }
    }

    async fn window_change_request(
        &mut self,
        _: ChannelId,
        cols: u32,
        rows: u32,
        width: u32,
        height: u32,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.events
            .send(Event::Resize(self.id, cols, rows, width, height))
            .unwrap();
        #[cfg(target_os = "linux")]
        if let Some(pty) = &self.pty {
            pty.resize(cols, rows, width, height);
        }
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        #[cfg(target_os = "linux")]
        if let Some(pty) = &self.pty {
            assert_eq!(data, b"stty size\n");
            return session.data(channel, pty.stty_size());
        }
        if self.sftp_channel == Some(channel)
            || self
                .channel
                .as_ref()
                .is_some_and(|shell| shell.id() != channel)
        {
            return Ok(());
        }
        if self.shell == Shell::Duplex {
            assert!(data.iter().all(|byte| *byte == b'x'));
            self.input_bytes += data.len();
            if self.input_bytes == OUTPUT_SIZE {
                self.events.send(Event::InputFinished(self.id)).unwrap();
            }
            return Ok(());
        }
        if data == b"eof" {
            session.eof(channel)?;
            session.exit_status_request(channel, 23)
        } else if data == b"exit-status" {
            session.exit_status_request(channel, 23)?;
            session.data(channel, b"finished".as_slice())
        } else if data == b"close" {
            session.close(channel)
        } else {
            session.data(channel, data.to_vec())?;
            session.extended_data(channel, 1, b"!".as_slice())
        }
    }
}

struct Server {
    endpoint: Endpoint,
    fingerprint: String,
    events: UnboundedReceiver<Event>,
    task: JoinHandle<()>,
    open_gate: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start(shell: Shell, user_key: Option<PublicKey>) -> Self {
        Self::start_with_subsystem(shell, user_key, None).await
    }

    async fn start_with_subsystem(
        shell: Shell,
        user_key: Option<PublicKey>,
        sftp_server: Option<std::path::PathBuf>,
    ) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = Endpoint {
            host: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            username: "test".into(),
        };
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        let config = Arc::new(server::Config {
            keys: vec![key],
            window_size: 128 * 1024,
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let (sender, events) = mpsc::unbounded_channel();
        let (open_gate, gate) = tokio::sync::oneshot::channel();
        let mut gate = Some(gate);
        let task = tokio::spawn(async move {
            for id in 0..=usize::MAX {
                let (stream, _) = listener.accept().await.unwrap();
                let config = config.clone();
                let handler = Handler {
                    id,
                    events: sender.clone(),
                    shell,
                    user_key: user_key.clone(),
                    channel: None,
                    sftp_server: sftp_server.clone(),
                    sftp_channel: None,
                    monitor_channel: None,
                    open_gate: gate.take(),
                    input_bytes: 0,
                    #[cfg(target_os = "linux")]
                    pty: None,
                };
                tokio::spawn(async move {
                    if let Ok(running) = server::run_stream(config, stream, handler).await {
                        let _ = running.await;
                    }
                });
            }
        });
        Self {
            endpoint,
            fingerprint,
            events,
            task,
            open_gate: Some(open_gate),
        }
    }

    async fn connect(&self, auth: Auth, trust: HostTrust) -> Result<Session, Error> {
        within(open(self.endpoint.clone(), auth, SIZE, trust)).await
    }

    async fn known(&self) -> Session {
        self.connect(password(), HostTrust::Known(self.fingerprint.clone()))
            .await
            .unwrap()
    }

    async fn event(&mut self, event: Event) {
        assert_eq!(within(self.events.recv()).await, Some(event));
    }

    async fn initialized(&mut self, id: usize) {
        self.event(Event::Auth(id)).await;
        self.event(Event::Pty(id, "xterm-256color".into(), 84, 26, 0, 0))
            .await;
        self.event(Event::Shell(id)).await;
    }
}

async fn within<F: Future>(future: F) -> F::Output {
    timeout(Duration::from_secs(10), future)
        .await
        .expect("loopback operation timed out")
}

fn password() -> Auth {
    Auth::Password(PASSWORD.into())
}

#[tokio::test]
#[ignore = "controlled SFTP timing; requires an OpenSSH sftp-server executable"]
async fn sftp_transfer_baseline() {
    use std::time::Instant;

    const LARGE: usize = 8 * 1024 * 1024 + 111;
    const SMALL: usize = 4096;
    const COUNT: usize = 24;
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    assert!(executable.is_absolute() && executable.is_file());
    let server = Server::start_with_subsystem(Shell::Echo, None, Some(executable)).await;
    let trust = HostTrust::Known(server.fingerprint.clone());
    let source = within(sftp::open(
        server.endpoint.clone(),
        password(),
        trust.clone(),
    ))
    .await
    .unwrap();
    let target = within(sftp::open(server.endpoint.clone(), password(), trust))
        .await
        .unwrap();
    let data: Vec<u8> = (0..LARGE)
        .map(|i| (i ^ (i >> 8) ^ (i >> 16)) as u8)
        .collect();
    let src = tempfile::tempdir().unwrap();
    let original = src.path().join("source.bin");
    std::fs::write(&original, &data).unwrap();

    for rep in 1..=5 {
        for (scenario, bytes, count) in [
            ("large-upload", LARGE, 1),
            ("small-upload", SMALL, COUNT),
            ("same-server", LARGE, 1),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().to_str().unwrap();
            let start = Instant::now();
            let mut transfer = Duration::ZERO;
            let mut listing = Duration::ZERO;
            for entry in 0..count {
                let name = format!("file-{entry}");
                let begin = Instant::now();
                if scenario == "same-server" {
                    let file = source.open_file(original.to_str().unwrap()).await.unwrap();
                    let result = target
                        .upload_chunks(
                            path,
                            &name,
                            ".temp.part",
                            file.size,
                            std::future::pending(),
                            |offset| source.read_chunk(&file, offset),
                            |_| Ok(()),
                            false,
                            std::future::ready(Ok(())),
                        )
                        .await;
                    source.close_file(file).await.unwrap();
                    assert!(result.unwrap());
                } else {
                    assert!(
                        target
                            .upload(
                                path,
                                &name,
                                ".temp.part",
                                &data[..bytes],
                                bytes as u64,
                                std::future::pending(),
                                |_| Ok(())
                            )
                            .await
                            .unwrap()
                    );
                }
                transfer += begin.elapsed();
                let begin = Instant::now();
                let snapshot = target.list(path).await.unwrap();
                listing += begin.elapsed();
                assert!(!snapshot.truncated);
                assert!(snapshot.entries.iter().any(|entry| entry.name == name));
            }
            println!(
                "SFTP_BENCH {scenario} {rep} total_us={} transfer_us={} listing_us={}",
                start.elapsed().as_micros(),
                transfer.as_micros(),
                listing.as_micros()
            );
            for entry in 0..count {
                assert_eq!(
                    std::fs::read(dir.path().join(format!("file-{entry}"))).unwrap(),
                    &data[..bytes]
                );
            }
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), count);
        }
    }
}

#[tokio::test]
async fn sftp_checks_host_before_auth_and_reports_subsystem_refusal() {
    let mut server = Server::start(Shell::Echo, None).await;
    let result = within(sftp::open(
        server.endpoint.clone(),
        password(),
        HostTrust::Unknown,
    ))
    .await;
    assert!(
        matches!(result, Err(Error::UnknownHost { fingerprint }) if fingerprint == server.fingerprint)
    );
    server.event(Event::Disconnected(0)).await;
    let wrong = HostTrust::Known("wrong".into());
    assert!(matches!(
        within(sftp::open(server.endpoint.clone(), password(), wrong)).await,
        Err(Error::HostKeyChanged { .. })
    ));
    server.event(Event::Disconnected(1)).await;
    let known = HostTrust::Known(server.fingerprint.clone());
    assert!(matches!(
        within(sftp::open(server.endpoint.clone(), password(), known)).await,
        Err(Error::SftpRejected)
    ));
    server.event(Event::Auth(2)).await;
    server.event(Event::Sftp(2)).await;
    server.event(Event::Disconnected(2)).await;
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_checked_delete_rejects_links_and_changes() {
    use std::{fs, os::unix::fs::symlink};
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    assert!(executable.is_absolute() && executable.is_file());
    let temp = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(temp.path()).unwrap();
    let tree = root.join("tree");
    let outside = root.join("outside");
    fs::create_dir_all(tree.join("nested")).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("child"), "outside").unwrap();
    fs::write(tree.join("nested/child"), "inside").unwrap();
    symlink(&outside, tree.join("link")).unwrap();
    let mut server =
        Server::start_with_subsystem(Shell::Monitor(Probe::Overview), None, Some(executable)).await;
    let client = within(sftp::open(
        server.endpoint.clone(),
        password(),
        HostTrust::Known(server.fingerprint.clone()),
    ))
    .await
    .unwrap();
    server.event(Event::Auth(0)).await;
    server.event(Event::Sftp(0)).await;
    let root_path = root.to_str().unwrap();
    let tree_path = tree.to_str().unwrap();
    let alias = tree.join("link");
    let alias_path = alias.to_str().unwrap();
    let outside_path = outside.to_str().unwrap();
    let nested = tree.join("nested");
    let nested_path = nested.to_str().unwrap();
    let listing = within(client.list_delete_directory(tree_path))
        .await
        .unwrap();
    assert!(!listing.truncated);
    assert!(
        listing
            .entries
            .iter()
            .any(|entry| entry.name == "link" && entry.kind == sftp::EntryKind::Other)
    );
    assert!(
        within(client.delete_snapshot(tree_path, "link"))
            .await
            .is_err()
    );
    assert!(
        within(client.list_delete_directory(alias_path))
            .await
            .is_err()
    );
    let outside_snapshot = within(client.delete_snapshot(outside_path, "child"))
        .await
        .unwrap();
    let error = within(client.delete_checked(alias_path, "child", &outside_snapshot, || false))
        .await
        .unwrap_err();
    assert!(!error.outcome_unknown);
    assert_eq!(fs::read(outside.join("child")).unwrap(), b"outside");
    assert!(fs::symlink_metadata(&alias).unwrap().is_symlink());
    let original = within(client.delete_snapshot(nested_path, "child"))
        .await
        .unwrap();
    fs::write(nested.join("child"), "changed size").unwrap();
    let error = within(client.delete_checked(nested_path, "child", &original, || false))
        .await
        .unwrap_err();
    assert!(!error.outcome_unknown);
    assert_eq!(fs::read(nested.join("child")).unwrap(), b"changed size");
    let current = within(client.delete_snapshot(nested_path, "child"))
        .await
        .unwrap();
    let error = within(client.delete_checked(nested_path, "child", &current, || true))
        .await
        .unwrap_err();
    assert!(!error.outcome_unknown);
    assert!(nested.join("child").is_file());
    let folder = within(client.delete_snapshot(tree_path, "nested"))
        .await
        .unwrap();
    let error = within(client.delete_checked(tree_path, "nested", &folder, || false))
        .await
        .unwrap_err();
    assert!(!error.outcome_unknown);
    assert!(nested.join("child").is_file());
    within(client.delete_checked(nested_path, "child", &current, || false))
        .await
        .unwrap();
    within(client.delete_checked(tree_path, "nested", &folder, || false))
        .await
        .unwrap();
    assert!(!nested.exists());
    assert!(
        within(client.delete_snapshot(root_path, "."))
            .await
            .is_err()
    );
    assert!(tree.is_dir());
}

#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_drains_pending_writes_after_cancel() {
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    let server = Server::start_with_subsystem(Shell::Echo, None, Some(executable)).await;
    let client = within(sftp::open(
        server.endpoint.clone(),
        password(),
        HostTrust::Known(server.fingerprint.clone()),
    ))
    .await
    .unwrap();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().to_str().unwrap();
    let cancel = tokio::sync::Notify::new();
    let mut reads = 0;
    let after_abort = within(client.upload_chunks(
        path,
        "output.bin",
        ".pipeline.part",
        None,
        cancel.notified(),
        |_| {
            reads += 1;
            let notify = (reads == 3).then_some(&cancel);
            async move {
                if let Some(cancel) = notify {
                    cancel.notify_one();
                }
                Ok(Some(vec![123; 32 * 1024]))
            }
        },
        |_| {
            assert!(!folder.path().join("output.bin").exists());
            Ok(())
        },
        false,
        std::future::ready(Ok(())),
    ))
    .await;
    assert!(!after_abort.unwrap());
    assert_eq!(reads, 4);
    assert!(within(client.list(path)).await.unwrap().entries.is_empty());
}

#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_waits_for_acknowledgements_while_the_source_stalls() {
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    let server = Server::start_with_subsystem(Shell::Echo, None, Some(executable)).await;
    let client = within(sftp::open(
        server.endpoint.clone(),
        password(),
        HostTrust::Known(server.fingerprint.clone()),
    ))
    .await
    .unwrap();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().to_str().unwrap();
    let written = tokio::sync::Notify::new();
    let result = within(client.upload_chunks(
        path,
        "output.bin",
        ".source-error.part",
        None,
        std::future::pending(),
        |offset| {
            let written = &written;
            async move {
                if offset == 0 {
                    return Ok(Some(vec![42; 32 * 1024]));
                }
                written.notified().await;
                Err("上游已中断".into())
            }
        },
        |_| {
            written.notify_one();
            Ok(())
        },
        false,
        std::future::ready(Ok(())),
    ))
    .await;
    let error = result.unwrap_err();
    assert_eq!(error.message, "上游已中断");
    assert!(error.cleaned_before_publish);
    assert!(within(client.list(path)).await.unwrap().entries.is_empty());

    let target = folder.path().join("changed.bin");
    std::fs::write(&target, b"old").unwrap();
    let replacement = within(client.upload_chunks(
        path,
        "changed.bin",
        ".changed.part",
        Some(1),
        std::future::pending(),
        |offset| std::future::ready(Ok((offset == 0).then(|| vec![42]))),
        |_| Ok(()),
        true,
        async {
            std::fs::rename(&target, folder.path().join("original.bin")).unwrap();
            std::fs::create_dir(&target).unwrap();
            Ok(())
        },
    ))
    .await;
    assert!(!replacement.unwrap_err().cleaned_before_publish);
    assert!(!folder.path().join(".changed.part").exists());
    assert!(target.is_dir());
    assert_eq!(
        std::fs::read(folder.path().join("original.bin")).unwrap(),
        b"old"
    );

    for publish in [false, true] {
        let staging = folder.path().join(".missing.part");
        let result = within(client.upload_chunks(
            path,
            "output.bin",
            ".missing.part",
            Some(1),
            std::future::pending(),
            |offset| std::future::ready(Ok((offset == 0).then(|| vec![42]))),
            |_| {
                std::fs::remove_file(&staging).unwrap();
                if publish {
                    Ok(())
                } else {
                    Err("源端断开".into())
                }
            },
            false,
            std::future::ready(Ok(())),
        ))
        .await;
        assert!(!result.unwrap_err().cleaned_before_publish);
        assert!(!folder.path().join("output.bin").exists());
        assert!(!staging.exists());
    }
}

#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_manages_files_while_terminal_and_monitor_are_independent() {
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    assert!(executable.is_absolute() && executable.is_file());
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("测试.bin");
    let expected: Vec<u8> = (0..(128 * 1024 + 3)).map(|i| i as u8).collect();
    std::fs::write(&file, &expected).unwrap();
    std::fs::create_dir(folder.path().join("child")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&file, folder.path().join("link")).unwrap();

    let mut server =
        Server::start_with_subsystem(Shell::Monitor(Probe::Overview), None, Some(executable)).await;
    let mut terminal = server.known().await;
    server.initialized(0).await;
    output(&mut terminal, b"ready").await;
    let known = HostTrust::Known(server.fingerprint.clone());
    let client = within(sftp::open(
        server.endpoint.clone(),
        password(),
        known.clone(),
    ))
    .await
    .unwrap();
    server.event(Event::Auth(1)).await;
    server.event(Event::Sftp(1)).await;
    let directory = within(client.list(folder.path().to_str().unwrap()))
        .await
        .unwrap();
    assert!(!directory.truncated);
    assert_eq!(directory.entries[0].name, "child");
    assert!(
        directory
            .entries
            .iter()
            .any(|entry| entry.name == "测试.bin"
                && entry.kind == sftp::EntryKind::File
                && entry.modified.is_some())
    );
    #[cfg(unix)]
    assert!(
        within(client.open_file(folder.path().join("link").to_str().unwrap()))
            .await
            .is_err()
    );
    let remote = within(client.open_file(file.to_str().unwrap()))
        .await
        .unwrap();
    assert_eq!(remote.size, Some(expected.len() as u64));
    let monitor = terminal.monitor();
    let (bytes, overview) = tokio::join!(
        within(client.read_chunk(&remote, 0)),
        within(monitor.collect(Request::Overview, std::future::pending())),
    );
    let mut copied = bytes.unwrap().unwrap();
    assert!(matches!(overview.unwrap(), Response::Overview(_)));
    within(terminal.write(b"independent terminal"))
        .await
        .unwrap();
    output(&mut terminal, b"independent terminal!").await;
    within(terminal.close()).await;
    while let Some(bytes) = within(client.read_chunk(&remote, copied.len() as u64))
        .await
        .unwrap()
    {
        copied.extend(bytes);
    }
    within(client.close_file(remote)).await.unwrap();
    assert_eq!(copied, expected);

    let path = directory.path.as_str();
    within(client.create_directory(path, "新目录"))
        .await
        .unwrap();
    assert!(
        within(client.create_directory(path, "../bad"))
            .await
            .is_err()
    );
    assert!(
        within(client.rename(path, "新目录", "child"))
            .await
            .is_err()
    );
    within(client.rename(path, "新目录", "归档")).await.unwrap();
    assert!(folder.path().join("归档").is_dir());

    let mut progress = Vec::new();
    assert!(
        within(client.upload(
            path,
            "上传.bin",
            ".full.part",
            &expected[..],
            expected.len() as u64,
            std::future::pending(),
            |sent| {
                assert!(!folder.path().join("上传.bin").exists());
                progress.push(sent);
                Ok(())
            },
        ))
        .await
        .unwrap()
    );
    assert_eq!(progress.last(), Some(&(expected.len() as u64)));
    assert!(progress.len() > 1);
    assert!(progress.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(
        std::fs::read(folder.path().join("上传.bin")).unwrap(),
        expected
    );
    assert!(!folder.path().join(".full.part").exists());
    within(client.rename(path, "上传.bin", "完成.bin"))
        .await
        .unwrap();

    let protected = folder.path().join("测试.bin");
    assert!(
        within(client.upload(
            path,
            "测试.bin",
            ".conflict.part",
            &b"different"[..],
            9,
            std::future::pending(),
            |_| Ok(())
        ))
        .await
        .is_err()
    );
    assert_eq!(std::fs::read(&protected).unwrap(), expected);
    assert!(!folder.path().join(".conflict.part").exists());
    #[cfg(unix)]
    assert!(
        within(client.upload(
            path,
            "link",
            ".link.part",
            &b"different"[..],
            9,
            std::future::pending(),
            |_| Ok(())
        ))
        .await
        .is_err()
    );

    let race = folder.path().join("race");
    let mut created = false;
    assert!(
        within(client.upload(
            path,
            "race",
            ".race.part",
            &expected[..],
            expected.len() as u64,
            std::future::pending(),
            |_| {
                if !created {
                    std::fs::write(&race, b"keep").unwrap();
                    created = true;
                }
                Ok(())
            },
        ))
        .await
        .is_err()
    );
    assert_eq!(std::fs::read(race).unwrap(), b"keep");
    assert!(!folder.path().join(".race.part").exists());

    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    let mut cancel = Some(cancel);
    assert!(
        !within(client.upload(
            path,
            "cancelled",
            ".cancel.part",
            &expected[..],
            expected.len() as u64,
            async {
                cancelled.await.unwrap();
            },
            |_| {
                if let Some(cancel) = cancel.take() {
                    cancel.send(()).unwrap();
                }
                Ok(())
            },
        ))
        .await
        .unwrap()
    );
    assert!(!folder.path().join("cancelled").exists());
    assert!(!folder.path().join(".cancel.part").exists());
    assert!(
        within(client.upload(
            path,
            "empty",
            ".empty.part",
            &[][..],
            0,
            std::future::pending(),
            |_| Ok(())
        ))
        .await
        .unwrap()
    );
    assert_eq!(
        std::fs::metadata(folder.path().join("empty"))
            .unwrap()
            .len(),
        0
    );
    assert!(
        within(client.upload(
            path,
            "short",
            ".short.part",
            &b"x"[..],
            2,
            std::future::pending(),
            |_| Ok(())
        ))
        .await
        .is_err()
    );
    assert!(!folder.path().join("short").exists());
    assert!(!folder.path().join(".short.part").exists());

    assert!(client.can_replace());
    assert!(
        within(client.upload_replacing_checked(
            path,
            "完成.bin",
            ".confirm.part",
            &b"wrong"[..],
            5,
            std::future::pending(),
            |_| Ok(()),
            std::future::ready(Err("stale edit".into())),
        ))
        .await
        .is_err()
    );
    assert_eq!(
        std::fs::read(folder.path().join("完成.bin")).unwrap(),
        expected
    );
    assert!(!folder.path().join(".confirm.part").exists());
    assert!(
        within(client.upload_replacing_checked(
            path,
            "完成.bin",
            ".replace.part",
            &b"new"[..],
            3,
            std::future::pending(),
            |_| Ok(()),
            std::future::ready(Ok(())),
        ))
        .await
        .unwrap()
    );
    assert_eq!(
        std::fs::read(folder.path().join("完成.bin")).unwrap(),
        b"new"
    );
    assert!(!folder.path().join(".replace.part").exists());

    within(client.create_private_directory(path, ".staged"))
        .await
        .unwrap();
    within(client.rename(path, ".staged", "public"))
        .await
        .unwrap();
    std::fs::write(folder.path().join("public/child"), b"keep").unwrap();
    assert!(within(client.delete(path, "public")).await.is_err());
    within(client.delete(&format!("{path}/public"), "child"))
        .await
        .unwrap();
    within(client.delete(path, "public")).await.unwrap();
    assert!(!folder.path().join("public").exists());

    let remote_folder = tempfile::tempdir().unwrap();
    let mut second = Server::start_with_subsystem(
        Shell::Echo,
        None,
        Some(
            std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into()),
        ),
    )
    .await;
    let target = within(sftp::open(
        second.endpoint.clone(),
        password(),
        HostTrust::Known(second.fingerprint.clone()),
    ))
    .await
    .unwrap();
    second.event(Event::Auth(0)).await;
    second.event(Event::Sftp(0)).await;
    assert!(!client.same_server(&target));
    let original = within(client.open_file(file.to_str().unwrap()))
        .await
        .unwrap();
    assert!(
        within(target.upload_chunks(
            remote_folder.path().to_str().unwrap(),
            "copy.bin",
            ".copy.part",
            original.size,
            std::future::pending(),
            |offset| client.read_chunk(&original, offset),
            |_| Ok(()),
            false,
            std::future::ready(Ok(())),
        ))
        .await
        .unwrap()
    );
    within(client.close_file(original)).await.unwrap();
    assert_eq!(
        std::fs::read(remote_folder.path().join("copy.bin")).unwrap(),
        expected
    );

    let mut terminal = server.known().await;
    output(&mut terminal, b"ready").await;
    let opened = within(client.open_file(file.to_str().unwrap()))
        .await
        .unwrap();
    within(client.close_file(opened)).await.unwrap();
    drop(client);
    within(terminal.write(b"still connected")).await.unwrap();
    output(&mut terminal, b"still connected!").await;
    within(terminal.close()).await;
}

async fn next(session: &mut Session) -> SessionEvent {
    within(session.next()).await.unwrap()
}

async fn output(session: &mut Session, expected: &[u8]) {
    let mut bytes = Vec::new();
    while bytes.len() < expected.len() {
        let SessionEvent::Output(chunk) = next(session).await else {
            panic!("unexpected end of output")
        };
        assert!(chunk.len() <= 32 * 1024);
        bytes.extend(chunk);
    }
    assert_eq!(bytes, expected);
}

#[tokio::test]
async fn jump_verifies_and_authenticates_target_and_releases_only_child() {
    use ConnectionStage::*;
    let mut target = Server::start(Shell::Echo, None).await;
    let mut gateway = Server::start(Shell::Jump(target.endpoint.port), None).await;
    let mut parent = gateway.known().await;
    gateway.initialized(0).await;
    output(&mut parent, b"ready").await;
    let options = openshell_ssh::SessionOptions {
        jump: Some(parent.jump_host().unwrap()),
        ..Default::default()
    };
    let mut endpoint = target.endpoint.clone();
    endpoint.host = "target.invalid".into();
    let trust = HostTrust::Known(target.fingerprint.clone());
    for (id, auth, policy, expected) in [
        (
            0,
            password(),
            HostTrust::Unknown,
            Error::UnknownHost {
                fingerprint: target.fingerprint.clone(),
            },
        ),
        (
            1,
            password(),
            HostTrust::Known(gateway.fingerprint.clone()),
            Error::HostKeyChanged {
                expected: gateway.fingerprint.clone(),
                actual: target.fingerprint.clone(),
            },
        ),
        (
            2,
            Auth::Password("wrong".into()),
            trust.clone(),
            Error::AuthenticationRejected,
        ),
    ] {
        let result = within(open_with_progress(
            endpoint.clone(),
            auth,
            SIZE,
            policy,
            options.clone(),
            |_| {},
        ))
        .await;
        assert_eq!(result.err(), Some(expected));
        gateway.event(Event::JumpOpening).await;
        gateway.event(Event::JumpClosed).await;
        if id == 2 {
            target.event(Event::Auth(id)).await;
        }
        target.event(Event::Disconnected(id)).await;
    }
    let mut stages = Vec::new();
    let mut child = within(open_with_progress(
        endpoint.clone(),
        password(),
        SIZE,
        trust.clone(),
        options.clone(),
        |stage| stages.push(stage),
    ))
    .await
    .unwrap();
    assert_eq!(
        stages,
        [
            OpenJumpChannel,
            Handshake,
            Authenticate,
            OpenChannel,
            RequestPty,
            StartShell
        ]
    );
    assert_eq!(child.fingerprint(), target.fingerprint);
    assert!(child.jump_host().is_some());
    gateway.event(Event::JumpOpening).await;
    target.initialized(3).await;
    output(&mut child, b"ready").await;
    child.write(b"child").await.unwrap();
    output(&mut child, b"child!").await;
    within(child.close()).await;
    gateway.event(Event::JumpClosed).await;
    target.event(Event::Disconnected(3)).await;
    parent.write(b"parent").await.unwrap();
    output(&mut parent, b"parent!").await;
    let mut child = within(open_with_progress(
        endpoint.clone(),
        password(),
        SIZE,
        trust.clone(),
        options.clone(),
        |_| {},
    ))
    .await
    .unwrap();
    output(&mut child, b"ready").await;
    within(parent.close()).await;
    assert_eq!(next(&mut child).await, SessionEvent::Closed(None));
    let stale = within(open_with_progress(
        endpoint,
        password(),
        SIZE,
        trust,
        options,
        |_| {},
    ))
    .await;
    assert_eq!(stale.err(), Some(Error::SessionClosed));
}

async fn through(parent: &Session, target: &mut Server) -> Session {
    let mut endpoint = target.endpoint.clone();
    endpoint.host = "target.invalid".into();
    let mut session = within(open_with_progress(
        endpoint,
        password(),
        SIZE,
        HostTrust::Known(target.fingerprint.clone()),
        openshell_ssh::SessionOptions {
            jump: Some(parent.jump_host().unwrap()),
            ..Default::default()
        },
        |_| {},
    ))
    .await
    .unwrap();
    target.initialized(0).await;
    assert_eq!(session.fingerprint(), target.fingerprint);
    output(&mut session, b"ready").await;
    session
}

#[tokio::test]
async fn sftp_jump_checks_target_key_and_cancels_only_child() {
    let mut target = Server::start(Shell::Echo, None).await;
    let mut gateway = Server::start(Shell::Jump(target.endpoint.port), None).await;
    let mut root = Server::start(Shell::Jump(gateway.endpoint.port), None).await;
    let mut direct = root.known().await;
    root.initialized(0).await;
    output(&mut direct, b"ready").await;
    let mut parent = through(&direct, &mut gateway).await;
    root.event(Event::JumpOpening).await;
    let jump = parent.jump_host().unwrap();
    let mut endpoint = target.endpoint.clone();
    endpoint.host = "target.invalid".into();
    let result = within(sftp::open_via(
        endpoint.clone(),
        password(),
        HostTrust::Known(gateway.fingerprint.clone()),
        Some(jump.clone()),
        None,
    ))
    .await;
    assert_eq!(
        result.err(),
        Some(Error::HostKeyChanged {
            expected: gateway.fingerprint.clone(),
            actual: target.fingerprint.clone(),
        })
    );
    target.event(Event::Disconnected(0)).await;
    gateway.event(Event::JumpOpening).await;
    gateway.event(Event::JumpClosed).await;

    let trust = HostTrust::Known(target.fingerprint.clone());
    let refused = within(sftp::open_via(
        target.endpoint.clone(),
        password(),
        trust.clone(),
        Some(jump.clone()),
        None,
    ))
    .await;
    assert_eq!(refused.err(), Some(Error::ChannelOpenFailed));
    gateway.event(Event::JumpOpening).await;
    endpoint.host = "delayed.invalid".into();
    let opening = tokio::spawn(sftp::open_via(
        endpoint,
        password(),
        trust,
        Some(jump),
        None,
    ));
    gateway.event(Event::JumpOpening).await;
    opening.abort();
    assert!(opening.await.err().unwrap().is_cancelled());
    gateway.open_gate.take().unwrap().send(()).unwrap();
    gateway.event(Event::JumpClosed).await;
    parent.write(b"alive").await.unwrap();
    output(&mut parent, b"alive!").await;
    within(parent.close()).await;
    root.event(Event::JumpClosed).await;
    within(direct.close()).await;
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_jump_round_trip_and_parent_disconnect() {
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    assert!(executable.is_absolute() && executable.is_file());
    let mut target = Server::start_with_subsystem(Shell::Echo, None, Some(executable)).await;
    let mut gateway = Server::start(Shell::Jump(target.endpoint.port), None).await;
    let mut root = Server::start(Shell::Jump(gateway.endpoint.port), None).await;
    let mut direct = root.known().await;
    root.initialized(0).await;
    output(&mut direct, b"ready").await;
    let mut parent = through(&direct, &mut gateway).await;
    root.event(Event::JumpOpening).await;
    let mut endpoint = target.endpoint.clone();
    endpoint.host = "target.invalid".into();
    let trust = HostTrust::Known(target.fingerprint.clone());
    let jump = parent.jump_host().unwrap();
    let open_files = || {
        sftp::open_via(
            endpoint.clone(),
            password(),
            trust.clone(),
            Some(jump.clone()),
            None,
        )
    };
    let client = within(open_files()).await.unwrap();
    gateway.event(Event::JumpOpening).await;
    target.event(Event::Auth(0)).await;
    target.event(Event::Sftp(0)).await;
    let local = within(sftp::open(
        target.endpoint.clone(),
        password(),
        trust.clone(),
    ))
    .await
    .unwrap();
    target.event(Event::Auth(1)).await;
    target.event(Event::Sftp(1)).await;
    assert!(client.same_server(&local) && local.same_server(&client));
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().to_str().unwrap();
    let bytes = b"jump upload\0download";
    assert!(
        within(client.upload(
            path,
            "file",
            ".part",
            &bytes[..],
            bytes.len() as u64,
            std::future::pending(),
            |_| Ok(())
        ))
        .await
        .unwrap()
    );
    let remote = within(client.open_file(folder.path().join("file").to_str().unwrap()))
        .await
        .unwrap();
    assert_eq!(
        within(client.read_chunk(&remote, 0))
            .await
            .unwrap()
            .unwrap(),
        bytes
    );
    within(client.close_file(remote)).await.unwrap();
    drop(client);
    gateway.event(Event::JumpClosed).await;
    target.event(Event::Disconnected(0)).await;
    parent.write(b"alive").await.unwrap();
    output(&mut parent, b"alive!").await;

    let client = within(open_files()).await.unwrap();
    gateway.event(Event::JumpOpening).await;
    target.event(Event::Auth(2)).await;
    target.event(Event::Sftp(2)).await;
    let written = tokio::sync::Notify::new();
    let disconnected = tokio::sync::Notify::new();
    let upload = client.upload_chunks(
        path,
        "interrupted",
        ".interrupted.part",
        None,
        disconnected.notified(),
        |offset| async move {
            if offset == 0 {
                return Ok(Some(vec![42; 32 * 1024]));
            }
            std::future::pending().await
        },
        |_| {
            written.notify_one();
            Ok(())
        },
        false,
        std::future::ready(Ok(())),
    );
    let interrupt = async {
        written.notified().await;
        parent.close().await;
        root.event(Event::JumpClosed).await;
        target.event(Event::Disconnected(2)).await;
        while !client.is_closed() {
            tokio::task::yield_now().await;
        }
        disconnected.notify_one();
    };
    let (result, ()) = within(async { tokio::join!(upload, interrupt) }).await;
    let error = result.unwrap_err();
    assert!(!error.cleaned_before_publish);
    assert!(error.message.contains(".interrupted.part"));
    assert!(!folder.path().join("interrupted").exists());
    assert!(
        within(local.list(path))
            .await
            .unwrap()
            .entries
            .iter()
            .any(|entry| entry.name == "file")
    );
    direct.write(b"root").await.unwrap();
    output(&mut direct, b"root!").await;
    within(direct.close()).await;
}

#[tokio::test]
async fn jump_four_hops_round_trip_and_disconnect_on_root_tcp_loss() {
    assert_eq!(openshell_ssh::MAX_JUMP_HOPS, 4);
    let mut servers = vec![Server::start(Shell::Echo, None).await];
    for _ in 0..openshell_ssh::MAX_JUMP_HOPS {
        let port = servers.last().unwrap().endpoint.port;
        servers.push(Server::start(Shell::Jump(port), None).await);
    }
    servers.reverse();
    let (mut root, relay) = connect_via_relay(&servers[0]).await;
    servers[0].initialized(0).await;
    output(&mut root, b"ready").await;
    let mut sessions = vec![root];
    for i in 1..servers.len() {
        let child = through(&sessions[i - 1], &mut servers[i]).await;
        servers[i - 1].event(Event::JumpOpening).await;
        sessions.push(child);
    }
    let target = sessions.last_mut().unwrap();
    assert!(target.jump_host().is_none());
    target.write(b"nested").await.unwrap();
    output(target, b"nested!").await;
    relay.abort();
    assert_eq!(
        within(sessions[0].next()).await,
        Err(Error::NetworkInterrupted)
    );
    for session in &mut sessions[1..] {
        assert_eq!(next(session).await, SessionEvent::Closed(None));
        assert!(session.jump_host().is_none());
    }
    for server in &mut servers {
        server.event(Event::Disconnected(0)).await;
    }
}

#[tokio::test]
async fn jump_closing_middle_releases_downstream_but_preserves_root() {
    let mut target = Server::start(Shell::Echo, None).await;
    let mut middle = Server::start(Shell::Jump(target.endpoint.port), None).await;
    let mut root = Server::start(Shell::Jump(middle.endpoint.port), None).await;
    let mut direct = root.known().await;
    root.initialized(0).await;
    output(&mut direct, b"ready").await;
    let parent = through(&direct, &mut middle).await;
    root.event(Event::JumpOpening).await;
    let mut child = through(&parent, &mut target).await;
    middle.event(Event::JumpOpening).await;
    within(parent.close()).await;
    assert_eq!(next(&mut child).await, SessionEvent::Closed(None));
    target.event(Event::Disconnected(0)).await;
    root.event(Event::JumpClosed).await;
    direct.write(b"root").await.unwrap();
    output(&mut direct, b"root!").await;
    within(direct.close()).await;
}

#[tokio::test]
async fn jump_refusal_never_dials_directly_and_cancel_closes_late_confirmation() {
    let target = Server::start(Shell::Echo, None).await;
    let mut gateway = Server::start(Shell::Jump(target.endpoint.port), None).await;
    let mut root = Server::start(Shell::Jump(gateway.endpoint.port), None).await;
    let mut direct = root.known().await;
    root.initialized(0).await;
    let mut parent = through(&direct, &mut gateway).await;
    root.event(Event::JumpOpening).await;
    let options = openshell_ssh::SessionOptions {
        jump: Some(parent.jump_host().unwrap()),
        ..Default::default()
    };
    let trust = HostTrust::Known(target.fingerprint.clone());
    let mut stages = Vec::new();
    let refused = within(open_with_progress(
        target.endpoint.clone(),
        password(),
        SIZE,
        trust.clone(),
        options.clone(),
        |stage| stages.push(stage),
    ))
    .await;
    assert_eq!(refused.err(), Some(Error::ChannelOpenFailed));
    assert_eq!(stages, [ConnectionStage::OpenJumpChannel]);
    gateway.event(Event::JumpOpening).await;
    let mut endpoint = target.endpoint.clone();
    endpoint.host = "delayed.invalid".into();
    let opening = tokio::spawn(open_with_progress(
        endpoint,
        password(),
        SIZE,
        trust,
        options,
        |_| {},
    ));
    gateway.event(Event::JumpOpening).await;
    opening.abort();
    assert!(opening.await.err().unwrap().is_cancelled());
    gateway.open_gate.take().unwrap().send(()).unwrap();
    gateway.event(Event::JumpClosed).await;
    parent.write(b"still alive").await.unwrap();
    output(&mut parent, b"still alive!").await;
    within(parent.close()).await;
    root.event(Event::JumpClosed).await;
    output(&mut direct, b"ready").await;
    direct.write(b"root").await.unwrap();
    output(&mut direct, b"root!").await;
    within(direct.close()).await;
}

#[tokio::test]
async fn reports_real_connection_stages_and_stops_at_the_failed_operation() {
    use ConnectionStage::*;

    for (shell, auth, last_stage) in [
        (Shell::Echo, password(), StartShell),
        (Shell::Echo, password(), Handshake),
        (
            Shell::Echo,
            Auth::Password("rejected fixture password".into()),
            Authenticate,
        ),
        (Shell::RejectPty, password(), RequestPty),
        (Shell::DenyStart, password(), StartShell),
    ] {
        let server = Server::start(shell, None).await;
        let mut endpoint = server.endpoint.clone();
        endpoint.host = "localhost".into();
        let trust = if last_stage == Handshake {
            HostTrust::Unknown
        } else {
            HostTrust::Known(server.fingerprint.clone())
        };
        let mut stages = Vec::new();
        let result = within(open_with_progress(
            endpoint,
            auth,
            SIZE,
            trust,
            openshell_ssh::SessionOptions {
                keepalive: openshell_ssh::Keepalive::Short,
                ..Default::default()
            },
            |stage| {
                stages.push(stage);
            },
        ))
        .await;
        let ordered = [
            ResolveAddress,
            ConnectTcp,
            Handshake,
            Authenticate,
            OpenChannel,
            RequestPty,
            StartShell,
        ];
        let last = ordered
            .iter()
            .position(|stage| *stage == last_stage)
            .unwrap();
        assert_eq!(stages, ordered[..=last]);
        match (shell, last_stage) {
            (_, Handshake) => assert_eq!(
                result.err(),
                Some(Error::UnknownHost {
                    fingerprint: server.fingerprint.clone()
                })
            ),
            (_, Authenticate) => assert_eq!(result.err(), Some(Error::AuthenticationRejected)),
            (Shell::RejectPty, _) => assert_eq!(result.err(), Some(Error::PtyRejected)),
            (Shell::DenyStart, _) => assert_eq!(result.err(), Some(Error::ShellRejected)),
            _ => within(result.unwrap().close()).await,
        }
    }

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let endpoint = Endpoint {
        host: address.ip().to_string(),
        port: address.port(),
        username: "test".into(),
    };
    let mut stages = Vec::new();
    let result = within(open_with_progress(
        endpoint,
        password(),
        SIZE,
        HostTrust::Unknown,
        openshell_ssh::SessionOptions {
            keepalive: openshell_ssh::Keepalive::Off,
            ..Default::default()
        },
        |stage| stages.push(stage),
    ))
    .await;
    assert!(matches!(result, Err(Error::Connect(_))));
    assert_eq!(stages, [ConnectTcp]);
}

#[tokio::test]
async fn setup_deadline_closes_a_stalled_handshake() {
    use openshell_ssh::{SessionOptions, SetupTimeout};
    use tokio::io::AsyncReadExt;
    assert_eq!(SetupTimeout::default().duration(), Duration::from_secs(30));
    assert_eq!(SetupTimeout::Long.duration(), Duration::from_secs(60));
    assert_eq!(SetupTimeout::Extended.duration(), Duration::from_secs(120));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let endpoint = Endpoint {
        host: "127.0.0.1".into(),
        port: listener.local_addr().unwrap().port(),
        username: "test".into(),
    };
    let mut stages = Vec::new();
    let started = tokio::time::Instant::now();
    let result = timeout(
        Duration::from_secs(15),
        open_with_progress(
            endpoint,
            password(),
            SIZE,
            HostTrust::Unknown,
            SessionOptions {
                setup_timeout: SetupTimeout::Short,
                ..Default::default()
            },
            |stage| stages.push(stage),
        ),
    )
    .await
    .unwrap();
    assert_eq!(result.err(), Some(Error::SetupTimeout));
    assert!(started.elapsed() >= Duration::from_secs(10));
    assert_eq!(stages.last(), Some(&ConnectionStage::Handshake));
    let (mut peer, _) = within(listener.accept()).await.unwrap();
    let mut bytes = Vec::new();
    within(peer.read_to_end(&mut bytes)).await.unwrap();
    assert!(bytes.starts_with(b"SSH-"));
}

#[tokio::test]
async fn host_key_is_checked_before_authentication() {
    let mut server = Server::start(Shell::Echo, None).await;
    let fingerprint = server.fingerprint.clone();

    let err = server.connect(password(), HostTrust::Unknown).await.err();
    assert_eq!(
        err,
        Some(Error::UnknownHost {
            fingerprint: fingerprint.clone()
        })
    );
    server.event(Event::Disconnected(0)).await;

    let err = server
        .connect(password(), HostTrust::Known("old fingerprint".into()))
        .await
        .err();
    assert_eq!(
        err,
        Some(Error::HostKeyChanged {
            expected: "old fingerprint".into(),
            actual: fingerprint.clone()
        })
    );
    server.event(Event::Disconnected(1)).await;

    let err = server
        .connect(
            Auth::PrivateKey {
                key: "not a private key".into(),
                passphrase: None,
            },
            HostTrust::Confirmed("different fingerprint".into()),
        )
        .await
        .err();
    assert_eq!(
        err,
        Some(Error::HostKeyChanged {
            expected: "different fingerprint".into(),
            actual: fingerprint.clone()
        })
    );
    server.event(Event::Disconnected(2)).await;

    let session = server
        .connect(password(), HostTrust::Confirmed(fingerprint.clone()))
        .await
        .unwrap();
    assert_eq!(session.fingerprint(), fingerprint);
    server.initialized(3).await;
    within(session.close()).await;
    server.event(Event::Disconnected(3)).await;
}

#[tokio::test]
async fn opens_encrypted_private_key_only_after_validating_host() {
    let user_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let mut server = Server::start(Shell::Echo, Some(user_key.public_key().clone())).await;
    let encoded = user_key
        .encrypt(&mut rand::rng(), PASSPHRASE)
        .unwrap()
        .to_openssh(Default::default())
        .unwrap();
    let trust = HostTrust::Known(server.fingerprint.clone());
    let err = server
        .connect(
            Auth::PrivateKey {
                key: encoded.to_string(),
                passphrase: Some("wrong passphrase".into()),
            },
            trust.clone(),
        )
        .await
        .err();
    assert_eq!(err, Some(Error::InvalidPrivateKey));
    server.event(Event::Disconnected(0)).await;

    let mut session = server
        .connect(
            Auth::PrivateKey {
                key: encoded.to_string(),
                passphrase: Some(PASSPHRASE.into()),
            },
            trust,
        )
        .await
        .unwrap();
    server.initialized(1).await;
    output(&mut session, b"ready").await;
    within(session.close()).await;
}

#[tokio::test]
async fn generated_ecdsa_and_rsa_keys_authenticate_with_their_public_keys() {
    for algorithm in [KeyAlgorithm::EcdsaP256, KeyAlgorithm::Rsa2048] {
        let key = generate_key(algorithm, Some(PASSPHRASE)).unwrap();
        let public_key = PublicKey::from_openssh(&key.public_key).unwrap();
        let mut server = Server::start(Shell::Echo, Some(public_key)).await;
        let trust = HostTrust::Known(server.fingerprint.clone());
        let mut session = server
            .connect(
                Auth::PrivateKey {
                    key: key.private_key.to_string(),
                    passphrase: Some(PASSPHRASE.into()),
                },
                trust,
            )
            .await
            .unwrap();
        server.initialized(0).await;
        output(&mut session, b"ready").await;
        within(session.close()).await;
    }
}

#[tokio::test]
async fn server_must_confirm_both_requests() {
    for (shell, error) in [
        (Shell::RejectPty, Error::PtyRejected),
        (Shell::DenyStart, Error::ShellRejected),
    ] {
        let mut server = Server::start(shell, None).await;
        let err = server
            .connect(password(), HostTrust::Known(server.fingerprint.clone()))
            .await
            .err();
        assert_eq!(err, Some(error));
        server.event(Event::Auth(0)).await;
        server
            .event(Event::Pty(0, "xterm-256color".into(), 84, 26, 0, 0))
            .await;
        if shell == Shell::DenyStart {
            server.event(Event::Shell(0)).await;
        }
        server.event(Event::Disconnected(0)).await;
    }
}

async fn connect_via_relay(server: &Server) -> (Session, JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let mut endpoint = server.endpoint.clone();
    endpoint.port = listener.local_addr().unwrap().port();
    let port = server.endpoint.port;
    let relay = tokio::spawn(async move {
        let (mut client, _) = listener.accept().await.unwrap();
        let mut target = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let _ = tokio::io::copy_bidirectional(&mut client, &mut target).await;
    });
    let trust = HostTrust::Known(server.fingerprint.clone());
    let session = within(open(endpoint, password(), SIZE, trust))
        .await
        .unwrap();
    (session, relay)
}

#[tokio::test]
async fn retryable_only_when_tcp_breaks_without_a_remote_exit() {
    for remote_exit in [false, true] {
        let server = Server::start(Shell::Echo, None).await;
        let (mut session, relay) = connect_via_relay(&server).await;
        output(&mut session, b"ready").await;
        if remote_exit {
            session.write(b"exit-status").await.unwrap();
            output(&mut session, b"finished").await;
        }
        relay.abort();
        let result = within(session.next()).await;
        if remote_exit {
            assert_eq!(result, Ok(SessionEvent::Closed(Some(23))));
        } else {
            assert_eq!(result, Err(Error::NetworkInterrupted));
        }
        within(session.close()).await;
    }
}

#[tokio::test]
async fn pty_resize_and_raw_bytes_round_trip_without_mixing_sessions() {
    let mut server = Server::start(Shell::Echo, None).await;
    let mut first = server.known().await;
    server.initialized(0).await;
    let mut other = server.known().await;
    server.initialized(1).await;
    output(&mut first, b"ready").await;
    output(&mut other, b"ready").await;

    within(first.resize(SIZE)).await.unwrap();
    let writer = first.writer();
    let resized = TerminalSize {
        cols: 109,
        rows: 45,
    };
    within(writer.resize(resized)).await.unwrap();
    server.event(Event::Resize(0, 109, 45, 0, 0)).await;
    let write = writer.write(b"\x1b[31m\xe4\xb8\xad\x00\xff");
    within(async { tokio::join!(write, output(&mut first, b"\x1b[31m\xe4\xb8\xad\x00\xff!")) })
        .await
        .0
        .unwrap();
    assert!(
        timeout(Duration::from_millis(30), other.next())
            .await
            .is_err()
    );

    within(first.write(b"eof")).await.unwrap();
    assert!(
        timeout(Duration::from_millis(50), first.next())
            .await
            .is_err()
    );
    within(writer.write(b"close")).await.unwrap();
    assert_eq!(next(&mut first).await, SessionEvent::Closed(Some(23)));
    assert_eq!(
        within(writer.write(b"late")).await,
        Err(Error::SessionClosed)
    );
    within(first.close()).await;
    server.event(Event::Disconnected(0)).await;

    within(other.write(b"other")).await.unwrap();
    output(&mut other, b"other!").await;
    within(other.close()).await;
    server.event(Event::Disconnected(1)).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn stty_reports_initial_and_resized_kernel_pty_dimensions() {
    let mut server = Server::start(Shell::KernelPty, None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    within(session.write(b"stty size\n")).await.unwrap();
    output(&mut session, b"26 84\n").await;

    within(session.resize(TerminalSize {
        cols: 111,
        rows: 37,
    }))
    .await
    .unwrap();
    server.event(Event::Resize(0, 111, 37, 0, 0)).await;
    within(session.write(b"stty size\n")).await.unwrap();
    output(&mut session, b"37 111\n").await;
    within(session.close()).await;
}

#[tokio::test]
async fn paused_reader_backpressures_server_and_all_bytes_arrive_in_order() {
    let mut server = Server::start(Shell::Flood, None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    server.event(Event::OutputStarted(0)).await;
    assert!(
        timeout(Duration::from_millis(50), server.events.recv())
            .await
            .is_err()
    );

    let expected = (0..OUTPUT_SIZE)
        .map(|index| index as u8)
        .collect::<Vec<_>>();
    output(&mut session, &expected).await;
    assert_eq!(next(&mut session).await, SessionEvent::Closed(Some(0)));
    server.event(Event::OutputFinished(0)).await;
    within(session.close()).await;
}

#[tokio::test]
async fn independent_writer_and_reader_make_progress_with_full_windows() {
    let mut server = Server::start(Shell::Duplex, None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    server.event(Event::OutputStarted(0)).await;

    let writer = session.writer();
    let input = vec![b'x'; OUTPUT_SIZE];
    let expected = (0..OUTPUT_SIZE)
        .map(|index| index as u8)
        .collect::<Vec<_>>();
    let mut write = std::pin::pin!(writer.write(&input));
    assert!(
        timeout(Duration::from_millis(50), &mut write)
            .await
            .is_err()
    );
    let (written, ()) =
        within(async { tokio::join!(write, output(&mut session, &expected)) }).await;
    written.unwrap();

    let first = within(server.events.recv()).await.unwrap();
    let second = within(server.events.recv()).await.unwrap();
    assert!(matches!(
        (first, second),
        (Event::InputFinished(0), Event::OutputFinished(0))
            | (Event::OutputFinished(0), Event::InputFinished(0))
    ));
    within(session.close()).await;
}

#[tokio::test]
async fn local_forward_is_scoped_to_the_session_and_releases_ports() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    let mut server = Server::start(Shell::Monitor(Probe::Overview), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let rules = session.forwards();
    let reserved = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = reserved.local_addr().unwrap();
    let port = addr.port();
    assert!(rules.start(port, 8080).await.is_err());
    assert!(rules.start(0, 8080).await.is_err());
    assert!(rules.start(port, 0).await.is_err());
    drop(reserved);
    rules.start(port, 8080).await.unwrap();
    let mut socket = TcpStream::connect(addr).await.unwrap();
    let data = b"\0forward\xff";
    socket.write_all(data).await.unwrap();
    let mut bytes = [0; 9];
    within(socket.read_exact(&mut bytes)).await.unwrap();
    assert_eq!(&bytes, data);
    assert_eq!(rules.list().await[0].failures, 0);
    within(
        session
            .monitor()
            .collect(Request::Overview, std::future::pending()),
    )
    .await
    .unwrap();
    within(rules.stop(port)).await;
    assert!(matches!(
        within(socket.read(&mut bytes)).await,
        Ok(0) | Err(_)
    ));
    assert!(rules.list().await.is_empty());
    assert!(TcpStream::connect(addr).await.is_err());
    within(session.write(b"interactive")).await.unwrap();
    output(&mut session, b"interactive!").await;
    rules.start(port, 8081).await.unwrap();
    let mut denied = TcpStream::connect(addr).await.unwrap();
    assert!(matches!(
        within(denied.read(&mut bytes)).await,
        Ok(0) | Err(_)
    ));
    assert_eq!(rules.list().await[0].failures, 1);
    within(session.close()).await;
    within(async {
        while !rules.list().await.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await;
    assert!(TcpStream::connect(addr).await.is_err());
    assert!(rules.start(port, 8080).await.is_err());
}

#[tokio::test]
async fn monitor_collects_typed_output_on_separate_channel() {
    let mut server = Server::start(Shell::Monitor(Probe::Overview), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let monitor = session.monitor();
    let response = within(monitor.collect(Request::Overview, std::future::pending()))
        .await
        .unwrap();
    assert!(matches!(response, Response::Overview(_)));
    server.event(Event::MonitorOpening).await;
    server.event(Event::MonitorRequested).await;
    within(session.write(b"interactive")).await.unwrap();
    output(&mut session, b"interactive!").await;
    within(session.close()).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn monitor_inventory_round_trips_linux_data_without_polluting_the_terminal() {
    let mut server = Server::start(Shell::Monitor(Probe::Inventory), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let monitor = session.monitor();
    let Response::Overview(sample) =
        within(monitor.collect(Request::Inventory, std::future::pending()))
            .await
            .unwrap()
    else {
        panic!("expected inventory overview");
    };
    server.event(Event::MonitorOpening).await;
    server.event(Event::MonitorRequested).await;
    let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap();
    assert_eq!(sample.kernel.as_deref(), Some(kernel.trim()));
    assert!(sample.memory.total_bytes > 0);
    if let (Some(root), Some(mounts)) = (sample.root_filesystem, sample.filesystems) {
        assert_eq!(mounts[0].mount, "/");
        assert_eq!(mounts[0].total_bytes, root.total_bytes);
        assert_eq!(mounts[0].available_bytes, root.available_bytes);
    }
    within(session.write(b"interactive")).await.unwrap();
    output(&mut session, b"interactive!").await;
    within(session.close()).await;
}

#[tokio::test]
async fn monitor_rejects_excess_output_and_server_refusal() {
    for (probe, kind) in [
        (Probe::OversizedStderr, MonitorErrorKind::OutputLimit),
        (Probe::Reject, MonitorErrorKind::RemoteRejected),
    ] {
        let mut server = Server::start(Shell::Monitor(probe), None).await;
        let mut session = server.known().await;
        server.initialized(0).await;
        output(&mut session, b"ready").await;
        let monitor = session.monitor();
        let error = within(monitor.collect(Request::Overview, std::future::pending()))
            .await
            .unwrap_err();
        assert_eq!(error.kind, kind);
        server.event(Event::MonitorOpening).await;
        server.event(Event::MonitorRequested).await;
        server.event(Event::MonitorClosed).await;
        within(session.write(b"healthy")).await.unwrap();
        output(&mut session, b"healthy!").await;
        within(session.close()).await;
    }
}

#[tokio::test]
async fn pre_cancelled_monitor_does_not_open_a_channel() {
    let mut server = Server::start(Shell::Monitor(Probe::Pending), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let error = within(
        session
            .monitor()
            .collect(Request::Overview, std::future::ready(())),
    )
    .await
    .unwrap_err();
    assert_eq!(error.kind, MonitorErrorKind::Cancelled);
    within(session.write(b"healthy")).await.unwrap();
    output(&mut session, b"healthy!").await;
    assert!(matches!(
        server.events.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    within(session.close()).await;
}

#[tokio::test]
async fn cancelling_unconfirmed_monitor_open_closes_it_without_running_command() {
    let mut server = Server::start(Shell::Monitor(Probe::DelayedOpen), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let monitor = session.monitor();
    let (cancel, token) = tokio::sync::oneshot::channel();
    let collect = tokio::spawn({
        let monitor = monitor.clone();
        async move {
            monitor
                .collect(Request::Overview, async {
                    let _ = token.await;
                })
                .await
        }
    });
    server.event(Event::MonitorOpening).await;
    cancel.send(()).unwrap();
    assert_eq!(
        within(collect).await.unwrap().unwrap_err().kind,
        MonitorErrorKind::Cancelled
    );
    let busy = within(monitor.collect(Request::Overview, std::future::pending()))
        .await
        .unwrap_err();
    assert_eq!(busy.kind, MonitorErrorKind::Busy);
    server.open_gate.take().unwrap().send(()).unwrap();
    server.event(Event::MonitorClosed).await;
    within(session.write(b"healthy")).await.unwrap();
    output(&mut session, b"healthy!").await;
    within(session.close()).await;
}

#[tokio::test]
async fn monitor_timeout_closes_only_the_exec_channel() {
    let mut server = Server::start(Shell::Monitor(Probe::Pending), None).await;
    let mut session = server.known().await;
    server.initialized(0).await;
    output(&mut session, b"ready").await;
    let monitor = session.monitor();
    let error = within(monitor.collect(Request::Overview, std::future::pending()))
        .await
        .unwrap_err();
    assert_eq!(error.kind, MonitorErrorKind::Timeout);
    server.event(Event::MonitorOpening).await;
    server.event(Event::MonitorRequested).await;
    server.event(Event::MonitorClosed).await;
    within(session.write(b"healthy")).await.unwrap();
    output(&mut session, b"healthy!").await;
    within(session.close()).await;
}

#[tokio::test]
async fn closing_terminal_disconnects_active_monitor() {
    let mut server = Server::start(Shell::Monitor(Probe::Pending), None).await;
    let session = server.known().await;
    server.initialized(0).await;
    let monitor = session.monitor();
    let collect = tokio::spawn({
        let monitor = monitor.clone();
        async move {
            monitor
                .collect(Request::Overview, std::future::pending())
                .await
        }
    });
    server.event(Event::MonitorOpening).await;
    server.event(Event::MonitorRequested).await;
    within(session.close()).await;
    assert_eq!(
        within(collect).await.unwrap().unwrap_err().kind,
        MonitorErrorKind::Disconnected
    );
    assert_eq!(
        within(monitor.collect(Request::Overview, std::future::pending()))
            .await
            .unwrap_err()
            .kind,
        MonitorErrorKind::Disconnected
    );
}

#[tokio::test]
async fn closes_while_reader_is_backpressured() {
    let mut server = Server::start(Shell::Flood, None).await;
    let session = server.known().await;
    server.initialized(0).await;
    server.event(Event::OutputStarted(0)).await;
    assert!(
        timeout(Duration::from_millis(50), server.events.recv())
            .await
            .is_err()
    );

    let writer = session.writer();
    within(session.close()).await;
    assert_eq!(
        within(writer.write(b"late")).await,
        Err(Error::SessionClosed)
    );
    while within(server.events.recv()).await != Some(Event::Disconnected(0)) {}
}
