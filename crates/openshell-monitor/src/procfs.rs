use crate::{MonitorError, MonitorErrorKind};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, str::FromStr};

const MAX_CORES: usize = 8192;
const MAX_INTERFACES: usize = 4096;

pub(super) const OVERVIEW_COMMAND: &str = r#"date +%s &&
cat /proc/uptime /proc/loadavg &&
awk '$1 ~ /^(MemTotal|MemAvailable|SwapTotal|SwapFree):$/' /proc/meminfo &&
awk '$1 ~ /^cpu[0-9]*$/' /proc/stat &&
{ df -Pk / 2>/dev/null | awk 'NR == 2 && $NF == "/" && $(NF-4) ~ /^[0-9]+$/ && $(NF-2) ~ /^[0-9]+$/ { print "RootKiB:", $(NF-4), $(NF-2) }'; }"#;

const MAX_MOUNTS: usize = 64;

pub(super) fn inventory_command() -> String {
    const EXTRA: &str = r#" || exit "$?"
release=/etc/os-release
[ -r "$release" ] || release=/usr/lib/os-release
head -c 16384 "$release" 2>/dev/null | awk '
/^NAME=/ { name = substr($0, 6) }
/^PRETTY_NAME=/ { name = substr($0, 13); exit }
END { if (length(name) <= 256) print "OS:", name }'
awk 'NR == 1 && length <= 256 { print "Kernel:", $0; exit }' /proc/sys/kernel/osrelease 2>/dev/null
{ timeout 2 df -lk --output=fstype,size,avail,target -t tmpfs -t ext2 -t ext3 -t ext4 -t xfs -t btrfs -t zfs -t f2fs -t vfat -t exfat -t ntfs3 -t bcachefs 2>/dev/null && printf 'MountsComplete\n'; } | awk '
$0 == "MountsComplete" { print; next }
n >= __LIMIT__ || ($1 == "tmpfs" && $4 != "/dev/shm") { next }
$2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && $4 ~ /^\// && $4 != "/" {
    total = $2; avail = $3
    sub(/^[^[:space:]]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+/, "")
    if (length <= 512 && !/[[:cntrl:]]/) {
        printf "MountKiB: %s %s\t%s\n", total, avail, $0
        ++n
    }
}'
:"#;
    OVERVIEW_COMMAND.to_owned() + &EXTRA.replace("__LIMIT__", &(MAX_MOUNTS - 1).to_string())
}

pub(super) const INTERFACES_COMMAND: &str = r#"date +%s && cat /proc/uptime /proc/net/dev"#;

pub(super) fn process_command(limit: u16) -> String {
    const COMMAND: &str = r#"date +%s && cat /proc/uptime && getconf CLK_TCK && getconf PAGESIZE || exit "$?"
printf '%s\n' /proc/[0-9]* | awk -v limit=__LIMIT__ '
function stat(dir,    first, tail, line, rc, path) {
    path = dir "/stat"
    rc = getline first < path
    if (rc != 1) { close(path); return "" }
    while ((rc = getline line < path) == 1) first = first "\n" line
    close(path)
    if (rc < 0 || first !~ /^[0-9]+ \(.*\) [A-Za-z] /) return ""
    tail = first
    sub(/^.*\) /, "", tail)
    name = first
    sub(/^[0-9]+ \(/, "", name)
    sub(/\) [^)]*$/, "", name)
    gsub(/[[:cntrl:]]/, "?", name)
    return tail
}
BEGIN {
    PROCINFO["NONFATAL"] = 1
    while ((getline line < "/proc/mounts") == 1) {
        split(line, m, " ")
        if (m[2] == "/proc" && m[3] == "proc" && m[4] ~ /(^|,)hidepid=([^0,][^,]*|0[^,]+)(,|$)/) partial = 1
    }
    close("/proc/mounts")
    while ((getline line < "/etc/passwd") == 1) {
        split(line, pw, ":")
        if (pw[3] ~ /^[0-9]+$/ && !(pw[3] in users)) {
            gsub(/[[:cntrl:]]/, "?", pw[1])
            users[pw[3]] = substr(pw[1], 1, 256)
        }
    }
    close("/etc/passwd")
}
!/^\/proc\/[0-9]+$/ { next }
NR > 2000 { partial = 1; exit }
{
    pid = substr($0, 7)
    if (split(stat($0), fields, " ") < 22) { partial = 1; next }
    pname = name
    uid = ""
    path = $0 "/status"
    while ((getline line < path) == 1) {
        if (line ~ /^Uid:/) { split(line, status_fields, " "); uid = status_fields[3]; break }
    }
    close(path)
    if (uid !~ /^[0-9]+$/ || split(stat($0), check, " ") < 22 || ("t" check[20]) != ("t" fields[20])) {
        partial = 1
        next
    }
    if (++count > limit) { capped = 1; exit }
    printf "P\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", pid, fields[20], uid, fields[1], fields[12], fields[13], fields[22], users[uid], pname
}
END { printf "F\t%d\t%d\n", partial != 0, capped != 0 }'
"#;
    COMMAND.replace("__LIMIT__", &limit.to_string())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Overview {
    pub sampled_at_unix_seconds: u64,
    pub uptime_millis: u64,
    pub cpu_total: CpuTimes,
    pub cpu_cores: Vec<Core>,
    pub load: Load,
    pub memory: Memory,
    pub root_filesystem: Option<RootFilesystem>,
    pub os_name: Option<String>,
    pub kernel: Option<String>,
    pub filesystems: Option<Vec<Filesystem>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Filesystem {
    pub mount: String,
    pub total_bytes: u64,
    pub available_bytes: u64,
}

impl Filesystem {
    fn new(mount: &str, capacity: &RootFilesystem) -> Self {
        Self {
            mount: mount.to_owned(),
            total_bytes: capacity.total_bytes,
            available_bytes: capacity.available_bytes,
        }
    }
}

fn metadata(value: &str) -> Option<String> {
    let value = value.trim().trim_matches(['\'', '"']);
    (!value.is_empty() && value.len() <= 256 && !value.contains(char::is_control))
        .then(|| value.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RootFilesystem {
    pub total_bytes: u64,
    pub available_bytes: u64,
}

fn root_capacity(mut fields: std::str::SplitAsciiWhitespace<'_>) -> Option<RootFilesystem> {
    let total_bytes = fields.next()?.parse::<u64>().ok()?.checked_mul(1024)?;
    let available_bytes = fields.next()?.parse::<u64>().ok()?.checked_mul(1024)?;
    (total_bytes > 0 && available_bytes <= total_bytes && fields.next().is_none()).then_some(
        RootFilesystem {
            total_bytes,
            available_bytes,
        },
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Core {
    pub id: u32,
    pub times: CpuTimes,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CpuTimes {
    pub user: u64,
    pub nice: u64,
    pub system: u64,
    pub idle: u64,
    pub iowait: u64,
    pub irq: u64,
    pub softirq: u64,
    pub steal: u64,
}

impl CpuTimes {
    fn counters(&self) -> [u64; 8] {
        [
            self.user,
            self.nice,
            self.system,
            self.idle,
            self.iowait,
            self.irq,
            self.softirq,
            self.steal,
        ]
    }

    pub fn utilization_percent_since(&self, previous: &Self) -> Option<f64> {
        let mut total = 0u128;
        let mut idle = 0u128;
        for (index, (current, old)) in self
            .counters()
            .into_iter()
            .zip(previous.counters())
            .enumerate()
        {
            let delta = u128::from(current.checked_sub(old)?);
            total += delta;
            if index == 3 || index == 4 {
                idle += delta;
            }
        }
        (total > 0).then(|| ((total - idle) as f64) * 100.0 / (total as f64))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Load {
    pub one: f64,
    pub five: f64,
    pub fifteen: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Memory {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub swap_total_bytes: u64,
    pub swap_free_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Processes {
    pub sampled_at_unix_seconds: u64,
    pub uptime_millis: u64,
    pub clock_ticks_per_second: u64,
    pub entries: Vec<Process>,
    pub partial: bool,
    pub limit_reached: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Process {
    pub pid: u32,
    pub start_time_ticks: u64,
    pub name: String,
    pub username: Option<String>,
    pub uid: u32,
    pub state: char,
    pub cpu_ticks: u64,
    pub cpu_percent: Option<f64>,
    pub rss_bytes: u64,
}

impl Process {
    pub fn cpu_percent_since(
        &self,
        previous: &Self,
        elapsed_millis: u64,
        clock_ticks_per_second: u64,
    ) -> Option<f64> {
        if self.pid != previous.pid || self.start_time_ticks != previous.start_time_ticks {
            return None;
        }
        cpu_percent(
            self.cpu_ticks.checked_sub(previous.cpu_ticks)?,
            elapsed_millis as f64 / 1000.0,
            clock_ticks_per_second,
        )
    }
}

fn cpu_percent(ticks: u64, elapsed_seconds: f64, clock_ticks_per_second: u64) -> Option<f64> {
    (elapsed_seconds > 0.0 && clock_ticks_per_second > 0)
        .then(|| ticks as f64 * 100.0 / ((clock_ticks_per_second as f64) * elapsed_seconds))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interfaces {
    pub sampled_at_unix_seconds: u64,
    pub uptime_millis: u64,
    pub interfaces: Vec<Interface>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interface {
    pub name: String,
    pub rx: InterfaceCounters,
    pub tx: InterfaceCounters,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterfaceCounters {
    pub bytes: u64,
    pub packets: u64,
    pub errors: u64,
    pub dropped: u64,
}

impl InterfaceCounters {
    pub fn bytes_per_second_since(&self, previous: &Self, elapsed_millis: u64) -> Option<f64> {
        let bytes = self.bytes.checked_sub(previous.bytes)?;
        (elapsed_millis > 0).then(|| bytes as f64 * 1000.0 / elapsed_millis as f64)
    }
}

fn field<T: FromStr>(value: Option<&str>, reason: &str) -> Result<T, MonitorError> {
    value
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| MonitorError::invalid_output(reason))
}

fn header(lines: &mut std::str::Lines<'_>) -> Result<(u64, u64), MonitorError> {
    let sampled_at = field(lines.next(), "Missing or invalid sample time")?;
    let reason = "Missing or invalid uptime";
    let uptime = lines
        .next()
        .and_then(|line| line.split_ascii_whitespace().next())
        .ok_or_else(|| MonitorError::invalid_output(reason))?;
    let (seconds, fraction) = uptime.split_once('.').unwrap_or((uptime, ""));
    let whole_millis = field::<u64>(Some(seconds), reason)?
        .checked_mul(1000)
        .ok_or_else(|| MonitorError::invalid_output(reason))?;
    let mut fractional_millis = 0;
    if !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(MonitorError::invalid_output(reason));
    }
    for (byte, factor) in fraction.bytes().zip([100, 10, 1]) {
        fractional_millis += u64::from(byte - b'0') * factor;
    }
    let uptime_millis = whole_millis
        .checked_add(fractional_millis)
        .ok_or_else(|| MonitorError::invalid_output(reason))?;
    Ok((sampled_at, uptime_millis))
}

pub(super) fn parse_overview(stdout: &str, inventory: bool) -> Result<Overview, MonitorError> {
    let mut lines = stdout.lines();
    let (sampled_at_unix_seconds, uptime_millis) = header(&mut lines)?;
    let reason = "Missing or invalid load average";
    let mut load_values = lines.next().unwrap_or_default().split_ascii_whitespace();
    let mut next_load = || {
        let value = field::<f64>(load_values.next(), reason)?;
        if value.is_finite() && value >= 0.0 {
            Ok(value)
        } else {
            Err(MonitorError::invalid_output(reason))
        }
    };
    let load = Load {
        one: next_load()?,
        five: next_load()?,
        fifteen: next_load()?,
    };
    let mut memory_bytes = [None; 4];
    let mut root_filesystem = None;
    let mut os_name = None;
    let mut kernel = None;
    let mut filesystems = Vec::new();
    let mut mounts_complete = false;
    let mut mounts = HashSet::new();
    let mut cpu_total = None;
    let mut cpu_cores = Vec::new();
    let mut core_ids = HashSet::new();
    for line in lines {
        let mut fields = line.split_ascii_whitespace();
        let key = fields
            .next()
            .ok_or_else(|| MonitorError::invalid_output("Empty overview row"))?;
        if inventory {
            if line == "MountsComplete" {
                mounts_complete = true;
                continue;
            }
            if let Some(value) = line.strip_prefix("OS:") {
                os_name = metadata(value);
                continue;
            }
            if let Some(value) = line.strip_prefix("Kernel:") {
                kernel = metadata(value);
                continue;
            }
            if let Some(row) = line.strip_prefix("MountKiB:") {
                if let Some((counts, mount)) = row.split_once('\t')
                    && filesystems.len() < MAX_MOUNTS - 1
                    && mount.starts_with('/')
                    && mount != "/"
                    && mount.len() <= 512
                    && !mount.contains(char::is_control)
                    && let Some(capacity) = root_capacity(counts.split_ascii_whitespace())
                    && mounts.insert(mount)
                {
                    filesystems.push(Filesystem::new(mount, &capacity));
                }
                continue;
            }
        }
        if key == "RootKiB:" {
            root_filesystem = root_capacity(fields);
            continue;
        }
        let memory_index = match key {
            "MemTotal:" => Some(0),
            "MemAvailable:" => Some(1),
            "SwapTotal:" => Some(2),
            "SwapFree:" => Some(3),
            _ => None,
        };
        if let Some(index) = memory_index {
            let reason = "Invalid memory counter";
            let kib = field::<u64>(fields.next(), reason)?;
            if memory_bytes[index].is_some() || fields.next() != Some("kB") {
                return Err(MonitorError::invalid_output(reason));
            }
            memory_bytes[index] = Some(
                kib.checked_mul(1024)
                    .ok_or_else(|| MonitorError::invalid_output(reason))?,
            );
            continue;
        }
        let reason = "Invalid CPU counters";
        let suffix = key
            .strip_prefix("cpu")
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        let mut next = || field(fields.next(), reason);
        let times = CpuTimes {
            user: next()?,
            nice: next()?,
            system: next()?,
            idle: next()?,
            iowait: next()?,
            irq: next()?,
            softirq: next()?,
            steal: next()?,
        };
        if suffix.is_empty() {
            if cpu_total.replace(times).is_some() {
                return Err(MonitorError::invalid_output(reason));
            }
        } else {
            if cpu_cores.len() == MAX_CORES {
                return Err(MonitorError::output_limit());
            }
            let id = field(Some(suffix), reason)?;
            if !core_ids.insert(id) {
                return Err(MonitorError::invalid_output(reason));
            }
            cpu_cores.push(Core { id, times });
        }
    }
    let [
        Some(total_bytes),
        Some(available_bytes),
        Some(swap_total_bytes),
        Some(swap_free_bytes),
    ] = memory_bytes
    else {
        return Err(MonitorError::invalid_output(
            "Required memory counters are missing",
        ));
    };
    let Some(cpu_total) = cpu_total.filter(|_| !cpu_cores.is_empty()) else {
        return Err(MonitorError::invalid_output(
            "Required CPU counters are missing",
        ));
    };
    if mounts_complete && let Some(root) = &root_filesystem {
        filesystems.insert(0, Filesystem::new("/", root));
    }
    Ok(Overview {
        os_name,
        kernel,
        filesystems: mounts_complete.then_some(filesystems),
        sampled_at_unix_seconds,
        uptime_millis,
        cpu_total,
        cpu_cores,
        root_filesystem,
        load,
        memory: Memory {
            total_bytes,
            available_bytes,
            swap_total_bytes,
            swap_free_bytes,
        },
    })
}

pub(super) fn parse_processes(stdout: &str, limit: u16) -> Result<Processes, MonitorError> {
    let mut lines = stdout.lines();
    let (sampled_at_unix_seconds, uptime_millis) = header(&mut lines)?;
    let clock_ticks_per_second = field(lines.next(), "Missing clock tick frequency")?;
    let page_size: u64 = field(lines.next(), "Missing memory page size")?;
    if clock_ticks_per_second == 0 || page_size == 0 {
        return Err(MonitorError::invalid_output(
            "Invalid clock tick or page size scale",
        ));
    }
    let mut entries = Vec::new();
    let mut pids = HashSet::new();
    let reason = "Invalid process row";
    let (partial, limit_reached) = loop {
        let line = lines
            .next()
            .ok_or_else(|| MonitorError::invalid_output("Incomplete process snapshot"))?;
        if let Some(flags) = line.strip_prefix("F\t") {
            break match flags {
                "0\t0" => (false, false),
                "0\t1" => (false, true),
                "1\t0" => (true, false),
                "1\t1" => (true, true),
                _ => {
                    return Err(MonitorError::invalid_output(
                        "Invalid process visibility flags",
                    ));
                }
            };
        }
        if entries.len() == usize::from(limit) {
            return Err(MonitorError::output_limit());
        }
        let Some(row) = line.strip_prefix("P\t") else {
            return Err(MonitorError::invalid_output(reason));
        };
        let mut fields = row.split('\t');
        let pid = field(fields.next(), reason)?;
        let start_time_ticks = field(fields.next(), reason)?;
        let uid = field(fields.next(), reason)?;
        let state = field::<char>(fields.next(), reason)?;
        if pid == 0 || !pids.insert(pid) || !state.is_ascii_alphabetic() {
            return Err(MonitorError::invalid_output(reason));
        }
        let user_ticks = field::<u64>(fields.next(), reason)?;
        let system_ticks = field::<u64>(fields.next(), reason)?;
        let cpu_ticks = user_ticks
            .checked_add(system_ticks)
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        let rss_bytes = field::<u64>(fields.next(), reason)?
            .checked_mul(page_size)
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        let username = fields
            .next()
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        let name = fields
            .next()
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        if fields.next().is_some() {
            return Err(MonitorError::invalid_output(reason));
        }
        let age_seconds =
            uptime_millis as f64 / 1000.0 - start_time_ticks as f64 / clock_ticks_per_second as f64;
        entries.push(Process {
            pid,
            start_time_ticks,
            uid,
            state,
            cpu_ticks,
            rss_bytes,
            name: name.to_owned(),
            username: (!username.is_empty()).then(|| username.to_owned()),
            cpu_percent: cpu_percent(cpu_ticks, age_seconds, clock_ticks_per_second),
        });
    };
    if lines.next().is_some() || (limit_reached && entries.len() != usize::from(limit)) {
        return Err(MonitorError::invalid_output(
            "Invalid process snapshot footer",
        ));
    }
    if entries.is_empty() {
        let (kind, message) = if partial {
            (
                MonitorErrorKind::PermissionDenied,
                "No process rows were readable",
            )
        } else {
            (
                MonitorErrorKind::Unavailable,
                "The Linux process source is unavailable",
            )
        };
        return Err(MonitorError::new(kind, message));
    }
    Ok(Processes {
        sampled_at_unix_seconds,
        uptime_millis,
        clock_ticks_per_second,
        entries,
        partial,
        limit_reached,
    })
}

pub(super) fn parse_interfaces(stdout: &str) -> Result<Interfaces, MonitorError> {
    let mut lines = stdout.lines();
    let (sampled_at_unix_seconds, uptime_millis) = header(&mut lines)?;
    if !lines
        .next()
        .is_some_and(|line| line.contains("Receive") && line.contains("Transmit"))
        || !lines.next().is_some_and(|line| line.contains("face"))
    {
        return Err(MonitorError::invalid_output(
            "Missing network counter header",
        ));
    }
    let mut interfaces = Vec::new();
    let mut names = HashSet::new();
    for line in lines {
        if interfaces.len() == MAX_INTERFACES {
            return Err(MonitorError::output_limit());
        }
        let reason = "Invalid network interface row";
        let (name, columns) = line
            .rsplit_once(':')
            .ok_or_else(|| MonitorError::invalid_output(reason))?;
        let name = name.trim();
        if name.is_empty() || !names.insert(name) {
            return Err(MonitorError::invalid_output(reason));
        }
        let mut values = [0u64; 16];
        let mut fields = columns.split_ascii_whitespace();
        for value in &mut values {
            *value = field(fields.next(), reason)?;
        }
        if fields.next().is_some() {
            return Err(MonitorError::invalid_output(reason));
        }
        let counters = |index| InterfaceCounters {
            bytes: values[index],
            packets: values[index + 1],
            errors: values[index + 2],
            dropped: values[index + 3],
        };
        interfaces.push(Interface {
            name: name.to_owned(),
            rx: counters(0),
            tx: counters(8),
        });
    }
    Ok(Interfaces {
        sampled_at_unix_seconds,
        uptime_millis,
        interfaces,
    })
}
