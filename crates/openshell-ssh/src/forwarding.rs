use crate::SharedClient;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    net::Ipv4Addr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::copy_bidirectional,
    net::TcpListener,
    sync::{Mutex, Semaphore, oneshot, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

#[derive(Clone)]
pub struct LocalForwards {
    client: SharedClient,
    closed: watch::Receiver<bool>,
    rules: Arc<Mutex<BTreeMap<u16, Rule>>>,
    slots: Arc<Semaphore>,
}

struct Rule {
    remote_port: u16,
    failures: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardInfo {
    pub local_port: u16,
    pub remote_port: u16,
    pub failures: usize,
}

impl LocalForwards {
    pub(super) fn new(client: SharedClient, closed: watch::Receiver<bool>) -> Self {
        Self {
            client,
            closed,
            rules: Default::default(),
            slots: Arc::new(Semaphore::new(16)),
        }
    }

    pub async fn list(&self) -> Vec<ForwardInfo> {
        let mut rules = self.rules.lock().await;
        rules.retain(|_, rule| !rule.task.is_finished());
        rules
            .iter()
            .map(|(&local_port, rule)| ForwardInfo {
                local_port,
                remote_port: rule.remote_port,
                failures: rule.failures.load(Ordering::Relaxed),
            })
            .collect()
    }

    pub async fn stop(&self, local_port: u16) {
        let mut rules = self.rules.lock().await;
        if let Some(rule) = rules.remove(&local_port) {
            rule.task.abort();
            let _ = rule.task.await;
        }
    }

    pub async fn start(&self, local_port: u16, remote_port: u16) -> Result<(), String> {
        if local_port < 1024 || remote_port == 0 {
            return Err("本机端口范围为 1024–65535，远端端口范围为 1–65535。".into());
        }
        let mut rules = self.rules.lock().await;
        rules.retain(|_, rule| !rule.task.is_finished());
        if rules.len() >= 8 {
            return Err("每个会话最多可启动 8 条转发。".into());
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, local_port))
            .await
            .map_err(|error| match error.kind() {
                std::io::ErrorKind::AddrInUse => "本机端口已被占用，请更换端口。",
                _ => "无法监听本机端口，请检查权限。",
            })?;
        if *self.closed.borrow() || self.closed.has_changed().is_err() {
            return Err("SSH 会话已关闭。".into());
        }
        let failures = Arc::new(AtomicUsize::new(0));
        let task = tokio::spawn(serve(
            listener,
            remote_port,
            self.client.clone(),
            self.closed.clone(),
            self.slots.clone(),
            failures.clone(),
        ));
        rules.insert(
            local_port,
            Rule {
                remote_port,
                failures,
                task,
            },
        );
        Ok(())
    }
}

async fn serve(
    listener: TcpListener,
    remote: u16,
    client: SharedClient,
    mut closed: watch::Receiver<bool>,
    slots: Arc<Semaphore>,
    failures: Arc<AtomicUsize>,
) {
    let mut streams = JoinSet::new();
    loop {
        let (mut socket, peer) = tokio::select! {
            biased;
            _ = closed.wait_for(|done| *done) => break,
            _ = streams.join_next(), if !streams.is_empty() => continue,
            accepted = listener.accept() => match accepted {
                Ok(connection) => connection,
                Err(_) => break,
            },
        };
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            failures.fetch_add(1, Ordering::Relaxed);
            continue;
        };
        let client = client.clone();
        let mut end = closed.clone();
        let (send, opened) = oneshot::channel();
        // A cancelled russh open must still receive its confirmation and release the channel.
        tokio::spawn(async move {
            let client = client.read().await;
            let Some(handle) = client.as_ref() else {
                return;
            };
            let channel = tokio::select! {
                biased;
                _ = end.wait_for(|done| *done) => return,
                result = handle.channel_open_direct_tcpip("127.0.0.1", remote.into(), "127.0.0.1", peer.port().into()) => result,
            };
            if let Ok(channel) = channel {
                let _ = send.send((channel.into_stream(), slot));
            }
        });
        let errors = failures.clone();
        streams.spawn(async move {
            if let Ok(Ok((mut channel, _slot))) = timeout(Duration::from_secs(15), opened).await {
                if copy_bidirectional(&mut socket, &mut channel).await.is_ok() {
                    return;
                }
            }
            errors.fetch_add(1, Ordering::Relaxed);
        });
    }
}
