use crate::{
    hosts::{AuthMethod, HostCredential, HostStore, JumpPath, JumpUse, ProxyProfile},
    operations::{ActiveSession, Operations},
    session_logs::{LogSummary, Recorder, SessionLogs},
    trust::{KnownHost, TrustStore},
};
use openshell_ssh::{self as ssh, Auth, Endpoint, SessionEvent, TerminalSize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tokio::{
    sync::{mpsc, watch, Semaphore},
    time::{self, Instant},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

const MAX_INPUT: usize = 16 * 1024;
const MAX_SESSIONS: usize = 16;
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const RENDER_TIMEOUT: Duration = Duration::from_secs(30);
const BATCH_WINDOW: Duration = Duration::from_millis(3);
const BATCH_TARGET: usize = 32 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConnectRequest {
    host: String,
    port: u16,
    username: String,
    auth: HostCredential,
    size: Size,
    confirmed_fingerprint: Option<String>,
    #[serde(default)]
    record_log: bool,
    #[serde(default)]
    keepalive: ssh::Keepalive,
    #[serde(default)]
    setup_timeout: ssh::SetupTimeout,
    jump_session_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedConnectRequest {
    #[serde(flatten)]
    host: SavedHostRequest,
    size: Size,
    confirmed_fingerprint: Option<String>,
    #[serde(default)]
    record_log: bool,
    #[serde(default)]
    keepalive: ssh::Keepalive,
    #[serde(default)]
    setup_timeout: ssh::SetupTimeout,
    jump_session_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedHostRequest {
    pub(crate) host_id: Uuid,
    host: String,
    port: u16,
    username: String,
    auth_method: AuthMethod,
    proxy: Option<ProxyProfile>,
    auth: Option<HostCredential>,
    #[serde(default, deserialize_with = "deserialize_passphrase")]
    passphrase: Option<Zeroizing<String>>,
}

impl SavedHostRequest {
    pub(crate) fn endpoint(&self) -> Result<Endpoint, String> {
        checked_endpoint(self.host.clone(), self.port, self.username.clone())
    }

    pub(crate) async fn resolve(
        self,
        hosts: HostStore,
        expected: Endpoint,
        parent: Option<JumpUse>,
    ) -> Result<(Endpoint, Auth, Option<ssh::Proxy>), String> {
        tauri::async_runtime::spawn_blocking(move || {
            hosts.resolve(
                self.host_id,
                &expected,
                self.auth_method,
                self.auth,
                self.passphrase,
                parent,
                self.proxy.as_ref(),
            )
        })
        .await
        .map_err(|_| "无法读取已保存的主机档案。".to_owned())?
    }
}

fn deserialize_passphrase<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<Zeroizing<String>>, D::Error> {
    Option::<String>::deserialize(input).map(|value| value.map(Zeroizing::new))
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) struct Size {
    cols: u16,
    rows: u16,
}

impl Size {
    fn checked(self) -> Result<Self, String> {
        if !(1..=1000).contains(&self.cols) || !(1..=1000).contains(&self.rows) {
            return Err("终端尺寸无效。".into());
        }
        Ok(self)
    }
}

impl From<Size> for TerminalSize {
    fn from(size: Size) -> Self {
        Self {
            cols: size.cols,
            rows: size.rows,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Event {
    Progress { stage: ssh::ConnectionStage },
    Ready,
    Output { sequence: u32, bytes: Vec<u8> },
    UnknownHost { fingerprint: String },
    HostKeyChanged { expected: String, actual: String },
    Closed { code: Option<u32> },
    Error { message: String, retryable: bool },
    LogWarning { message: String },
}

pub(crate) struct Sessions(Arc<Shared>);

struct Shared {
    entries: Mutex<HashMap<Uuid, Control>>,
    trust: Arc<Mutex<TrustStore>>,
    operations: Arc<Operations>,
    logs: SessionLogs,
}

struct Control {
    cancel: CancellationToken,
    active: Option<ActiveSession>,
    input: mpsc::Sender<Vec<u8>>,
    input_gate: Arc<Semaphore>,
    size: watch::Sender<Size>,
    ack: mpsc::Sender<u32>,
}

pub(crate) struct Route {
    pub(crate) path: JumpPath,
    pub(crate) host: ssh::JumpHost,
    pub(crate) stopped: CancellationToken,
}

pub(crate) fn connection_path(route: Option<&Route>, proxy: Option<&ssh::Proxy>) -> JumpPath {
    if let Some(route) = route {
        return route.path.clone();
    }
    let mut path = JumpPath::default();
    path.proxy = proxy.map(|proxy| ProxyProfile {
        kind: proxy.kind,
        host: proxy.host.clone(),
        port: proxy.port,
        username: proxy.username.clone(),
    });
    path
}

struct Launch {
    host_id: Option<Uuid>,
    record_log: bool,
    keepalive: ssh::Keepalive,
    setup_timeout: ssh::SetupTimeout,
    route: Option<Route>,
}

struct Receivers {
    input: mpsc::Receiver<Vec<u8>>,
    size: watch::Receiver<Size>,
    ack: mpsc::Receiver<u32>,
}

impl Sessions {
    pub(crate) fn new(trust_path: PathBuf, log_path: PathBuf) -> Self {
        Self(Arc::new(Shared {
            entries: Mutex::new(HashMap::new()),
            trust: Arc::new(Mutex::new(TrustStore::new(trust_path))),
            operations: Arc::new(Operations::default()),
            logs: SessionLogs::new(log_path),
        }))
    }

    pub(crate) fn active(&self, id: Uuid) -> Option<ActiveSession> {
        self.0.entries.lock().unwrap().get(&id)?.active.clone()
    }

    pub(crate) fn route(
        &self,
        jump_id: Option<Uuid>,
        target_id: Option<Uuid>,
        target: &Endpoint,
    ) -> Result<Option<Route>, String> {
        let Some(id) = jump_id else { return Ok(None) };
        let parent = self
            .active(id)
            .filter(|active| !active.stopped.is_cancelled())
            .ok_or("跳板会话不可用，请重新选择已就绪的会话。")?;
        let mut path = parent.path;
        path.push(parent.host_id, parent.endpoint)?;
        path.check_target(target_id, target)?;
        Ok(Some(Route {
            path,
            host: parent.jump_host.ok_or("此会话不能继续作为跳板。")?,
            stopped: parent.stopped,
        }))
    }

    pub(crate) fn operations(&self) -> &Arc<Operations> {
        &self.0.operations
    }

    pub(crate) fn trust(&self) -> Arc<Mutex<TrustStore>> {
        Arc::clone(&self.0.trust)
    }
}

#[tauri::command]
pub(crate) async fn known_hosts_list(state: State<'_, Sessions>) -> Result<Vec<KnownHost>, String> {
    let shared = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || shared.trust.lock().unwrap().list())
        .await
        .map_err(|_| "无法读取主机信任记录。".to_owned())?
}

#[tauri::command]
pub(crate) async fn session_logs_list(
    state: State<'_, Sessions>,
) -> Result<Vec<LogSummary>, String> {
    let logs = state.0.logs.clone();
    tauri::async_runtime::spawn_blocking(move || logs.list())
        .await
        .map_err(|_| "无法列出本地会话日志。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
pub(crate) async fn session_logs_read(
    state: State<'_, Sessions>,
    id: Uuid,
) -> Result<String, String> {
    let logs = state.0.logs.clone();
    tauri::async_runtime::spawn_blocking(move || logs.read(id))
        .await
        .map_err(|_| "无法读取本地会话日志。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
pub(crate) async fn session_logs_delete(
    state: State<'_, Sessions>,
    id: Uuid,
) -> Result<(), String> {
    let logs = state.0.logs.clone();
    tauri::async_runtime::spawn_blocking(move || logs.delete(id))
        .await
        .map_err(|_| "无法删除本地会话日志。".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
pub(crate) async fn ssh_connect(
    state: State<'_, Sessions>,
    id: Uuid,
    request: ConnectRequest,
    on_event: Channel<Event>,
) -> Result<(), String> {
    let size = request.size.checked()?;
    let endpoint = checked_endpoint(request.host, request.port, request.username)?;
    let route = state.route(request.jump_session_id, None, &endpoint)?;
    let auth = request.auth.into_auth()?;
    start_session(
        &state,
        id,
        size,
        request.confirmed_fingerprint,
        Launch {
            host_id: None,
            record_log: request.record_log,
            keepalive: request.keepalive,
            setup_timeout: request.setup_timeout,
            route,
        },
        on_event,
        async move { Ok((endpoint, auth, None)) },
    )
}

#[tauri::command]
pub(crate) async fn ssh_connect_saved(
    state: State<'_, Sessions>,
    hosts: State<'_, HostStore>,
    id: Uuid,
    request: SavedConnectRequest,
    on_event: Channel<Event>,
) -> Result<(), String> {
    let size = request.size.checked()?;
    let expected = request.host.endpoint()?;
    let route = state.route(
        request.jump_session_id,
        Some(request.host.host_id),
        &expected,
    )?;
    let parent = route
        .as_ref()
        .map(|route| JumpUse::Terminal(route.path.clone()));
    start_session(
        &state,
        id,
        size,
        request.confirmed_fingerprint,
        Launch {
            host_id: Some(request.host.host_id),
            record_log: request.record_log,
            keepalive: request.keepalive,
            setup_timeout: request.setup_timeout,
            route,
        },
        on_event,
        request
            .host
            .resolve(hosts.inner().clone(), expected, parent),
    )
}

fn start_session(
    state: &Sessions,
    id: Uuid,
    size: Size,
    confirmed_fingerprint: Option<String>,
    options: Launch,
    on_event: Channel<Event>,
    resolve: impl std::future::Future<Output = Result<(Endpoint, Auth, Option<ssh::Proxy>), String>>
        + Send
        + 'static,
) -> Result<(), String> {
    let shared = Arc::clone(&state.0);
    let cancel = CancellationToken::new();
    let (input_tx, input) = mpsc::channel(8);
    let (size_tx, size_rx) = watch::channel(size);
    let (ack_tx, ack) = mpsc::channel(1);
    {
        let mut entries = shared.entries.lock().unwrap();
        if entries.contains_key(&id) || entries.len() >= MAX_SESSIONS {
            return Err("会话已存在或打开的终端过多。".into());
        }
        entries.insert(
            id,
            Control {
                cancel: cancel.clone(),
                active: None,
                input: input_tx,
                input_gate: Arc::new(Semaphore::new(1)),
                size: size_tx,
                ack: ack_tx,
            },
        );
    }

    tauri::async_runtime::spawn(async move {
        let mut direct = false;
        let parent = options
            .route
            .as_ref()
            .map(|route| route.stopped.clone())
            .unwrap_or_default();
        let operation = async {
            let (endpoint, mut auth, proxy) = match resolve.await {
                Ok(connection) => connection,
                Err(message) => {
                    return Some(Event::Error {
                        message,
                        retryable: false,
                    });
                }
            };
            let path = connection_path(options.route.as_ref(), proxy.as_ref());
            direct = path.is_direct();
            let trust = match shared.trust.lock().unwrap().prepare_via(
                &endpoint,
                Some(&path),
                confirmed_fingerprint.as_deref(),
            ) {
                Ok(trust) => trust,
                Err(message) => {
                    match &mut auth {
                        Auth::Password(password) => password.zeroize(),
                        Auth::PrivateKey { key, passphrase } => {
                            key.zeroize();
                            passphrase.zeroize();
                        }
                    }
                    return Some(Event::Error {
                        message,
                        retryable: false,
                    });
                }
            };
            let receivers = Receivers {
                input,
                size: size_rx,
                ack,
            };
            run(
                &shared, id, endpoint, auth, trust, receivers, options, path, proxy, &on_event,
            )
            .await
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            _ = parent.cancelled() => Some(message("SSH 跳板会话已断开，请重新选择跳板。")),
            event = operation => event,
        };
        cancel.cancel();
        shared.entries.lock().unwrap().remove(&id);
        if let Some(mut event) = result {
            if let Event::Error { retryable, .. } = &mut event {
                *retryable &= direct;
            }
            let _ = on_event.send(event);
        }
    });
    Ok(())
}

#[tauri::command]
pub(crate) async fn forward_start(
    state: State<'_, Sessions>,
    id: Uuid,
    local_port: u16,
    remote_port: u16,
) -> Result<(), String> {
    let live = state.active(id).ok_or("SSH 会话已断开。")?;
    if live.stopped.is_cancelled() {
        return Err("SSH 会话正在关闭。".into());
    }
    live.forwards.start(local_port, remote_port).await
}

#[tauri::command]
pub(crate) async fn forward_stop(
    state: State<'_, Sessions>,
    id: Uuid,
    local_port: u16,
) -> Result<(), String> {
    if let Some(live) = state.active(id) {
        live.forwards.stop(local_port).await;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn forward_list(
    state: State<'_, Sessions>,
    id: Uuid,
) -> Result<Vec<ssh::ForwardInfo>, String> {
    let live = state.active(id).ok_or("SSH 会话已断开。")?;
    Ok(live.forwards.list().await)
}

#[tauri::command]
pub(crate) async fn ssh_input(
    state: State<'_, Sessions>,
    id: Uuid,
    bytes: Vec<u8>,
) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_INPUT {
        return Err("单批输入大小无效。".into());
    }
    let (_permit, input) = {
        let sessions = state.0.entries.lock().unwrap();
        let session = sessions.get(&id).ok_or("会话已结束。")?;
        let permit = Arc::clone(&session.input_gate)
            .try_acquire_owned()
            .map_err(|_| "另一批输入正在发送。")?;
        (permit, session.input.clone())
    };
    time::timeout(IO_TIMEOUT, input.send(bytes))
        .await
        .map_err(|_| "终端输入等待超时。")?
        .map_err(|_| "会话已结束。".into())
}

#[tauri::command]
pub(crate) fn ssh_resize(state: State<'_, Sessions>, id: Uuid, size: Size) -> Result<(), String> {
    let size = size.checked()?;
    if let Some(session) = state.0.entries.lock().unwrap().get(&id) {
        session.size.send_if_modified(|current| {
            if *current == size {
                return false;
            }
            *current = size;
            true
        });
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn ssh_ack(state: State<'_, Sessions>, id: Uuid, sequence: u32) {
    if let Some(session) = state.0.entries.lock().unwrap().get(&id) {
        let _ = session.ack.try_send(sequence);
    }
}

#[tauri::command]
pub(crate) fn ssh_close(state: State<'_, Sessions>, id: Uuid) {
    if let Some(session) = state.0.entries.lock().unwrap().get(&id) {
        session.cancel.cancel();
    }
}

pub(crate) fn checked_endpoint(
    host: String,
    port: u16,
    username: String,
) -> Result<Endpoint, String> {
    let host = host.trim();
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let host = if let Ok(ip) = bare.parse::<IpAddr>() {
        ip.to_string()
    } else {
        let labels = host.strip_suffix('.').unwrap_or(host);
        if labels.len() > 253
            || !labels.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
            })
        {
            return Err("请输入有效的主机名或 IP 地址。".into());
        }
        host.to_ascii_lowercase()
    };
    let username = username.trim();
    if port == 0
        || username.is_empty()
        || username.len() > 255
        || username.chars().any(char::is_control)
    {
        return Err("端口或用户名无效。".into());
    }
    Ok(Endpoint {
        host,
        port,
        username: username.into(),
    })
}

async fn run(
    shared: &Shared,
    id: Uuid,
    endpoint: Endpoint,
    auth: Auth,
    trust: ssh::HostTrust,
    mut rx: Receivers,
    launch: Launch,
    path: JumpPath,
    proxy: Option<ssh::Proxy>,
    events: &Channel<Event>,
) -> Option<Event> {
    let Launch {
        host_id,
        record_log,
        keepalive,
        setup_timeout,
        route,
    } = launch;
    let options = ssh::SessionOptions {
        keepalive,
        setup_timeout,
        jump: route.map(|route| route.host),
        proxy,
    };
    let size = (*rx.size.borrow_and_update()).into();
    let mut session =
        match ssh::open_with_progress(endpoint.clone(), auth, size, trust, options, |stage| {
            let _ = events.send(Event::Progress { stage });
        })
        .await
        {
            Ok(session) => session,
            Err(ssh::Error::UnknownHost { fingerprint }) => {
                shared.trust.lock().unwrap().challenge_via(
                    &endpoint,
                    Some(&path),
                    fingerprint.clone(),
                );
                return Some(Event::UnknownHost { fingerprint });
            }
            Err(ssh::Error::SetupTimeout) => {
                return Some(Event::Error {
                    retryable: false,
                    message: format!(
                        "SSH 连接超时（{} 秒）。请检查当前阶段，或在连接设置中延长时限。",
                        setup_timeout.duration().as_secs()
                    ),
                });
            }
            Err(error) => return Some(ssh_error(error)),
        };
    let live = {
        let mut entries = shared.entries.lock().unwrap();
        let entry = entries.get_mut(&id)?;
        let live = ActiveSession {
            host_id,
            endpoint,
            jump_host: session.jump_host(),
            path,
            monitor: session.monitor(),
            forwards: session.forwards(),
            stopped: entry.cancel.child_token(),
        };
        entry.active = Some(live.clone());
        live
    };
    events.send(Event::Ready).ok()?;
    let mut recorder = if record_log {
        let events = events.clone();
        shared.logs.record(&live.endpoint, move |message| {
            let _ = events.send(Event::LogWarning {
                message: message.into(),
            });
        })
    } else {
        None
    };

    let writer = session.writer();
    let mut input = rx.input;
    let mut size = rx.size;
    let result = tokio::select! {
        event = forward_output(&mut session, rx.ack, events, recorder.as_mut()) => event,
        event = async {
            while let Some(bytes) = input.recv().await {
                match time::timeout(IO_TIMEOUT, writer.write(&bytes)).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => return Some(ssh_error(error)),
                    Err(_) => return Some(message("远端未及时接收终端输入，会话已关闭。")),
                }
            }
            None
        } => event,
        event = async {
            while size.changed().await.is_ok() {
                let size = *size.borrow_and_update();
                match time::timeout(IO_TIMEOUT, writer.resize(size.into())).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => return Some(ssh_error(error)),
                    Err(_) => return Some(message("远端未及时接收终端尺寸，会话已关闭。")),
                }
            }
            None
        } => event,
    };
    drop(recorder);
    live.stopped.cancel();
    drop(live);
    drop(writer);
    session.close().await;
    result
}

async fn forward_output(
    session: &mut ssh::Session,
    mut ack: mpsc::Receiver<u32>,
    events: &Channel<Event>,
    mut recorder: Option<&mut Recorder>,
) -> Option<Event> {
    let mut sequence = 0u32;
    loop {
        let mut bytes = match session.next().await {
            Ok(SessionEvent::Output(bytes)) => bytes,
            Ok(SessionEvent::Closed(code)) => return Some(Event::Closed { code }),
            Err(error) => return Some(ssh_error(error)),
        };
        let mut pending = None;
        let until = Instant::now() + BATCH_WINDOW;
        while bytes.len() < BATCH_TARGET {
            match time::timeout_at(until, session.next()).await {
                Ok(Ok(SessionEvent::Output(chunk))) => bytes.extend(chunk),
                Ok(Ok(SessionEvent::Closed(code))) => {
                    pending = Some(Event::Closed { code });
                    break;
                }
                Ok(Err(error)) => {
                    pending = Some(ssh_error(error));
                    break;
                }
                Err(_) => break,
            }
        }
        if let Some(recorder) = recorder.as_deref_mut() {
            recorder.output(&bytes);
        }
        sequence = sequence.wrapping_add(1);
        events.send(Event::Output { sequence, bytes }).ok()?;
        // xterm acknowledges after parsing, so the WebView never accumulates unbounded writes.
        if time::timeout(RENDER_TIMEOUT, async {
            while let Some(received) = ack.recv().await {
                if received == sequence {
                    break;
                }
            }
        })
        .await
        .is_err()
        {
            return Some(message("终端长时间没有处理输出，会话已关闭。"));
        }
        if pending.is_some() {
            return pending;
        }
    }
}

fn ssh_error(error: ssh::Error) -> Event {
    match error {
        ssh::Error::HostKeyChanged { expected, actual } => {
            Event::HostKeyChanged { expected, actual }
        }
        other => Event::Error {
            retryable: other.retryable(),
            message: other.to_string(),
        },
    }
}

fn message(text: &str) -> Event {
    Event::Error {
        retryable: false,
        message: text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_progress_uses_the_frontend_event_shape() {
        assert_eq!(
            serde_json::to_value(Event::Progress {
                stage: ssh::ConnectionStage::RequestPty,
            })
            .unwrap(),
            serde_json::json!({ "type": "progress", "stage": "requestPty" })
        );
    }

    #[test]
    fn retryable_is_explicit_on_error_events() {
        for (event, expected) in [
            (ssh_error(ssh::Error::NetworkInterrupted), true),
            (ssh_error(ssh::Error::AuthenticationRejected), false),
            (message("SSH 网络连接中断。"), false),
        ] {
            let value = serde_json::to_value(event).unwrap();
            assert_eq!(value["type"], "error");
            assert_eq!(value["retryable"], expected);
        }
    }

    #[test]
    fn connect_requests_only_record_with_explicit_opt_in() {
        let base = serde_json::json!({
            "host": "example.test", "port": 22, "username": "demo",
            "size": { "cols": 80, "rows": 24 },
        });
        let mut manual = base.clone();
        manual["auth"] = serde_json::json!({ "type": "password", "password": "fake" });
        let mut saved = base;
        saved["hostId"] = serde_json::json!(Uuid::new_v4());
        saved["authMethod"] = serde_json::json!("password");
        assert!(
            !serde_json::from_value::<ConnectRequest>(manual.clone())
                .unwrap()
                .record_log
        );
        assert!(
            !serde_json::from_value::<SavedConnectRequest>(saved.clone())
                .unwrap()
                .record_log
        );
        assert_eq!(
            serde_json::from_value::<SavedConnectRequest>(saved.clone())
                .unwrap()
                .keepalive,
            ssh::Keepalive::Standard
        );
        assert_eq!(
            serde_json::from_value::<ConnectRequest>(manual.clone())
                .unwrap()
                .setup_timeout,
            ssh::SetupTimeout::Standard
        );
        saved["setupTimeout"] = serde_json::json!("extended");
        assert_eq!(
            serde_json::from_value::<SavedConnectRequest>(saved.clone())
                .unwrap()
                .setup_timeout,
            ssh::SetupTimeout::Extended
        );
        manual["setupTimeout"] = serde_json::json!("off");
        assert!(serde_json::from_value::<ConnectRequest>(manual.clone()).is_err());
        manual["setupTimeout"] = serde_json::json!("short");
        manual["keepalive"] = serde_json::json!("long");
        assert_eq!(
            serde_json::from_value::<ConnectRequest>(manual.clone())
                .unwrap()
                .keepalive,
            ssh::Keepalive::Long
        );
        saved["keepalive"] = serde_json::json!(0);
        assert!(serde_json::from_value::<SavedConnectRequest>(saved.clone()).is_err());
        saved["keepalive"] = serde_json::json!("short");
        manual["recordLog"] = serde_json::json!(true);
        saved["recordLog"] = serde_json::json!(true);
        assert!(
            serde_json::from_value::<ConnectRequest>(manual)
                .unwrap()
                .record_log
        );
        assert!(
            serde_json::from_value::<SavedConnectRequest>(saved)
                .unwrap()
                .record_log
        );
    }

    #[test]
    fn proxy_route_uses_only_verified_public_fields_and_never_downgrades_manual_requests() {
        let proxy = ssh::Proxy {
            kind: ssh::ProxyKind::Socks5,
            host: "proxy.test".into(),
            port: 1080,
            username: Some("operator".into()),
            password: Some(Zeroizing::new("test-only".into())),
        };
        let path = connection_path(None, Some(&proxy));
        assert!(!path.is_direct());
        let profile = serde_json::to_value(path.proxy).unwrap();
        assert_eq!(
            profile,
            serde_json::json!({"kind":"socks5","host":"proxy.test","port":1080,"username":"operator"})
        );
        let mut request = serde_json::json!({
            "host":"target.test", "port":22, "username":"ops", "size":{"cols":80,"rows":24},
            "auth":{"type":"password","password":"test-only"}, "proxy":profile,
        });
        assert!(serde_json::from_value::<ConnectRequest>(request.clone()).is_err());
        request["hostId"] = serde_json::json!(Uuid::new_v4());
        request["authMethod"] = serde_json::json!("password");
        let saved = serde_json::from_value::<SavedConnectRequest>(request).unwrap();
        assert_eq!(serde_json::to_value(saved.host.proxy).unwrap(), profile);
        assert!(connection_path(None, None).is_direct());
    }

    #[test]
    fn endpoints_are_canonicalized_and_reject_invalid_hosts() {
        let endpoint = checked_endpoint(" [2001:0db8::1] ".into(), 22, " user ".into()).unwrap();
        assert_eq!(endpoint.host, "2001:db8::1");
        assert_eq!(endpoint.username, "user");
        let endpoint = checked_endpoint("SSH.Example.Com".into(), 22, "user".into()).unwrap();
        assert_eq!(endpoint.host, "ssh.example.com");
        for host in [
            "",
            "ssh://example.com",
            "host;command",
            "example..com",
            "-example",
            "[example.com]",
        ] {
            assert!(checked_endpoint(host.into(), 22, "user".into()).is_err());
        }
        assert!(checked_endpoint("localhost".into(), 0, "user".into()).is_err());
    }
}
