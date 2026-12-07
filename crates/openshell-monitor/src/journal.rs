use crate::{MAX_JOURNAL_LINES, MonitorError, MonitorErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) const NO_JOURNAL_TOOL_STATUS: u32 = 32;
const EMPTY_ENTRY_NOTICE: &str = "-- No entries --";
const MAX_UNIT_LENGTH: usize = 255;
const MAX_CURSOR_LENGTH: usize = 1024;
const MAX_TIMESTAMP_SECONDS: u64 = 253_402_300_799;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Journal {
    pub sampled_at_unix_seconds: u64,
    pub entries: Vec<JournalEntry>,
    pub next_cursor: Option<String>,
    pub partial: bool,
    pub limit_reached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub cursor: String,
    pub timestamp_unix_micros: u64,
    pub priority: Option<u8>,
    pub unit: Option<String>,
    pub message: Option<String>,
}

fn valid_cursor(cursor: &str) -> bool {
    !cursor.is_empty()
        && cursor.len() <= MAX_CURSOR_LENGTH
        && cursor.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'=' | b';' | b'_' | b'-' | b'.' | b':' | b'+')
        })
}

pub(super) fn validate(
    limit: u16,
    since: Option<u64>,
    until: Option<u64>,
    priority: Option<u8>,
    unit: Option<&str>,
    cursor: Option<&str>,
) -> Result<(), MonitorError> {
    if !(1..=MAX_JOURNAL_LINES).contains(&limit) {
        return Err(MonitorError::invalid_request(
            "Journal limit must be 1 through 200",
        ));
    }
    if since
        .into_iter()
        .chain(until)
        .any(|time| time > MAX_TIMESTAMP_SECONDS)
        || since.zip(until).is_some_and(|(from, to)| from > to)
    {
        return Err(MonitorError::invalid_request("Invalid journal time range"));
    }
    if priority.is_some_and(|value| value > 7) {
        return Err(MonitorError::invalid_request(
            "Journal priority must be 0 through 7",
        ));
    }
    if unit.is_some_and(|name| {
        name.is_empty()
            || name.len() > MAX_UNIT_LENGTH
            || name.starts_with('-')
            || !name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'.' | b'@' | b'-')
            })
    }) {
        return Err(MonitorError::invalid_request("Invalid systemd unit name"));
    }
    if cursor.is_some_and(|cursor| !valid_cursor(cursor)) {
        return Err(MonitorError::invalid_request("Invalid journal cursor"));
    }
    Ok(())
}

pub(super) fn command(
    limit: u16,
    since: Option<u64>,
    until: Option<u64>,
    priority: Option<u8>,
    unit: Option<&str>,
    cursor: Option<&str>,
) -> String {
    let mut args = String::new();
    if let Some(since) = since.filter(|_| cursor.is_none()) {
        args.push_str(&format!(" --since=@{since}"));
    }
    if let Some(until) = until {
        args.push_str(&format!(" --until=@{until}"));
    }
    if let Some(priority) = priority {
        args.push_str(&format!(" --priority={priority}"));
    }
    if let Some(unit) = unit {
        args.push_str(&format!(" --unit='{unit}'"));
    }
    let count = limit + 1;
    let source = "journalctl --no-pager --output=json --output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,_SYSTEMD_USER_UNIT,UNIT,USER_UNIT";
    let query = if let Some(cursor) = cursor {
        // Older journalctl can skip the next match when an after-cursor was rotated out.
        format!("{source}{args} --cursor='{cursor}' --lines={}", count + 1)
    } else {
        format!("{source}{args} --reverse --lines={count}")
    };
    format!(
        "command -v journalctl >/dev/null 2>&1 || exit {NO_JOURNAL_TOOL_STATUS}; \
         export SYSTEMD_COLORS=0 SYSTEMD_URLIFY=0 SYSTEMD_LOG_LEVEL=info; \
         journalctl --no-pager --lines=0 >/dev/null && date +%s && {query}"
    )
}

pub(super) fn has_entries(stdout: &[u8]) -> bool {
    stdout
        .split(|&byte| byte == b'\n')
        .skip(1)
        .any(|line| line.trim_ascii_start().starts_with(b"{"))
}

pub(super) fn parse(
    stdout: &str,
    limit: u16,
    since: Option<u64>,
    after_cursor: Option<&str>,
    partial: bool,
) -> Result<Journal, MonitorError> {
    let mut lines = stdout.lines();
    let sampled_at_unix_seconds = lines
        .next()
        .and_then(|line| line.parse().ok())
        .ok_or_else(|| MonitorError::invalid_output("Missing or invalid journal sample time"))?;
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut saw_empty_notice = false;
    let row_limit = usize::from(limit) + 1 + usize::from(after_cursor.is_some());
    for (index, line) in lines.enumerate() {
        if index >= row_limit {
            return Err(MonitorError::output_limit());
        }
        if line == EMPTY_ENTRY_NOTICE && index == 0 {
            saw_empty_notice = true;
            continue;
        }
        if saw_empty_notice {
            return Err(MonitorError::invalid_output(
                "Unexpected rows after empty journal notice",
            ));
        }
        let row: Value = serde_json::from_str(line)
            .map_err(|_| MonitorError::invalid_output("Invalid journal JSON row"))?;
        let cursor = row["__CURSOR"]
            .as_str()
            .filter(|cursor| valid_cursor(cursor))
            .ok_or_else(|| MonitorError::invalid_output("Invalid journal row cursor"))?;
        if Some(cursor) == after_cursor || !seen.insert(cursor.to_owned()) {
            continue;
        }
        let timestamp_unix_micros = row["__REALTIME_TIMESTAMP"]
            .as_str()
            .and_then(|ts| ts.parse().ok())
            .ok_or_else(|| MonitorError::invalid_output("Invalid journal row timestamp"))?;
        let priority = journal_text(&row["PRIORITY"])
            .and_then(|value| value.parse::<u8>().ok())
            .filter(|&value| value <= 7);
        let unit = ["_SYSTEMD_USER_UNIT", "USER_UNIT", "UNIT", "_SYSTEMD_UNIT"]
            .into_iter()
            .find_map(|field| journal_text(&row[field]));
        let message = journal_text(&row["MESSAGE"]);
        entries.push(JournalEntry {
            cursor: cursor.to_owned(),
            timestamp_unix_micros,
            priority,
            unit,
            message,
        });
    }
    let limit_reached = entries.len() > usize::from(limit);
    entries.truncate(usize::from(limit));
    if after_cursor.is_none() {
        entries.reverse();
    }
    let next_cursor = entries
        .last()
        .map(|entry| entry.cursor.clone())
        .or_else(|| after_cursor.map(str::to_owned));
    if let Some(since) = since.filter(|_| after_cursor.is_some()) {
        // Journalctl rejects --since together with a cursor on supported older releases.
        entries.retain(|entry| entry.timestamp_unix_micros >= since * 1_000_000);
    }
    Ok(Journal {
        sampled_at_unix_seconds,
        entries,
        next_cursor,
        partial,
        limit_reached,
    })
}

fn journal_text(value: &Value) -> Option<String> {
    let mut text = match value {
        Value::String(text) => text.clone(),
        Value::Array(values) if values.iter().all(Value::is_u64) => {
            let bytes = values
                .iter()
                .map(|value| u8::try_from(value.as_u64()?).ok())
                .collect::<Option<Vec<_>>>()?;
            String::from_utf8_lossy(&bytes).into_owned()
        }
        Value::Array(values) => values.iter().find_map(Value::as_str)?.to_owned(),
        _ => return None,
    };
    if text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        text = text
            .chars()
            .map(|ch| {
                if ch.is_control() && !matches!(ch, '\n' | '\t') {
                    '\u{fffd}'
                } else {
                    ch
                }
            })
            .collect();
    }
    Some(text)
}

pub(super) fn classify_unavailable(status: u32, diagnostics: &str) -> Option<MonitorError> {
    if status == NO_JOURNAL_TOOL_STATUS || diagnostics.contains("no journal files were found") {
        Some(MonitorError::new(
            MonitorErrorKind::NoLogSource,
            "No supported system journal is available",
        ))
    } else if diagnostics.contains("unrecognized option") || diagnostics.contains("unknown option")
    {
        Some(MonitorError::new(
            MonitorErrorKind::Unavailable,
            "The installed journalctl does not support structured log sampling",
        ))
    } else {
        None
    }
}
