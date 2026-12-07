use crate::{
    CancellationToken, DiagnosticStatus as Status, PingResult, TraceHop, TraceProbe, TraceProtocol,
    TraceResult,
};
use std::{
    io,
    net::IpAddr,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::Command,
    time::timeout,
};

const MAX_HOPS: u8 = 20;
const PING_SAMPLES: u8 = 3;
const MAX_LINE_BYTES: usize = 1024;
const MAX_PIPE_BYTES: usize = 32 * 1024;
const PING_TIMEOUT: Duration = Duration::from_secs(15);
const TRACE_TIMEOUT: Duration = Duration::from_secs(35);

#[derive(Clone, Copy)]
enum Platform {
    Linux,
    MacOs,
    Windows,
}

impl Platform {
    fn current() -> Option<Self> {
        match std::env::consts::OS {
            "linux" => Some(Self::Linux),
            "macos" => Some(Self::MacOs),
            "windows" => Some(Self::Windows),
            _ => None,
        }
    }

    fn ping_invocation(self, ip: IpAddr) -> (&'static str, Vec<String>) {
        let n = PING_SAMPLES.to_string();
        let args = |fixed: &[&str]| fixed.iter().map(|item| (*item).to_owned()).collect();
        match self {
            Self::Linux => (
                "ping",
                args(&[family(ip, "-"), "-n", "-c", &n, "-i", "1", "-W", "1"]),
            ),
            Self::MacOs if ip.is_ipv4() => {
                ("ping", args(&["-n", "-c", &n, "-i", "1", "-W", "1000"]))
            }
            Self::MacOs => ("ping6", args(&["-n", "-c", &n, "-i", "1"])),
            Self::Windows => ("ping.exe", args(&[family(ip, "/"), "/n", &n, "/w", "1000"])),
        }
    }

    fn trace_invocation(self, ip: IpAddr) -> (&'static str, Vec<String>) {
        let n = MAX_HOPS.to_string();
        let args = |fixed: &[&str]| fixed.iter().map(|item| (*item).to_owned()).collect();
        match self {
            Self::Linux => (
                "traceroute",
                args(&[
                    family(ip, "-"),
                    "-I",
                    "-n",
                    "-m",
                    &n,
                    "-q",
                    "1",
                    "-N",
                    "1",
                    "-w",
                    "1",
                    "-z",
                    "100",
                ]),
            ),
            Self::MacOs if ip.is_ipv4() => (
                "traceroute",
                args(&["-I", "-n", "-m", &n, "-q", "1", "-w", "1", "-z", "100"]),
            ),
            Self::MacOs => (
                "traceroute6",
                args(&["-I", "-n", "-m", &n, "-q", "1", "-w", "1"]),
            ),
            Self::Windows => (
                "tracert.exe",
                args(&[family(ip, "/"), "/d", "/h", &n, "/w", "500"]),
            ),
        }
    }
}

fn family(ip: IpAddr, prefix: &str) -> &'static str {
    match (ip.is_ipv4(), prefix == "/") {
        (true, false) => "-4",
        (false, false) => "-6",
        (true, true) => "/4",
        (false, true) => "/6",
    }
}

fn executable(platform: Platform, name: &str) -> Result<PathBuf, Status> {
    match platform {
        Platform::Linux => {
            let mut denied = false;
            for dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
                let path = PathBuf::from(dir).join(name);
                match path.metadata() {
                    Ok(metadata) if metadata.is_file() => return Ok(path),
                    Err(error) if error.kind() == io::ErrorKind::PermissionDenied => denied = true,
                    _ => {}
                }
            }
            Err(if denied {
                Status::PermissionDenied
            } else {
                Status::Unavailable
            })
        }
        Platform::MacOs => Ok(PathBuf::from(if name.starts_with("ping") {
            "/sbin"
        } else {
            "/usr/sbin"
        })
        .join(name)),
        Platform::Windows => windows_system_directory().map(|path| path.join(name)),
    }
}

#[cfg(windows)]
fn windows_system_directory() -> Result<PathBuf, Status> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    let mut buf = [0u16; 32_768];
    // The API receives a writable buffer in UTF-16 code units and returns its length without the NUL.
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return Err(Status::Unavailable);
    }
    let path = PathBuf::from(OsString::from_wide(&buf[..len]));
    if !path.is_absolute() {
        return Err(Status::Unavailable);
    }
    Ok(path)
}

#[cfg(not(windows))]
fn windows_system_directory() -> Result<PathBuf, Status> {
    Err(Status::Unavailable)
}

fn command(
    platform: Platform,
    invocation: (&'static str, Vec<String>),
    address: IpAddr,
) -> Result<Command, Status> {
    let (name, args) = invocation;
    let executable = executable(platform, name)?;
    Ok(tool_command(platform, executable, args, address))
}

fn tool_command(
    platform: Platform,
    executable: PathBuf,
    args: Vec<String>,
    address: IpAddr,
) -> Command {
    let mut command = Command::new(&executable);
    command
        .current_dir(executable.parent().expect("absolute diagnostic tool path"))
        .args(args)
        .arg(address.to_string());
    if !matches!(platform, Platform::Windows) {
        command.env_clear().env("LC_ALL", "C");
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
}

#[derive(Clone, Copy)]
enum Latency {
    Exact(f64),
    UpperBound(f64),
}

fn latency(value: &str) -> Option<Latency> {
    let value = value.trim();
    let (upper_bound, value) = value
        .strip_prefix('<')
        .map_or((false, value), |value| (true, value.trim_start()));
    let value: f64 = value.replace(',', ".").parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some(if upper_bound {
        Latency::UpperBound(value)
    } else {
        Latency::Exact(value)
    })
}

fn line_error(line: &str) -> Option<Status> {
    let lower = line.to_ascii_lowercase();
    let has = |patterns: &[&str]| patterns.iter().any(|pattern| lower.contains(pattern));
    if has(&[
        "operation not permitted",
        "permission denied",
        "access is denied",
        "requires privileges",
        "must be root",
        "no cap_net_raw",
    ]) {
        Some(Status::PermissionDenied)
    } else if has(&[
        "network is unreachable",
        "network is down",
        "no route to host",
        "destination host unreachable",
        "destination net unreachable",
        "destination unreachable",
        "host is down",
    ]) {
        Some(Status::NetworkUnreachable)
    } else if has(&[
        "invalid option",
        "unrecognized option",
        "unknown option",
        "illegal option",
        "option requires an argument",
        "bad option",
        "usage:",
        "address family not supported",
        "protocol not supported",
    ]) {
        Some(Status::Unavailable)
    } else if has(&["general failure", "transmit failed", "sendto:", "sendmsg:"]) {
        Some(Status::UnknownNetwork)
    } else {
        None
    }
}

fn remember_error(error: &mut Option<Status>, status: Status) {
    if status == Status::PermissionDenied
        || error.is_none_or(|previous| previous == Status::UnknownNetwork)
    {
        *error = Some(status);
    }
}

#[derive(Default)]
struct PingOutput {
    sent: Option<u8>,
    received: Option<u8>,
    latencies: Vec<Latency>,
    sequences: Vec<u8>,
    timed_out: u8,
    error: Option<Status>,
}

impl PingOutput {
    fn parse(&mut self, platform: Platform, address: IpAddr, line: &str) {
        if let Some(error) = line_error(line) {
            remember_error(&mut self.error, error);
            return;
        }
        if matches!(platform, Platform::Windows) {
            if let Some(sent) = line
                .trim()
                .strip_prefix("Packets: Sent = ")
                .and_then(|rest| rest.split(',').next())
                .and_then(|count| count.parse::<u8>().ok())
                .filter(|count| *count <= PING_SAMPLES)
            {
                self.sent = Some(sent);
            }
            if line.trim().eq_ignore_ascii_case("Request timed out.") {
                self.timed_out = self.timed_out.saturating_add(1).min(PING_SAMPLES);
            }
            if self.latencies.len() < usize::from(PING_SAMPLES)
                && line
                    .split_ascii_whitespace()
                    .any(|part| numbered_address(part) == Some(address))
                && let Some((prefix, _)) = line.split_once("ms")
                && let Some(marker) = prefix.rfind(['=', '<'])
                && let Some(rtt) = latency(prefix[marker..].trim_start_matches('='))
            {
                self.latencies.push(rtt);
            }
            return;
        }

        if let Some((sent, rest)) = line.split_once(" packets transmitted,")
            && let Ok(sent) = sent.trim().parse::<u8>()
            && sent <= PING_SAMPLES
        {
            self.sent = Some(sent);
            self.received = rest
                .split_ascii_whitespace()
                .next()
                .and_then(|count| count.parse::<u8>().ok())
                .filter(|count| *count <= sent);
        }
        if self.latencies.len() < usize::from(PING_SAMPLES)
            && line
                .split_ascii_whitespace()
                .any(|part| numbered_address(part) == Some(address))
            && let Some((_, seq)) = line.split_once("icmp_seq=")
            && let Some(seq) = seq
                .split_ascii_whitespace()
                .next()
                .and_then(|seq| seq.parse::<u8>().ok())
            && !self.sequences.contains(&seq)
            && let Some(time) = line.split_ascii_whitespace().find_map(|part| {
                part.strip_prefix("time=")
                    .or_else(|| part.strip_prefix("time<").map(|_| &part[4..]))
            })
            && let Some(rtt) = latency(time)
        {
            self.sequences.push(seq);
            self.latencies.push(rtt);
        }
    }

    fn finish(self, completion: Result<ExitStatus, Status>, result: &mut PingResult) {
        let samples = self.latencies.len() as u8;
        let sent = self.sent.or((samples == PING_SAMPLES).then_some(samples));
        let observed_windows_count = sent
            .filter(|sent| samples + self.timed_out == *sent)
            .map(|_| samples);
        let received = self
            .received
            .or(observed_windows_count)
            .or((samples == PING_SAMPLES).then_some(samples));
        result.status = match completion {
            Err(status) => status,
            Ok(_) if samples > 0 || received.is_some_and(|received| received > 0) => {
                Status::Replied
            }
            Ok(_) if self.error.is_some() => self.error.unwrap(),
            Ok(_) if sent.is_some_and(|sent| sent > 0) && received == Some(0) => Status::NoResponse,
            Ok(_) => Status::UnknownNetwork,
        };
        result.samples_sent = sent;
        result.samples_received = received;
        for rtt in self.latencies {
            match rtt {
                Latency::Exact(value) => result.rtts_ms.push(value),
                Latency::UpperBound(value) => result.rtt_upper_bounds_ms.push(value),
            }
        }
        if result.rtts_ms.len() >= 2 && result.rtt_upper_bounds_ms.is_empty() {
            result.jitter_ms = Some(
                result
                    .rtts_ms
                    .windows(2)
                    .map(|pair| (pair[0] - pair[1]).abs())
                    .sum::<f64>()
                    / (result.rtts_ms.len() - 1) as f64,
            );
        }
        if let (Some(sent), Some(received)) = (sent, received)
            && sent > 0
            && received <= sent
            && matches!(result.status, Status::Replied | Status::NoResponse)
        {
            result.loss_percent = Some(100.0 * f64::from(sent - received) / f64::from(sent));
        }
    }
}

fn numbered_address(part: &str) -> Option<IpAddr> {
    let part = part.trim_matches(['[', ']', ',']);
    let part = part.split_once('%').map_or(part, |(ip, _)| ip);
    part.parse::<IpAddr>()
        .or_else(|error| part.strip_suffix(':').ok_or(error)?.parse())
        .ok()
        .map(|ip| ip.to_canonical())
}

pub(crate) async fn ping(address: IpAddr, cancel: &CancellationToken, result: &mut PingResult) {
    let Some(platform) = Platform::current() else {
        result.status = Status::Unavailable;
        return;
    };
    let mut command = match command(platform, platform.ping_invocation(address), address) {
        Ok(command) => command,
        Err(status) => {
            result.status = status;
            return;
        }
    };
    collect_ping(platform, address, cancel, &mut command, result).await;
}

async fn collect_ping(
    platform: Platform,
    address: IpAddr,
    cancel: &CancellationToken,
    command: &mut Command,
    result: &mut PingResult,
) {
    let mut output = PingOutput::default();
    let completion = run(command, PING_TIMEOUT, cancel, |_, line| {
        output.parse(platform, address, line);
        true
    })
    .await;
    output.finish(completion, result);
}

#[derive(Default)]
struct TraceOutput {
    last_hop: u8,
    reached: bool,
    error: Option<Status>,
}

impl TraceOutput {
    fn parse(&mut self, platform: Platform, target: IpAddr, line: &str) -> Option<TraceHop> {
        if let Some(status) = line_error(line) {
            remember_error(&mut self.error, status);
        }
        let mut words = line.split_ascii_whitespace().peekable();
        let hop: u8 = words.next()?.parse().ok()?;
        if hop <= self.last_hop || hop > MAX_HOPS {
            return None;
        }
        let (probes, unreachable) = match platform {
            Platform::Windows => {
                let mut probes = Vec::new();
                for _ in 0..3 {
                    let word = words.next()?;
                    if word == "*" {
                        probes.push(probe(None, None));
                    } else {
                        let delay = if word == "<" {
                            latency(&format!("<{0}", words.next()?))?
                        } else {
                            latency(word)?
                        };
                        if words.next()? != "ms" {
                            return None;
                        }
                        probes.push(probe(None, Some(delay)));
                    }
                }
                let address = words.next().and_then(numbered_address);
                for probe in &mut probes {
                    if probe.rtt_ms.is_some() || probe.rtt_upper_bound_ms.is_some() {
                        probe.address = address;
                    }
                }
                (probes, false)
            }
            _ => {
                let word = words.next()?;
                if word == "*" {
                    (vec![probe(None, None)], false)
                } else {
                    let address = numbered_address(word)?;
                    let delay = latency(words.next()?)?;
                    if words.next()? != "ms" {
                        return None;
                    }
                    let unreachable = words
                        .peek()
                        .is_some_and(|word| word.starts_with('!') && *word != "!");
                    if unreachable {
                        match words.peek().copied() {
                            Some("!H" | "!N" | "!S" | "!A" | "!X" | "!P") => {
                                remember_error(&mut self.error, Status::NetworkUnreachable)
                            }
                            _ => remember_error(&mut self.error, Status::UnknownNetwork),
                        }
                    }
                    (vec![probe(Some(address), Some(delay))], unreachable)
                }
            }
        };
        self.last_hop = hop;
        self.reached = !unreachable && probes.iter().any(|probe| probe.address == Some(target));
        Some(TraceHop { hop, probes })
    }

    fn status(&self, completion: Result<ExitStatus, Status>) -> Status {
        match completion {
            Err(status) => status,
            Ok(exit) if exit.success() && self.reached => Status::Reached,
            Ok(_) if self.error.is_some() => self.error.unwrap(),
            Ok(exit) if exit.success() && self.last_hop == MAX_HOPS => Status::NoResponse,
            Ok(_) => Status::UnknownNetwork,
        }
    }
}

fn probe(address: Option<IpAddr>, latency: Option<Latency>) -> TraceProbe {
    let (rtt_ms, rtt_upper_bound_ms) = match latency {
        Some(Latency::Exact(rtt)) => (Some(rtt), None),
        Some(Latency::UpperBound(rtt)) => (None, Some(rtt)),
        None => (None, None),
    };
    TraceProbe {
        address,
        rtt_ms,
        rtt_upper_bound_ms,
    }
}

pub(crate) async fn trace(
    address: IpAddr,
    cancel: &CancellationToken,
    mut on_hop: impl FnMut(TraceHop) -> bool,
    result: &mut TraceResult,
) {
    let Some(platform) = Platform::current() else {
        result.status = Status::Unavailable;
        return;
    };
    result.protocol = Some(TraceProtocol::Icmp);
    let mut command = match command(platform, platform.trace_invocation(address), address) {
        Ok(command) => command,
        Err(status) => {
            result.status = status;
            return;
        }
    };
    result.status = collect_trace(platform, address, cancel, &mut command, &mut on_hop).await;
}

async fn collect_trace(
    platform: Platform,
    address: IpAddr,
    cancel: &CancellationToken,
    command: &mut Command,
    mut on_hop: impl FnMut(TraceHop) -> bool,
) -> Status {
    let mut output = TraceOutput::default();
    let completion = run(command, TRACE_TIMEOUT, cancel, |is_stdout, line| {
        if !is_stdout {
            if let Some(error) = line_error(line) {
                remember_error(&mut output.error, error);
            }
            return true;
        }
        output
            .parse(platform, address, line)
            .is_none_or(&mut on_hop)
    })
    .await;
    output.status(completion)
}

struct Lines<R> {
    reader: BufReader<R>,
    line: Vec<u8>,
    remaining: usize,
    done: bool,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    fn new(reader: R) -> Self {
        Self {
            reader: BufReader::new(reader),
            line: Vec::with_capacity(MAX_LINE_BYTES),
            remaining: MAX_PIPE_BYTES,
            done: false,
        }
    }

    async fn next(&mut self) -> io::Result<Option<Vec<u8>>> {
        loop {
            let bytes = self.reader.fill_buf().await?;
            if bytes.is_empty() {
                self.done = true;
                return Ok((!self.line.is_empty()).then(|| std::mem::take(&mut self.line)));
            }
            let newline = bytes.iter().position(|&byte| byte == b'\n');
            let len = newline.unwrap_or(bytes.len());
            let consumed = len + usize::from(newline.is_some());
            if consumed > self.remaining || self.line.len() + len > MAX_LINE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "diagnostic output exceeded its limit",
                ));
            }
            self.line.extend_from_slice(&bytes[..len]);
            self.reader.consume(consumed);
            self.remaining -= consumed;
            if newline.is_some() {
                return Ok(Some(std::mem::replace(
                    &mut self.line,
                    Vec::with_capacity(MAX_LINE_BYTES),
                )));
            }
        }
    }
}

async fn run(
    command: &mut Command,
    deadline: Duration,
    cancel: &CancellationToken,
    mut on_line: impl FnMut(bool, &str) -> bool,
) -> Result<ExitStatus, Status> {
    if cancel.is_cancelled() {
        return Err(Status::Cancelled);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => Status::Unavailable,
            io::ErrorKind::PermissionDenied => Status::PermissionDenied,
            _ => Status::UnknownNetwork,
        })?;
    let mut stdout = Lines::new(child.stdout.take().expect("piped diagnostic stdout"));
    let mut stderr = Lines::new(child.stderr.take().expect("piped diagnostic stderr"));
    let collect = async {
        while !stdout.done || !stderr.done {
            let (is_stdout, line) = tokio::select! {
                line = stdout.next(), if !stdout.done => (true, line),
                line = stderr.next(), if !stderr.done => (false, line),
            };
            if let Some(line) = line.map_err(|_| Status::UnknownNetwork)?
                && !on_line(is_stdout, &String::from_utf8_lossy(&line))
            {
                return Err(Status::Cancelled);
            }
        }
        child.wait().await.map_err(|_| Status::UnknownNetwork)
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Status::Cancelled),
        result = timeout(deadline, collect) => result.unwrap_or(Err(Status::Timeout)),
    };
    if result.is_err() {
        let _ = child.start_kill();
        let _ = timeout(Duration::from_secs(1), child.wait()).await;
    }
    result
}

#[cfg(test)]
mod tests;
