use openshell_ssh::{Endpoint, MonitorExec};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_HOSTS: usize = 64;
const MIN_REMOTE_INTERVAL: Duration = Duration::from_millis(750);
const CANCEL_HISTORY: usize = 64;

#[derive(Clone)]
pub(crate) struct ActiveSession {
    pub(crate) endpoint: Endpoint,
    pub(crate) monitor: MonitorExec,
    pub(crate) stopped: CancellationToken,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Lane {
    Remote,
    Local,
}

#[derive(Debug)]
pub(crate) enum LeaseError {
    Busy,
    RateLimited,
    Cancelled,
    Disconnected,
}

#[derive(Default)]
pub(crate) struct Operations {
    leases: Mutex<Leases>,
}

#[derive(Default)]
struct Leases {
    operations: HashMap<(Uuid, Lane), Running>,
    remote: HashMap<(String, u16), RemoteWindow>,
    early_cancel: VecDeque<(Uuid, Uuid)>,
}

struct Running {
    operation: Uuid,
    cancel: CancellationToken,
}

struct RemoteWindow {
    running: bool,
    last_started: Instant,
}

pub(crate) struct Lease {
    key: (Uuid, Lane),
    host: Option<(String, u16)>,
    operations: Arc<Operations>,
    pub(crate) cancel: CancellationToken,
}

impl Operations {
    pub(crate) fn acquire(
        self: &Arc<Self>,
        id: Uuid,
        operation: Uuid,
        lane: Lane,
        live: &ActiveSession,
    ) -> Result<Lease, LeaseError> {
        if live.stopped.is_cancelled() {
            return Err(LeaseError::Disconnected);
        }
        let mut leases = self.leases.lock().unwrap();
        if let Some(index) = leases
            .early_cancel
            .iter()
            .position(|pair| *pair == (id, operation))
        {
            leases.early_cancel.remove(index);
            return Err(LeaseError::Cancelled);
        }
        let key = (id, lane);
        if leases.operations.contains_key(&key)
            || leases
                .operations
                .iter()
                .any(|((session, _), running)| *session == id && running.operation == operation)
        {
            return Err(LeaseError::Busy);
        }
        let host = (lane == Lane::Remote).then(|| (live.endpoint.host.clone(), live.endpoint.port));
        if let Some(host) = &host {
            let now = Instant::now();
            leases.remote.retain(|_, status| {
                status.running || now.duration_since(status.last_started) < MIN_REMOTE_INTERVAL
            });
            if let Some(status) = leases.remote.get(host) {
                return Err(if status.running {
                    LeaseError::Busy
                } else {
                    LeaseError::RateLimited
                });
            }
            if leases.remote.len() >= MAX_HOSTS {
                return Err(LeaseError::Busy);
            }
            leases.remote.insert(
                host.clone(),
                RemoteWindow {
                    running: true,
                    last_started: now,
                },
            );
        }
        let cancel = live.stopped.child_token();
        leases.operations.insert(
            key,
            Running {
                operation,
                cancel: cancel.clone(),
            },
        );
        Ok(Lease {
            key,
            host,
            operations: Arc::clone(self),
            cancel,
        })
    }

    pub(crate) fn cancel(&self, id: Uuid, operation: Uuid) {
        let mut leases = self.leases.lock().unwrap();
        for lane in [Lane::Remote, Lane::Local] {
            if let Some(running) = leases.operations.get(&(id, lane)) {
                if running.operation == operation {
                    running.cancel.cancel();
                    return;
                }
            }
        }
        if !leases.early_cancel.contains(&(id, operation)) {
            if leases.early_cancel.len() == CANCEL_HISTORY {
                leases.early_cancel.pop_front();
            }
            leases.early_cancel.push_back((id, operation));
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut leases = self.operations.leases.lock().unwrap();
        leases.operations.remove(&self.key);
        if let Some(host) = &self.host {
            leases.remote.get_mut(host).unwrap().running = false;
        }
    }
}
