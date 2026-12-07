mod tools;

use serde::Serialize;
use std::{
    fmt, io,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpStream,
    sync::{OwnedSemaphorePermit, Semaphore},
    time::{Instant, timeout},
};
pub use tokio_util::sync::CancellationToken;

const DNS_TIMEOUT: Duration = Duration::from_secs(4);
const TCP_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_ADDRESSES: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DiagnosticTarget {
    host: String,
    port: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidTarget;

impl fmt::Display for InvalidTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("expected a single unicast host and nonzero port")
    }
}

impl std::error::Error for InvalidTarget {}

impl DiagnosticTarget {
    pub fn new(host: &str, port: u16) -> Result<Self, InvalidTarget> {
        if port == 0 || host.is_empty() || host.len() > 1024 {
            return Err(InvalidTarget);
        }
        let ip = host
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .and_then(|host| host.parse::<std::net::Ipv6Addr>().ok())
            .map(IpAddr::V6)
            .or_else(|| host.parse::<IpAddr>().ok())
            .map(|ip| ip.to_canonical());
        let host = if let Some(ip) = ip {
            if !unicast(ip) {
                return Err(InvalidTarget);
            }
            ip.to_string()
        } else {
            let absolute_name = host.strip_suffix(['.', '\u{3002}', '\u{ff0e}', '\u{ff61}']);
            let mut name = idna::domain_to_ascii_strict(absolute_name.unwrap_or(host))
                .map_err(|_| InvalidTarget)?;
            name.make_ascii_lowercase();
            if name.len() > 253
                || !name.split('.').all(|label| {
                    !label.is_empty()
                        && label.len() <= 63
                        && !label.starts_with('-')
                        && !label.ends_with('-')
                        && label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
                || name.split('.').all(|label| {
                    label.bytes().all(|b| b.is_ascii_digit() || b == b'-')
                        || label.strip_prefix("0x").is_some_and(|hex| {
                            !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                })
            {
                return Err(InvalidTarget);
            }
            if absolute_name.is_some() {
                name.push('.');
            }
            name
        };
        Ok(Self { host, port })
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

fn unicast(ip: IpAddr) -> bool {
    !ip.is_unspecified()
        && !ip.is_multicast()
        && match ip {
            IpAddr::V4(ip) => !ip.is_broadcast() && ip.octets()[0] != 0,
            IpAddr::V6(ip) => !ip.is_unicast_link_local(),
        }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticStatus {
    Resolved,
    NumericAddress,
    Connected,
    ConnectionRefused,
    Replied,
    Reached,
    NoResponse,
    PermissionDenied,
    NetworkUnreachable,
    Unavailable,
    UnknownNetwork,
    Timeout,
    Cancelled,
    Busy,
    RateLimited,
    NotAttempted,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticSource {
    Local,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceProtocol {
    Icmp,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsResult {
    pub status: DiagnosticStatus,
    pub addresses: Vec<IpAddr>,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TcpResult {
    pub status: DiagnosticStatus,
    pub address: Option<IpAddr>,
    pub elapsed_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub source: DiagnosticSource,
    pub sampled_at_ms: u64,
    pub target: DiagnosticTarget,
    pub dns: DnsResult,
    pub tcp: TcpResult,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub source: DiagnosticSource,
    pub sampled_at_ms: u64,
    pub target: DiagnosticTarget,
    pub address: Option<IpAddr>,
    pub status: DiagnosticStatus,
    pub samples_sent: Option<u8>,
    pub samples_received: Option<u8>,
    pub rtts_ms: Vec<f64>,
    pub rtt_upper_bounds_ms: Vec<f64>,
    pub jitter_ms: Option<f64>,
    pub loss_percent: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceProbe {
    pub address: Option<IpAddr>,
    pub rtt_ms: Option<f64>,
    pub rtt_upper_bound_ms: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TraceHop {
    pub hop: u8,
    pub probes: Vec<TraceProbe>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceResult {
    pub source: DiagnosticSource,
    pub sampled_at_ms: u64,
    pub target: DiagnosticTarget,
    pub address: Option<IpAddr>,
    pub protocol: Option<TraceProtocol>,
    pub status: DiagnosticStatus,
}

#[derive(Clone)]
pub struct Diagnostics {
    inner: Arc<Limits>,
}

struct Limits {
    active: Arc<Semaphore>,
    resolver: Arc<Semaphore>,
    last_start: Mutex<[Option<Instant>; 3]>,
}

#[derive(Clone, Copy)]
enum Operation {
    Check = 0,
    Ping = 1,
    Trace = 2,
}

impl Operation {
    fn cooldown(self) -> Duration {
        Duration::from_secs(match self {
            Self::Check => 1,
            Self::Ping => 4,
            Self::Trace => 5,
        })
    }
}

impl Default for Diagnostics {
    fn default() -> Self {
        Self::new()
    }
}

impl Diagnostics {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Limits {
                active: Arc::new(Semaphore::new(1)),
                resolver: Arc::new(Semaphore::new(1)),
                last_start: Mutex::new([None; 3]),
            }),
        }
    }

    fn start(
        &self,
        operation: Operation,
        cancel: &CancellationToken,
    ) -> Result<OwnedSemaphorePermit, DiagnosticStatus> {
        use DiagnosticStatus::*;
        if cancel.is_cancelled() {
            return Err(Cancelled);
        }
        let permit = self
            .inner
            .active
            .clone()
            .try_acquire_owned()
            .map_err(|_| Busy)?;
        let mut last_start = self
            .inner
            .last_start
            .lock()
            .expect("diagnostic rate limits");
        let slot = &mut last_start[operation as usize];
        let now = Instant::now();
        if slot.is_some_and(|last| now - last < operation.cooldown()) {
            return Err(RateLimited);
        }
        *slot = Some(now);
        Ok(permit)
    }

    async fn resolve(
        &self,
        target: &DiagnosticTarget,
        cancel: &CancellationToken,
    ) -> Result<(DiagnosticStatus, Vec<IpAddr>), DiagnosticStatus> {
        use DiagnosticStatus::*;
        if cancel.is_cancelled() {
            return Err(Cancelled);
        }
        if let Ok(address) = target.host.parse() {
            return Ok((NumericAddress, vec![address]));
        }
        let permit = self
            .inner
            .resolver
            .clone()
            .try_acquire_owned()
            .map_err(|_| Busy)?;
        let target = target.clone();
        // The OS resolver can outlive the request; keep its slot until it actually returns.
        let lookup = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut ips = Vec::new();
            for address in (target.host.as_str(), target.port).to_socket_addrs()? {
                if matches!(address, SocketAddr::V6(v6) if v6.scope_id() != 0) {
                    continue;
                }
                let ip = address.ip().to_canonical();
                if unicast(ip) && !ips.contains(&ip) {
                    ips.push(ip);
                    if ips.len() == MAX_ADDRESSES {
                        break;
                    }
                }
            }
            Ok::<_, io::Error>(ips)
        });
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(Cancelled),
            result = timeout(DNS_TIMEOUT, lookup) => match result {
                Err(_) => Err(Timeout),
                Ok(Ok(Ok(ips))) if !ips.is_empty() => Ok((Resolved, ips)),
                Ok(Ok(Err(error))) => Err(network_error(&error)),
                _ => Err(UnknownNetwork),
            },
        }
    }

    pub async fn check(
        &self,
        target: &DiagnosticTarget,
        cancel: &CancellationToken,
    ) -> CheckResult {
        use DiagnosticStatus::*;
        let sampled_at_ms = sampled_at_ms();
        let started = Instant::now();
        let permit = self.start(Operation::Check, cancel);
        let (dns_status, addresses) = match permit.as_ref() {
            Ok(_) => self.resolve(target, cancel).await,
            Err(status) => Err(*status),
        }
        .unwrap_or_else(|status| (status, Vec::new()));
        let address = addresses.first().copied();
        let dns = DnsResult {
            status: dns_status,
            addresses,
            elapsed_ms: millis(started.elapsed()),
        };
        let tcp = if let Some(address) = address {
            let started = Instant::now();
            let status = tokio::select! {
                biased;
                _ = cancel.cancelled() => Cancelled,
                result = timeout(TCP_TIMEOUT, TcpStream::connect(SocketAddr::new(address, target.port))) => match result {
                    Ok(Ok(_)) => Connected,
                    Ok(Err(error)) => network_error(&error),
                    Err(_) => Timeout,
                },
            };
            TcpResult {
                status,
                address: Some(address),
                elapsed_ms: Some(millis(started.elapsed())),
            }
        } else {
            TcpResult {
                status: NotAttempted,
                address: None,
                elapsed_ms: None,
            }
        };
        CheckResult {
            source: DiagnosticSource::Local,
            sampled_at_ms,
            target: target.clone(),
            dns,
            tcp,
        }
    }

    pub async fn ping(&self, target: &DiagnosticTarget, cancel: &CancellationToken) -> PingResult {
        let mut result = PingResult {
            source: DiagnosticSource::Local,
            sampled_at_ms: sampled_at_ms(),
            target: target.clone(),
            address: None,
            status: DiagnosticStatus::NotAttempted,
            samples_sent: None,
            samples_received: None,
            rtts_ms: Vec::new(),
            rtt_upper_bounds_ms: Vec::new(),
            jitter_ms: None,
            loss_percent: None,
        };
        let permit = self.start(Operation::Ping, cancel);
        match self
            .address_for(permit.as_ref().map_err(|status| *status), target, cancel)
            .await
        {
            Ok(address) => {
                result.address = Some(address);
                tools::ping(address, cancel, &mut result).await;
            }
            Err(status) => result.status = status,
        }
        result
    }

    pub async fn trace(
        &self,
        target: &DiagnosticTarget,
        cancel: &CancellationToken,
        on_hop: impl FnMut(TraceHop) -> bool,
    ) -> TraceResult {
        let mut result = TraceResult {
            source: DiagnosticSource::Local,
            sampled_at_ms: sampled_at_ms(),
            target: target.clone(),
            address: None,
            protocol: None,
            status: DiagnosticStatus::NotAttempted,
        };
        let permit = self.start(Operation::Trace, cancel);
        match self
            .address_for(permit.as_ref().map_err(|status| *status), target, cancel)
            .await
        {
            Ok(address) => {
                result.address = Some(address);
                tools::trace(address, cancel, on_hop, &mut result).await;
            }
            Err(status) => result.status = status,
        }
        result
    }

    async fn address_for(
        &self,
        permit: Result<&OwnedSemaphorePermit, DiagnosticStatus>,
        target: &DiagnosticTarget,
        cancel: &CancellationToken,
    ) -> Result<IpAddr, DiagnosticStatus> {
        let _permit = permit?;
        self.resolve(target, cancel).await.map(|(_, ips)| ips[0])
    }
}

fn sampled_at_ms() -> u64 {
    millis(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default(),
    )
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis() as u64
}

fn network_error(error: &io::Error) -> DiagnosticStatus {
    use DiagnosticStatus::*;
    match error.kind() {
        io::ErrorKind::ConnectionRefused => ConnectionRefused,
        io::ErrorKind::HostUnreachable
        | io::ErrorKind::NetworkDown
        | io::ErrorKind::NetworkUnreachable => NetworkUnreachable,
        io::ErrorKind::PermissionDenied => PermissionDenied,
        io::ErrorKind::TimedOut => Timeout,
        _ => UnknownNetwork,
    }
}

#[cfg(test)]
mod tests;
