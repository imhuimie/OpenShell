use crate::MonitorError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub(crate) const COMMAND: &str = r#"
command -v ss >/dev/null 2>&1 || exit 127
printf 'time %s\n' "$(date +%s)"
proc_starts() {
  n=0
  for stat in /proc/[0-9]*/stat; do
    IFS= read -r row 2>/dev/null < "$stat" || continue
    pid=${row%% *}
    rest=${row##*) }
    set -f
    set -- $rest
    set +f
    [ "$#" -ge 20 ] || continue
    shift 19
    printf '%s %s\n' "$pid" "$1"
    n=$((n + 1))
    [ "$n" -lt 4096 ] || break
  done
}
printf 'before\n'
proc_starts
printf 'sockets\n'
ss -H -O -n -t -u -a -p || exit $?
printf 'after\n'
proc_starts
"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sockets {
    pub sampled_at_unix_seconds: u64,
    pub entries: Vec<SocketEntry>,
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocketEntry {
    pub protocol: Protocol,
    pub state: Option<String>,
    pub local_address: String,
    pub local_port: Option<u16>,
    pub remote_address: String,
    pub remote_port: Option<u16>,
    pub role: Role,
    pub processes: Vec<SocketProcess>,
    pub ownership: Ownership,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Tcp,
    Udp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Listening,
    Bound,
    Connected,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ownership {
    Visible,
    Partial,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocketProcess {
    pub pid: u32,
    pub name: String,
    pub start_time_ticks: Option<u64>,
}

pub(crate) fn parse(stdout: &[u8]) -> Result<Sockets, MonitorError> {
    let stdout = String::from_utf8_lossy(stdout);
    let error = || MonitorError::invalid_output("Invalid Linux socket snapshot");
    let (time, body) = stdout.split_once("\nbefore\n").ok_or_else(error)?;
    let sampled_at_unix_seconds = time
        .strip_prefix("time ")
        .and_then(|s| s.parse().ok())
        .ok_or_else(error)?;
    let (before, body) = body.split_once("sockets\n").ok_or_else(error)?;
    let (sockets, after) = body.split_once("after\n").ok_or_else(error)?;
    let before = parse_starts(before);
    let after = parse_starts(after);
    let mut result = Sockets {
        sampled_at_unix_seconds,
        entries: Vec::new(),
        partial: false,
    };
    for line in sockets.lines().filter(|line| !line.trim().is_empty()) {
        if result.entries.len() == 2500 {
            result.partial = true;
            break;
        }
        if let Some(entry) = parse_socket(line, &before, &after) {
            result.partial |= entry.ownership != Ownership::Visible;
            result.entries.push(entry);
        } else {
            result.partial = true;
        }
    }
    Ok(result)
}

fn parse_starts(input: &str) -> HashMap<u32, u64> {
    input
        .lines()
        .filter_map(|line| {
            let (pid, start) = line.split_once(' ')?;
            Some((pid.parse().ok()?, start.parse().ok()?))
        })
        .collect()
}

fn parse_socket(
    line: &str,
    before: &HashMap<u32, u64>,
    after: &HashMap<u32, u64>,
) -> Option<SocketEntry> {
    let mut fields = line.split_whitespace();
    let protocol = match fields.next()? {
        "tcp" => Protocol::Tcp,
        "udp" => Protocol::Udp,
        _ => return None,
    };
    let state = fields.next()?;
    fields.next()?;
    fields.next()?;
    let (local_address, local_port) = endpoint(fields.next()?)?;
    let (remote_address, remote_port) = endpoint(fields.next()?)?;
    let role = match (&protocol, state, remote_port) {
        (Protocol::Tcp, "LISTEN", _) => Role::Listening,
        (Protocol::Udp, "UNCONN", None) => Role::Bound,
        (_, _, Some(_)) => Role::Connected,
        _ => Role::Other,
    };
    let mut processes = Vec::new();
    if let Some(owners) = line.split_once("users:(").map(|(_, owners)| owners) {
        for tuple in owners.split("(\"").skip(1).take(64) {
            let Some((name, rest)) = tuple.split_once("\",pid=") else {
                continue;
            };
            let Some(pid) = rest
                .split_once(",fd=")
                .and_then(|(pid, _)| pid.parse().ok())
            else {
                continue;
            };
            if processes
                .iter()
                .any(|entry: &SocketProcess| entry.pid == pid)
            {
                continue;
            }
            let start_time_ticks = before
                .get(&pid)
                .copied()
                .filter(|start| after.get(&pid) == Some(start));
            processes.push(SocketProcess {
                pid,
                name: name.chars().take(128).collect(),
                start_time_ticks,
            });
        }
    }
    let ownership = if processes.is_empty() {
        Ownership::Unknown
    } else if processes
        .iter()
        .any(|process| process.start_time_ticks.is_none())
    {
        Ownership::Partial
    } else {
        Ownership::Visible
    };
    Some(SocketEntry {
        state: (protocol == Protocol::Tcp).then(|| state.to_owned()),
        protocol,
        local_address,
        local_port,
        remote_address,
        remote_port,
        role,
        processes,
        ownership,
    })
}

fn endpoint(value: &str) -> Option<(String, Option<u16>)> {
    let (address, port) = value.rsplit_once(':')?;
    let address = address
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(address);
    let port = if port == "*" {
        None
    } else {
        Some(port.parse().ok()?)
    };
    Some((address.to_owned(), port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires iproute2 ss on PATH"]
    fn real_loopback_socket_ownership() {
        use std::{
            net::{TcpListener, UdpSocket},
            process::{self, Command},
        };
        let tcp = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let udp = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let output = Command::new("/bin/sh")
            .args(["-c", COMMAND])
            .env("LC_ALL", "C")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let snapshot = parse(&output.stdout).unwrap();
        for (role, address) in [
            (Role::Listening, tcp.local_addr().unwrap()),
            (Role::Bound, udp.local_addr().unwrap()),
        ] {
            let socket = snapshot
                .entries
                .iter()
                .find(|entry| {
                    entry.local_address == "127.0.0.1"
                        && entry.local_port == Some(address.port())
                        && entry.role == role
                })
                .unwrap();
            assert!(
                socket
                    .processes
                    .iter()
                    .any(|owner| owner.pid == process::id() && owner.start_time_ticks.is_some())
            );
        }
    }

    #[test]
    fn distinguishes_tcp_udp_hidden_and_reused_owners() {
        let snapshot = b"time 42\nbefore\n20 123\n21 125\nsockets\n\
            tcp LISTEN 0 128 127.0.0.1:2200 0.0.0.0:* users:((\"sshd worker\",pid=20,fd=3))\n\
            udp UNCONN 0 0 [::]:53 [::]:* users:((\"dns\",pid=21,fd=4))\n\
            tcp ESTAB 0 0 [2001:db8::1]:2200 [2001:db8::2]:48250\n\
            after\n20 123\n21 367\n";
        let result = parse(snapshot).unwrap();
        assert!(result.partial);
        assert_eq!(result.entries.len(), 3);
        let listener = &result.entries[0];
        assert_eq!(listener.role, Role::Listening);
        assert_eq!(listener.ownership, Ownership::Visible);
        assert_eq!(listener.processes[0].name, "sshd worker");
        assert_eq!(listener.processes[0].start_time_ticks, Some(123));
        let udp = &result.entries[1];
        assert_eq!(udp.role, Role::Bound);
        assert_eq!(udp.state, None);
        assert_eq!(udp.ownership, Ownership::Partial);
        assert_eq!(udp.processes[0].start_time_ticks, None);
        let connected = &result.entries[2];
        assert_eq!(connected.role, Role::Connected);
        assert_eq!(connected.ownership, Ownership::Unknown);
        assert_eq!(connected.remote_address, "2001:db8::2");
        assert_eq!(connected.remote_port, Some(48250));
    }
}
