use openshell_monitor::{
    CpuTimes, InterfaceCounters, MAX_STDERR_BYTES, MAX_STDOUT_BYTES, MonitorErrorKind, Request,
    Response,
};

const OVERVIEW: &[u8] = b"1700000000\n100.25 0.00\n0.05 0.06 0.07 1/1 1\nMemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 20 kB\nSwapFree: 8 kB\ncpu 1 2 3 4 5 6 7 8 9000 9000\ncpu0 1 2 3 4 5 6 7 8 1 1\ncpu3 0 0 0 0 0 0 0 0\n";
const PROCESS: &[u8] = b"1700000000\n100.00 0.00\n100\n4096\nP\t12\t9000\t1001\tS\t15\t10\t5\tdemo\ta (strange) name\nF\t1\t1\n";
const INTERFACES: &[u8] = b"1700000000\n100.25 0.00\nInter-| Receive | Transmit\nface |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n eth0: 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16\n";

fn journal(value: serde_json::Value) -> Request {
    let mut parameters = value;
    parameters["type"] = "journal".into();
    serde_json::from_value(parameters).unwrap()
}

#[test]
fn wire_format_and_rejects_out_of_scope_requests() {
    let overview: Request = serde_json::from_str(r#"{"type":"overview"}"#).unwrap();
    assert_eq!(overview, Request::Overview);
    assert!(serde_json::from_str::<Request>(r#"{"type":"exec","command":"whoami"}"#).is_err());
    assert!(serde_json::from_str::<Request>(r#"{"type":"overview","command":"whoami"}"#).is_err());
    assert!(serde_json::from_str::<Request>(r#"{"type":"journal","command":"whoami"}"#).is_err());
    let processes: Request = serde_json::from_str(r#"{"type":"processes"}"#).unwrap();
    assert_eq!(processes, Request::Processes { limit: 200 });
    let result = Request::Overview.parse(OVERVIEW, b"", 0).unwrap();
    let response = serde_json::to_value(&result).unwrap();
    assert_eq!(response["type"], "overview");
    assert_eq!(response["uptime_millis"], 100_250);
    assert_eq!(response["cpu_cores"][1]["id"], 3);
    assert_eq!(
        serde_json::from_value::<Response>(response).unwrap(),
        result
    );
}

#[test]
fn root_capacity_is_optional_and_checked() {
    for (row, expected) in [
        ("", None),
        ("RootKiB: 1000 200\n", Some((1_024_000, 204_800))),
        ("RootKiB: 1000 0\n", Some((1_024_000, 0))),
        ("RootKiB: 1 2\n", None),
        ("RootKiB: 18446744073709551615 0\n", None),
        ("RootKiB: 0 0\n", None),
    ] {
        let bytes = [OVERVIEW, row.as_bytes()].concat();
        let Response::Overview(sample) = Request::Overview.parse(&bytes, b"", 0).unwrap() else {
            panic!("expected overview");
        };
        assert_eq!(
            sample
                .root_filesystem
                .map(|fs| (fs.total_bytes, fs.available_bytes)),
            expected
        );
    }
}

#[test]
fn inventory_is_opt_in_and_checks_local_mount_rows() {
    let request: Request = serde_json::from_str(r#"{"type":"inventory"}"#).unwrap();
    assert_eq!(request, Request::Inventory);
    assert!(serde_json::from_str::<Request>(r#"{"type":"inventory","mount":"/"}"#).is_err());
    assert!(!Request::Overview.command().unwrap().contains("df -lk"));
    let mut bytes = OVERVIEW.to_vec();
    bytes.extend_from_slice(
        b"RootKiB: 100 50\nOS: \"Example Linux 9\"\nKernel: 6.5-x\n\
        MountKiB: 123 3\t/\nMountKiB: 20 0\t/dev/shm\nMountKiB: 5 1\t/dev/shm\n\
        MountKiB: 12 10\t/data disk\nMountKiB: 4 6\t/invalid\nMountKiB: 1 0\trelative\n\
        MountKiB: 18446744073709551615 0\t/overflow\nMountsComplete\n",
    );
    let sample = serde_json::to_value(request.parse(&bytes, b"", 0).unwrap()).unwrap();
    assert_eq!(sample["type"], "overview");
    assert_eq!(sample["os_name"], "Example Linux 9");
    assert_eq!(sample["kernel"], "6.5-x");
    assert_eq!(
        sample["filesystems"],
        serde_json::json!([
            {"mount":"/", "total_bytes":102400, "available_bytes":51200},
            {"mount":"/dev/shm", "total_bytes":20480, "available_bytes":0},
            {"mount":"/data disk", "total_bytes":12288, "available_bytes":10240}
        ])
    );
    assert_eq!(sample["root_filesystem"]["available_bytes"], 51200);
}

#[cfg(target_os = "linux")]
#[test]
fn failed_mount_listing_preserves_root_without_reporting_partial_inventory() {
    for (exit, expected) in [(0, Some(1)), (124, None), (127, None)] {
        let program = Request::Inventory
            .command()
            .unwrap()
            .replace("timeout 2 df", "mount_probe");
        let output = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("df() {{ printf 'header\\nroot 100 30 70 30%% /\\n'; }}\nmount_probe() {{ printf 'ext4 100 70 /\\n'; if [ {exit} != 0 ]; then printf 'xfs 100 20 /data\\n'; fi; return {exit}; }}\n{program}"))
            .output().unwrap();
        let Response::Overview(sample) = Request::Inventory
            .parse(
                &output.stdout,
                &output.stderr,
                output.status.code().unwrap() as u32,
            )
            .unwrap()
        else {
            panic!("expected overview");
        };
        assert_eq!(sample.root_filesystem.unwrap().available_bytes, 70 * 1024);
        assert_eq!(sample.filesystems.map(|mounts| mounts.len()), expected);
    }
}

#[test]
fn inventory_is_bounded_and_optional() {
    for request in [Request::Overview, Request::Inventory] {
        let Response::Overview(sample) = request.parse(OVERVIEW, b"", 0).unwrap() else {
            panic!("expected overview");
        };
        assert_eq!(sample.os_name, None);
        assert_eq!(sample.kernel, None);
        assert_eq!(sample.filesystems, None);
    }
    let mut bytes = OVERVIEW.to_vec();
    bytes.extend(format!("RootKiB: 1 0\nOS: {}\nKernel: bad\tname\n", "x".repeat(257)).bytes());
    for i in 0..100 {
        bytes.extend(format!("MountKiB: 10 3\t/{i}\n").bytes());
    }
    bytes.extend_from_slice(b"MountsComplete\n");
    let Response::Overview(sample) = Request::Inventory.parse(&bytes, b"", 0).unwrap() else {
        panic!("expected overview");
    };
    assert_eq!(sample.os_name, None);
    assert_eq!(sample.kernel, None);
    assert_eq!(sample.filesystems.unwrap().len(), 64);
}

#[test]
fn overview_fields_and_cpu_difference_ignore_guest_double_count() {
    let Response::Overview(sample) = Request::Overview.parse(OVERVIEW, b"", 0).unwrap() else {
        panic!("expected overview");
    };
    assert_eq!(sample.memory.total_bytes, 102_400);
    assert_eq!(sample.memory.available_bytes, 51_200);
    assert_eq!(sample.memory.swap_total_bytes, 20_480);
    assert_eq!(sample.memory.swap_free_bytes, 8192);
    assert_eq!(sample.load.fifteen, 0.07);
    assert_eq!(sample.cpu_total.steal, 8);
    assert_eq!(
        sample
            .cpu_total
            .utilization_percent_since(&sample.cpu_total),
        None
    );
    assert_eq!(
        sample
            .cpu_total
            .utilization_percent_since(&CpuTimes::default()),
        Some(75.0)
    );
    assert_eq!(
        CpuTimes::default().utilization_percent_since(&sample.cpu_total),
        None
    );
    let current = CpuTimes {
        idle: sample.cpu_cores[0].times.idle + 2,
        user: sample.cpu_cores[0].times.user + 2,
        ..sample.cpu_cores[0].times
    };
    assert_eq!(
        current.utilization_percent_since(&sample.cpu_cores[0].times),
        Some(50.0)
    );
}

#[test]
fn parses_process_identity_and_frequency_without_assuming_page_size() {
    let request = Request::Processes { limit: 1 };
    let Response::Processes(snapshot) = request.parse(PROCESS, b"", 0).unwrap() else {
        panic!("expected processes");
    };
    assert!(snapshot.partial && snapshot.limit_reached);
    let process = &snapshot.entries[0];
    assert_eq!(process.name, "a (strange) name");
    assert_eq!(process.username.as_deref(), Some("demo"));
    assert_eq!(process.uid, 1001);
    assert_eq!(process.state, 'S');
    assert_eq!(process.start_time_ticks, 9000);
    assert_eq!(process.cpu_ticks, 25);
    assert_eq!(process.cpu_percent, Some(2.5));
    assert_eq!(process.rss_bytes, 20_480);
    let previous = openshell_monitor::Process {
        cpu_ticks: 5,
        ..process.clone()
    };
    assert_eq!(
        process.cpu_percent_since(&previous, 1000, snapshot.clock_ticks_per_second),
        Some(20.0)
    );
    let previous = openshell_monitor::Process {
        start_time_ticks: 8000,
        ..previous
    };
    assert_eq!(
        process.cpu_percent_since(&previous, 1000, snapshot.clock_ticks_per_second),
        None
    );
    let denied = b"1700000000\n100.00 0.00\n100\n4096\nF\t1\t0\n";
    assert_eq!(
        request.parse(denied, b"", 0).unwrap_err().kind,
        MonitorErrorKind::PermissionDenied
    );
}

#[test]
fn interface_fields_are_typed_and_rates_ignore_counter_reset() {
    let Response::Interfaces(sample) = Request::Interfaces.parse(INTERFACES, b"", 0).unwrap()
    else {
        panic!("expected interfaces");
    };
    let interface = &sample.interfaces[0];
    assert_eq!(interface.name, "eth0");
    assert_eq!(interface.rx.errors, 3);
    assert_eq!(interface.tx.dropped, 12);
    let previous = InterfaceCounters {
        bytes: 5,
        ..interface.tx
    };
    assert_eq!(
        interface.tx.bytes_per_second_since(&previous, 500),
        Some(8.0)
    );
    assert_eq!(interface.tx.bytes_per_second_since(&previous, 0), None);
    assert_eq!(previous.bytes_per_second_since(&interface.tx, 500), None);
}

#[test]
fn journal_parser_distinguishes_empty_partial_denied_and_no_source() {
    let request = journal(serde_json::json!({}));
    let empty = b"1700000000\n-- No entries --\n";
    let Response::Journal(snapshot) = request.parse(empty, b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert!(snapshot.entries.is_empty());
    assert!(snapshot.next_cursor.is_none());
    assert!(!snapshot.partial);
    let denied = b"No journal files were opened due to insufficient permissions.\n";
    let no_source = b"No journal files were found.\n";
    assert_eq!(
        request.parse(empty, denied, 1).unwrap_err().kind,
        MonitorErrorKind::PermissionDenied
    );
    assert_eq!(
        request.parse(empty, no_source, 0).unwrap_err().kind,
        MonitorErrorKind::NoLogSource
    );
    assert_eq!(
        request
            .parse(b"", b"\nopenshell-monitor-status:32\n", 0)
            .unwrap_err()
            .kind,
        MonitorErrorKind::NoLogSource
    );
    let rows = b"1700000000\n{\"__CURSOR\":\"s=1;i=2\",\"__REALTIME_TIMESTAMP\":\"1700000000123456\",\"PRIORITY\":\"4\",\"_SYSTEMD_UNIT\":\"demo.service\",\"MESSAGE\":[104,105,255]}\n";
    let Response::Journal(snapshot) = request.parse(rows, denied, 0).unwrap() else {
        panic!("expected journal");
    };
    assert!(snapshot.partial);
    let row = &snapshot.entries[0];
    assert_eq!(row.timestamp_unix_micros, 1_700_000_000_123_456);
    assert_eq!(row.priority, Some(4));
    assert_eq!(row.unit.as_deref(), Some("demo.service"));
    assert_eq!(row.message.as_deref(), Some("hi\u{fffd}"));
}

#[test]
fn journal_tail_and_forward_pages_keep_distinct_cursor_semantics() {
    let rows = b"1700000000\n{\"__CURSOR\":\"s=1;i=2\",\"__REALTIME_TIMESTAMP\":\"1700000000123456\",\"MESSAGE\":null}\n{\"__CURSOR\":\"s=1;i=3\",\"__REALTIME_TIMESTAMP\":\"1700000000123456\",\"MESSAGE\":\"second\"}\n";
    let tail = journal(serde_json::json!({"limit":1, "since_unix_seconds":1700000000}));
    let command = tail.command().unwrap();
    assert!(command.contains(" --reverse --lines=2"));
    assert!(command.contains(" --since=@1700000000"));
    assert!(command.contains("journalctl --no-pager --lines=0 >/dev/null"));
    let descending = b"1700000000\n{\"__CURSOR\":\"s=1;i=3\",\"__REALTIME_TIMESTAMP\":\"1700000000123456\"}\n{\"__CURSOR\":\"s=1;i=2\",\"__REALTIME_TIMESTAMP\":\"1700000000123456\"}\n";
    let Response::Journal(snapshot) = tail.parse(descending, b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert!(snapshot.limit_reached);
    assert_eq!(snapshot.next_cursor.as_deref(), Some("s=1;i=3"));
    let forward = journal(
        serde_json::json!({"limit":1, "after_cursor":"s=1;i=1", "since_unix_seconds":1700000000, "until_unix_seconds":1700000001, "unit":"demo@instance.service", "priority":4}),
    );
    let command = forward.command().unwrap();
    assert!(command.contains(" --until=@1700000001 --priority=4 --unit='demo@instance.service' --cursor='s=1;i=1' --lines=3"));
    assert!(!command.contains("--since") && !command.contains("--follow"));
    let Response::Journal(snapshot) = forward.parse(rows, b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert!(snapshot.limit_reached);
    assert_eq!(snapshot.next_cursor.as_deref(), Some("s=1;i=2"));
    assert_eq!(snapshot.entries[0].message, None);
    let next = journal(serde_json::json!({"limit":1, "after_cursor":"s=1;i=2"}));
    let Response::Journal(snapshot) = next.parse(rows, b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert_eq!(snapshot.entries.len(), 1);
    assert_eq!(snapshot.next_cursor.as_deref(), Some("s=1;i=3"));
    let Response::Journal(snapshot) = next.parse(b"1700000000\n", b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert_eq!(snapshot.next_cursor.as_deref(), Some("s=1;i=2"));
    let after_clock_regression = journal(
        serde_json::json!({"limit":1,"after_cursor":"s=1;i=1","since_unix_seconds":1700000001}),
    );
    let Response::Journal(snapshot) = after_clock_regression.parse(rows, b"", 0).unwrap() else {
        panic!("expected journal");
    };
    assert!(snapshot.entries.is_empty());
    assert!(snapshot.limit_reached);
    assert_eq!(snapshot.next_cursor.as_deref(), Some("s=1;i=2"));
}

#[test]
fn validates_filter_bounds_output_bytes_rows_and_status() {
    for filters in [
        serde_json::json!({"limit":0}),
        serde_json::json!({"limit":201}),
        serde_json::json!({"priority":8}),
        serde_json::json!({"since_unix_seconds":2,"until_unix_seconds":1}),
        serde_json::json!({"until_unix_seconds":253402300800u64}),
        serde_json::json!({"unit":"foo.service bar.service"}),
        serde_json::json!({"unit":"--file"}),
        serde_json::json!({"unit":"foo*.service"}),
        serde_json::json!({"unit":"foo'`id`"}),
        serde_json::json!({"after_cursor":"s=1;i=2;$(id)"}),
    ] {
        assert_eq!(
            journal(filters).command().unwrap_err().kind,
            MonitorErrorKind::InvalidRequest
        );
    }
    assert_eq!(
        Request::Processes { limit: 501 }
            .command()
            .unwrap_err()
            .kind,
        MonitorErrorKind::InvalidRequest
    );
    assert_eq!(
        Request::Overview
            .parse(&vec![0; MAX_STDOUT_BYTES + 1], b"", 0)
            .unwrap_err()
            .kind,
        MonitorErrorKind::OutputLimit
    );
    assert_eq!(
        Request::Overview
            .parse(b"", &vec![0; MAX_STDERR_BYTES + 1], 0)
            .unwrap_err()
            .kind,
        MonitorErrorKind::OutputLimit
    );
    assert_eq!(
        Request::Overview
            .parse(&OVERVIEW[..OVERVIEW.len() - 1], b"", 0)
            .unwrap_err()
            .kind,
        MonitorErrorKind::InvalidOutput
    );
    assert_eq!(
        Request::Overview
            .parse(
                OVERVIEW,
                b"some warning\n\nopenshell-monitor-status:127\n",
                0
            )
            .unwrap_err()
            .kind,
        MonitorErrorKind::Unavailable
    );
    let request = journal(serde_json::json!({"limit":1}));
    let too_many = b"1\n{\"__CURSOR\":\"one\",\"__REALTIME_TIMESTAMP\":\"1\"}\n{\"__CURSOR\":\"two\",\"__REALTIME_TIMESTAMP\":\"2\"}\n{\"__CURSOR\":\"three\",\"__REALTIME_TIMESTAMP\":\"3\"}\n";
    assert_eq!(
        request.parse(too_many, b"", 0).unwrap_err().kind,
        MonitorErrorKind::OutputLimit
    );
}

#[cfg(target_os = "linux")]
fn collect(request: &Request) -> Result<Response, openshell_monitor::MonitorError> {
    let command = request.command()?;
    let output = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(command)
        .output()
        .unwrap();
    request.parse(
        &output.stdout,
        &output.stderr,
        output.status.code().unwrap() as u32,
    )
}

#[cfg(target_os = "linux")]
#[test]
fn real_linux_procfs_smoke() {
    let Response::Overview(overview) = collect(&Request::Overview).unwrap() else {
        panic!("expected overview");
    };
    assert!(overview.sampled_at_unix_seconds > 0);
    assert!(!overview.cpu_cores.is_empty());
    assert!(overview.memory.total_bytes >= overview.memory.available_bytes);
    let Response::Overview(inventory) = collect(&Request::Inventory).unwrap() else {
        panic!("expected inventory overview");
    };
    assert_eq!(
        inventory.kernel.as_deref(),
        Some(
            std::fs::read_to_string("/proc/sys/kernel/osrelease")
                .unwrap()
                .trim()
        )
    );
    if let (Some(root), Some(mounts)) = (inventory.root_filesystem, inventory.filesystems) {
        assert_eq!(mounts[0].mount, "/");
        assert_eq!(mounts[0].total_bytes, root.total_bytes);
        assert_eq!(mounts[0].available_bytes, root.available_bytes);
    }
    let Response::Processes(processes) = collect(&Request::Processes { limit: 2 }).unwrap() else {
        panic!("expected processes");
    };
    assert!((1..=2).contains(&processes.entries.len()));
    assert!(processes.clock_ticks_per_second > 0);
    assert!(
        processes
            .entries
            .iter()
            .all(|process| process.pid > 0 && !process.name.is_empty())
    );
    let Response::Interfaces(interfaces) = collect(&Request::Interfaces).unwrap() else {
        panic!("expected interfaces");
    };
    assert!(
        interfaces
            .interfaces
            .iter()
            .any(|interface| interface.name == "lo")
    );
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires procps free and ps, and a process list under the sampling limit"]
fn real_linux_overview_and_processes_agree_with_procps() {
    use std::process::{self, Command};

    fn reference(tool: &str, args: &[&str]) -> String {
        let output = Command::new(tool)
            .args(args)
            .env("LC_ALL", "C")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{tool}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    let Response::Overview(overview) = collect(&Request::Overview).unwrap() else {
        panic!("expected overview");
    };
    let free = reference("free", &["--bytes"]);
    let total = |label: &str| -> u64 {
        free.lines()
            .find_map(|line| line.strip_prefix(label))
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap()
    };
    assert_eq!(overview.memory.total_bytes, total("Mem:"));
    assert_eq!(overview.memory.swap_total_bytes, total("Swap:"));

    let pid = process::id();
    let ps = reference("ps", &["-p", &pid.to_string(), "-o", "euid=,rss="]);
    let mut fields = ps
        .split_whitespace()
        .map(|value| value.parse::<u64>().unwrap());
    let expected_uid = fields.next().unwrap();
    let expected_rss_bytes = fields.next().unwrap() * 1024;
    let Response::Processes(processes) = collect(&Request::Processes { limit: 500 }).unwrap()
    else {
        panic!("expected processes");
    };
    let this = processes
        .entries
        .iter()
        .find(|entry| entry.pid == pid)
        .expect("test process must fit within the process sample");
    assert_eq!(u64::from(this.uid), expected_uid);
    assert!(this.start_time_ticks > 0);
    assert!(this.rss_bytes.abs_diff(expected_rss_bytes) <= 8 * 1024 * 1024);
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires journalctl and systemd-journal-remote"]
fn real_linux_journal_filters_and_pages_without_duplicates() {
    use std::{
        io::Write,
        path::Path,
        process::{Command, Stdio},
    };

    fn import(file: &Path, indices: std::ops::Range<u64>) {
        let remote = std::env::var_os("OPENSHELL_TEST_JOURNAL_REMOTE")
            .unwrap_or_else(|| "/usr/lib/systemd/systemd-journal-remote".into());
        let mut importer = Command::new(remote)
            .arg("--output")
            .arg(file)
            .args(["--split-mode=none", "-"])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = importer.stdin.take().unwrap();
        for index in indices {
            let timestamp = 1_700_000_000_000_000u64 + index * 1_000_000;
            let monotonic = (index + 1) * 1_000_000;
            let unit = if index % 2 == 1 {
                "example.service"
            } else {
                "other.service"
            };
            let priority = index % 3;
            writeln!(input, "__REALTIME_TIMESTAMP={timestamp}\n__MONOTONIC_TIMESTAMP={monotonic}\n_BOOT_ID=0123456789abcdef0123456789abcdef\n_MACHINE_ID=fedcba9876543210fedcba9876543210\n_HOSTNAME=openshell-fixture\n_SYSTEMD_UNIT={unit}\nPRIORITY={priority}\nMESSAGE=entry-{index}\n").unwrap();
        }
        drop(input);
        let output = importer.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn query(
        request: Request,
        files: &[&Path],
    ) -> Result<Response, openshell_monitor::MonitorError> {
        let program = request
            .command()
            .unwrap()
            .replace("journalctl --no-pager", "journalctl \"$@\" --no-pager");
        let program = program.replace(
            "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
            "PATH=/usr/sbin:/usr/bin:/sbin:/bin:$PATH",
        );
        let output = Command::new("/bin/sh")
            .arg("-c")
            .arg(program)
            .arg("openshell-journal-test")
            .args(files.iter().map(|file| {
                let mut argument = std::ffi::OsString::from("--file=");
                argument.push(file);
                argument
            }))
            .output()
            .unwrap();
        request.parse(
            &output.stdout,
            &output.stderr,
            output.status.code().unwrap() as u32,
        )
    }

    fn read(request: Request, file: &Path) -> openshell_monitor::Journal {
        let Response::Journal(data) = query(request, &[file]).unwrap() else {
            panic!("expected journal");
        };
        data
    }

    fn messages(data: &openshell_monitor::Journal) -> Vec<&str> {
        data.entries
            .iter()
            .map(|row| row.message.as_deref().unwrap())
            .collect()
    }

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("test.journal");
    import(&file, 0..8);
    let start = read(
        journal(serde_json::json!({"limit": 2, "until_unix_seconds": 1700000001})),
        &file,
    );
    assert_eq!(messages(&start), ["entry-0", "entry-1"]);
    let cursor = start.next_cursor.unwrap();
    let first = read(
        journal(serde_json::json!({"limit": 2, "after_cursor": cursor})),
        &file,
    );
    assert_eq!(messages(&first), ["entry-2", "entry-3"]);
    assert!(first.limit_reached);
    let second = read(
        journal(serde_json::json!({"limit": 2, "after_cursor": first.next_cursor})),
        &file,
    );
    assert_eq!(messages(&second), ["entry-4", "entry-5"]);
    let tail = read(
        journal(serde_json::json!({"limit": 2, "after_cursor": second.next_cursor})),
        &file,
    );
    assert_eq!(messages(&tail), ["entry-6", "entry-7"]);
    assert!(!tail.limit_reached);
    let end = read(
        journal(serde_json::json!({"limit": 2, "after_cursor": tail.next_cursor})),
        &file,
    );
    assert!(end.entries.is_empty());
    assert_eq!(end.next_cursor, tail.next_cursor);

    let filtered = read(
        journal(serde_json::json!({
            "limit": 2, "since_unix_seconds": 1700000002u64, "until_unix_seconds": 1700000007u64,
            "priority": 1, "unit": "example.service",
        })),
        &file,
    );
    assert_eq!(messages(&filtered), ["entry-3", "entry-7"]);
    assert!(filtered.entries.iter().all(|row| row.unit.as_deref() == Some("example.service") && row.priority.unwrap() <= 1));
    let empty = read(
        journal(serde_json::json!({"unit":"not-present.service"})),
        &file,
    );
    assert!(empty.entries.is_empty());
    assert!(!empty.partial);

    let newer = dir.path().join("newer.journal");
    import(&newer, 8..10);
    let Response::Journal(appended) = query(
        journal(serde_json::json!({"limit": 2, "after_cursor": end.next_cursor})),
        &[&file, &newer],
    )
    .unwrap() else {
        panic!("expected journal");
    };
    assert_eq!(messages(&appended), ["entry-8", "entry-9"]);
    assert!(!appended.limit_reached);

    use std::{fs, io::ErrorKind, os::unix::fs::PermissionsExt};
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::File::open(&file)
        .err()
        .is_some_and(|error| error.kind() == ErrorKind::PermissionDenied)
    {
        let error = query(journal(serde_json::json!({})), &[&file]).unwrap_err();
        assert_eq!(error.kind, MonitorErrorKind::PermissionDenied);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn real_linux_journal_missing_tool_smoke() {
    let has_journalctl = std::process::Command::new("/bin/sh")
        .args([
            "-c",
            "PATH=/usr/sbin:/usr/bin:/sbin:/bin; command -v journalctl >/dev/null",
        ])
        .status()
        .unwrap()
        .success();
    if !has_journalctl {
        assert_eq!(
            collect(&journal(serde_json::json!({}))).unwrap_err().kind,
            MonitorErrorKind::NoLogSource
        );
    }
}
