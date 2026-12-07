use std::{future::Future, sync::Arc, time::Duration};

use openshell_monitor::{
    MAX_STDERR_BYTES, MAX_STDOUT_BYTES, MonitorError, MonitorErrorKind, Request, Response,
};
use russh::{Channel, ChannelMsg, client};
use tokio::{
    sync::{Mutex, Semaphore, oneshot, watch},
    time::sleep,
};

use crate::HostVerifier;

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

type SshClient = client::Handle<HostVerifier>;
type ProbeChannel = Channel<client::Msg>;

#[derive(Clone)]
pub struct MonitorExec {
    client: Arc<Mutex<Option<SshClient>>>,
    active: Arc<Semaphore>,
    closed: watch::Receiver<bool>,
}

impl MonitorExec {
    pub(super) fn new(client: SshClient, closed: watch::Receiver<bool>) -> Self {
        Self {
            client: Arc::new(Mutex::new(Some(client))),
            active: Arc::new(Semaphore::new(1)),
            closed,
        }
    }

    pub(super) async fn take_client(&self) -> Option<SshClient> {
        self.client.lock().await.take()
    }

    pub async fn collect(
        &self,
        request: Request,
        cancel: impl Future<Output = ()>,
    ) -> Result<Response, MonitorError> {
        let command = request.command()?;
        let mut closed = self.closed.clone();
        if *closed.borrow() || closed.has_changed().is_err() {
            return Err(disconnected());
        }
        let permit = self.active.clone().try_acquire_owned().map_err(|_| {
            MonitorError::new(
                MonitorErrorKind::Busy,
                "Another monitor request is still active",
            )
        })?;
        let (send, receive) = oneshot::channel();
        let exec = self.clone();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err(disconnected()),
            () = cancel => Err(MonitorError::new(MonitorErrorKind::Cancelled, "Monitor request was cancelled")),
            () = sleep(PROBE_TIMEOUT) => Err(MonitorError::new(MonitorErrorKind::Timeout, "Monitor request timed out")),
            result = async move {
                tokio::spawn(async move {
                    let _permit = permit;
                    exec.run_probe(request, command, send).await;
                });
                receive.await
            } => result.unwrap_or_else(|_| Err(disconnected())),
        }
    }

    async fn run_probe(
        &self,
        request: Request,
        command: String,
        mut reply: oneshot::Sender<Result<Response, MonitorError>>,
    ) {
        if reply.is_closed() {
            return;
        }
        let mut closed = self.closed.clone();
        // Russh doesn't reclaim an abandoned channel-open request; retain it until confirmation or session close.
        let opened = tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => return,
            channel = self.open_channel() => channel,
        };
        let mut channel = match opened {
            Ok(channel) => channel,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let result = tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => None,
            () = reply.closed() => None,
            result = read_probe(&mut channel, request, command) => Some(result),
        };
        let mut needs_close = true;
        if let Some((response, peer_closed)) = result {
            let _ = reply.send(response);
            needs_close = !peer_closed;
        }
        if needs_close {
            let (read, write) = channel.split();
            drop(read);
            tokio::select! {
                biased;
                _ = closed.wait_for(|closed| *closed) => {},
                _ = write.close() => {},
            }
        }
    }

    async fn open_channel(&self) -> Result<ProbeChannel, MonitorError> {
        let client = self.client.lock().await;
        client
            .as_ref()
            .ok_or_else(disconnected)?
            .channel_open_session()
            .await
            .map_err(|error| match error {
                russh::Error::ChannelOpenFailure(_) => MonitorError::new(
                    MonitorErrorKind::RemoteRejected,
                    "The SSH server refused a separate monitor channel",
                ),
                russh::Error::SendError | russh::Error::Disconnect => disconnected(),
                _ => MonitorError::new(
                    MonitorErrorKind::Transport,
                    "Could not open an SSH monitor channel",
                ),
            })
    }
}

async fn read_probe(
    channel: &mut ProbeChannel,
    request: Request,
    command: String,
) -> (Result<Response, MonitorError>, bool) {
    if channel.exec(true, command).await.is_err() {
        return (Err(disconnected()), false);
    }
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_status = None;
    let mut accepted = false;
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => accepted = true,
            Some(ChannelMsg::Failure) => {
                return (
                    Err(MonitorError::new(
                        MonitorErrorKind::RemoteRejected,
                        "The SSH server rejected the monitor command",
                    )),
                    false,
                );
            }
            Some(ChannelMsg::Data { data }) => {
                if let Err(error) = append(&mut stdout, &data, MAX_STDOUT_BYTES) {
                    return (Err(error), false);
                }
            }
            Some(ChannelMsg::ExtendedData { ext: 1, data }) => {
                if let Err(error) = append(&mut stderr, &data, MAX_STDERR_BYTES) {
                    return (Err(error), false);
                }
            }
            Some(ChannelMsg::ExitStatus {
                exit_status: status,
            }) => exit_status = Some(status),
            Some(ChannelMsg::ExitSignal { .. }) => {
                return (
                    Err(MonitorError::new(
                        MonitorErrorKind::CommandFailed,
                        "The monitor command was terminated by a signal",
                    )),
                    false,
                );
            }
            Some(ChannelMsg::Close) => {
                return (
                    match (accepted, exit_status) {
                        (true, Some(status)) => request.parse(&stdout, &stderr, status),
                        _ => Err(MonitorError::new(
                            MonitorErrorKind::InvalidOutput,
                            "Monitor channel closed without command confirmation or exit status",
                        )),
                    },
                    true,
                );
            }
            None => return (Err(disconnected()), true),
            _ => {}
        }
    }
}

fn append(buffer: &mut Vec<u8>, data: &[u8], limit: usize) -> Result<(), MonitorError> {
    if data.len() > limit - buffer.len() {
        return Err(MonitorError::new(
            MonitorErrorKind::OutputLimit,
            "Monitor output exceeded its limit",
        ));
    }
    buffer.extend_from_slice(data);
    Ok(())
}

fn disconnected() -> MonitorError {
    MonitorError::new(
        MonitorErrorKind::Disconnected,
        "The SSH session is disconnected",
    )
}
