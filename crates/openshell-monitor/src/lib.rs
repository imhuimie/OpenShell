mod journal;
mod procfs;
mod sockets;

pub use journal::{Journal, JournalEntry};
pub use procfs::{
    Core, CpuTimes, Filesystem, Interface, InterfaceCounters, Interfaces, Load, Memory, Overview,
    Process, Processes, RootFilesystem,
};
use serde::{Deserialize, Serialize};
pub use sockets::*;
use std::{error::Error, fmt};

pub const MAX_STDOUT_BYTES: usize = 512 * 1024;
pub const MAX_STDERR_BYTES: usize = 16 * 1024;
pub const MAX_PROCESS_LINES: u16 = 500;
pub const MAX_JOURNAL_LINES: u16 = 200;
const STATUS_MARKER: &str = "openshell-monitor-status:";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    #[serde(deserialize_with = "deserialize_no_fields")]
    Overview,
    #[serde(deserialize_with = "deserialize_no_fields")]
    Inventory,
    Processes {
        #[serde(default = "default_process_limit")]
        limit: u16,
    },
    #[serde(deserialize_with = "deserialize_no_fields")]
    Interfaces,
    #[serde(deserialize_with = "deserialize_no_fields")]
    Sockets,
    Journal {
        #[serde(default = "default_journal_limit")]
        limit: u16,
        since_unix_seconds: Option<u64>,
        until_unix_seconds: Option<u64>,
        priority: Option<u8>,
        unit: Option<String>,
        after_cursor: Option<String>,
    },
}

fn deserialize_no_fields<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<(), D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Empty {}

    Empty::deserialize(deserializer).map(|_| ())
}

const fn default_process_limit() -> u16 {
    200
}

const fn default_journal_limit() -> u16 {
    100
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Overview(Overview),
    Processes(Processes),
    Interfaces(Interfaces),
    Sockets(Sockets),
    Journal(Journal),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonitorErrorKind {
    InvalidRequest,
    Unavailable,
    PermissionDenied,
    NoLogSource,
    OutputLimit,
    InvalidOutput,
    CommandFailed,
    Timeout,
    Cancelled,
    Disconnected,
    Busy,
    RemoteRejected,
    Transport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MonitorError {
    pub kind: MonitorErrorKind,
    pub message: String,
}

impl MonitorError {
    pub fn new(kind: MonitorErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub(crate) fn invalid_request(message: &str) -> Self {
        Self::new(MonitorErrorKind::InvalidRequest, message)
    }

    pub(crate) fn invalid_output(message: &str) -> Self {
        Self::new(MonitorErrorKind::InvalidOutput, message)
    }

    pub(crate) fn output_limit() -> Self {
        Self::new(
            MonitorErrorKind::OutputLimit,
            "Monitor output exceeded its limit",
        )
    }
}

impl fmt::Display for MonitorError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl Error for MonitorError {}

impl Request {
    fn validate(&self) -> Result<(), MonitorError> {
        match self {
            Self::Processes { limit } if !(1..=MAX_PROCESS_LINES).contains(limit) => Err(
                MonitorError::invalid_request("Process limit must be 1 through 500"),
            ),
            Self::Journal {
                limit,
                since_unix_seconds,
                until_unix_seconds,
                priority,
                unit,
                after_cursor,
            } => journal::validate(
                *limit,
                *since_unix_seconds,
                *until_unix_seconds,
                *priority,
                unit.as_deref(),
                after_cursor.as_deref(),
            ),
            _ => Ok(()),
        }
    }

    pub fn command(&self) -> Result<String, MonitorError> {
        self.validate()?;
        let command = match self {
            Self::Overview => procfs::OVERVIEW_COMMAND.to_owned(),
            Self::Inventory => procfs::inventory_command(),
            Self::Processes { limit } => procfs::process_command(*limit),
            Self::Interfaces => procfs::INTERFACES_COMMAND.to_owned(),
            Self::Sockets => sockets::COMMAND.to_owned(),
            Self::Journal {
                limit,
                since_unix_seconds,
                until_unix_seconds,
                priority,
                unit,
                after_cursor,
            } => journal::command(
                *limit,
                *since_unix_seconds,
                *until_unix_seconds,
                *priority,
                unit.as_deref(),
                after_cursor.as_deref(),
            ),
        };
        // Keep the collector status across a POSIX shell pipe without a remote temporary file.
        Ok(format!(
            "export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin; \
             {{ (\n{command}\n); printf '\\n{STATUS_MARKER}%s\\n' \"$?\" >&2; }} | head -c {}",
            MAX_STDOUT_BYTES + 1,
        ))
    }

    pub fn parse(
        &self,
        stdout: &[u8],
        stderr: &[u8],
        status: u32,
    ) -> Result<Response, MonitorError> {
        self.validate()?;
        if stdout.len() > MAX_STDOUT_BYTES || stderr.len() > MAX_STDERR_BYTES {
            return Err(MonitorError::output_limit());
        }
        let stderr = String::from_utf8_lossy(stderr);
        let (diagnostics, collector_status) = stderr
            .trim_end_matches('\n')
            .rsplit_once(&format!("\n{STATUS_MARKER}"))
            .map_or((stderr.as_ref(), None), |(diagnostics, code)| {
                (diagnostics, code.parse::<u32>().ok())
            });
        let status = if status == 0 {
            collector_status.unwrap_or(0)
        } else {
            status
        };
        let diagnostics = diagnostics.to_ascii_lowercase();
        let denied = diagnostics.contains("permission denied")
            || diagnostics.contains("access denied")
            || diagnostics.contains("not permitted");
        if let Self::Journal {
            limit,
            since_unix_seconds,
            after_cursor,
            ..
        } = self
        {
            let has_rows = journal::has_entries(stdout);
            let inaccessible = diagnostics.contains("not seeing messages")
                || diagnostics
                    .contains("no journal files were opened due to insufficient permissions");
            let partial = denied
                || inaccessible
                || diagnostics.contains("ignoring file")
                || diagnostics.contains("ignored journal files");
            if (denied || inaccessible) && !has_rows {
                return Err(MonitorError::new(
                    MonitorErrorKind::PermissionDenied,
                    "The SSH account cannot read the requested journal",
                ));
            }
            if let Some(error) = journal::classify_unavailable(status, &diagnostics) {
                return Err(error);
            }
            if status != 0 {
                return Err(command_error(status, denied, &diagnostics));
            }
            let stdout = complete_text(stdout)?;
            return journal::parse(
                stdout,
                *limit,
                *since_unix_seconds,
                after_cursor.as_deref(),
                partial,
            )
            .map(Response::Journal);
        }
        if status != 0 {
            return Err(command_error(status, denied, &diagnostics));
        }
        if matches!(self, Self::Sockets) {
            check_complete(stdout)?;
            return sockets::parse(stdout).map(Response::Sockets);
        }
        let stdout = complete_text(stdout)?;
        match self {
            Self::Overview | Self::Inventory => {
                procfs::parse_overview(stdout, matches!(self, Self::Inventory))
                    .map(Response::Overview)
            }
            Self::Processes { limit } => {
                procfs::parse_processes(stdout, *limit).map(Response::Processes)
            }
            Self::Interfaces => procfs::parse_interfaces(stdout).map(Response::Interfaces),
            Self::Sockets | Self::Journal { .. } => unreachable!(),
        }
    }
}

fn check_complete(stdout: &[u8]) -> Result<(), MonitorError> {
    if !stdout.is_empty() && stdout.last() != Some(&b'\n') {
        return Err(MonitorError::invalid_output("Incomplete monitor output"));
    }
    Ok(())
}

fn complete_text(stdout: &[u8]) -> Result<&str, MonitorError> {
    check_complete(stdout)?;
    std::str::from_utf8(stdout)
        .map_err(|_| MonitorError::invalid_output("Monitor output is not UTF-8"))
}

fn command_error(status: u32, denied: bool, diagnostics: &str) -> MonitorError {
    let (kind, message) = if denied || status == 126 {
        (
            MonitorErrorKind::PermissionDenied,
            "The SSH account cannot read this monitor source",
        )
    } else if status == 127 || diagnostics.contains("no such file or directory") {
        (
            MonitorErrorKind::Unavailable,
            "A required Linux monitor source or tool is unavailable",
        )
    } else {
        return MonitorError::new(
            MonitorErrorKind::CommandFailed,
            format!("Monitor command exited with status {status}"),
        );
    };
    MonitorError::new(kind, message)
}
