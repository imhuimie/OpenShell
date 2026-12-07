use super::*;
use crate::{DiagnosticSource, DiagnosticTarget};
use serde_json::json;

fn ping_result(address: IpAddr) -> PingResult {
    PingResult {
        source: DiagnosticSource::Local,
        sampled_at_ms: 0,
        target: DiagnosticTarget::new(&address.to_string(), 22).unwrap(),
        address: Some(address),
        status: Status::NotAttempted,
        samples_sent: None,
        samples_received: None,
        rtts_ms: vec![],
        rtt_upper_bounds_ms: vec![],
        jitter_ms: None,
        loss_percent: None,
    }
}

fn parse_ping(platform: Platform, address: &str, fixture: &str) -> PingOutput {
    let mut output = PingOutput::default();
    for line in fixture.lines() {
        output.parse(platform, address.parse().unwrap(), line);
    }
    output
}

#[cfg(unix)]
fn exit(code: u32) -> ExitStatus {
    use std::os::unix::process::ExitStatusExt;
    ExitStatus::from_raw((code as i32) << 8)
}

#[cfg(windows)]
fn exit(code: u32) -> ExitStatus {
    use std::os::windows::process::ExitStatusExt;
    ExitStatus::from_raw(code)
}

#[test]
fn argv_matches_os_and_uses_only_standard_icmp() {
    let v4 = "127.0.0.1".parse().unwrap();
    let v6 = "::1".parse().unwrap();
    assert_eq!(
        Platform::Linux.ping_invocation(v4).1,
        ["-4", "-n", "-c", "3", "-i", "1", "-W", "1"]
    );
    assert_eq!(
        Platform::MacOs.ping_invocation(v4).1,
        ["-n", "-c", "3", "-i", "1", "-W", "1000"]
    );
    assert_eq!(
        Platform::MacOs.ping_invocation(v6),
        (
            "ping6",
            ["-n", "-c", "3", "-i", "1"].map(String::from).to_vec()
        )
    );
    assert_eq!(
        Platform::Windows.ping_invocation(v4).1,
        ["/4", "/n", "3", "/w", "1000"]
    );
    assert_eq!(
        Platform::Linux.trace_invocation(v6).1,
        [
            "-6", "-I", "-n", "-m", "20", "-q", "1", "-N", "1", "-w", "1", "-z", "100"
        ]
    );
    assert_eq!(
        Platform::MacOs.trace_invocation(v4).1,
        ["-I", "-n", "-m", "20", "-q", "1", "-w", "1", "-z", "100"]
    );
    assert_eq!(
        Platform::MacOs.trace_invocation(v6),
        (
            "traceroute6",
            ["-I", "-n", "-m", "20", "-q", "1", "-w", "1"]
                .map(String::from)
                .to_vec()
        )
    );
    assert_eq!(
        Platform::Windows.trace_invocation(v6).1,
        ["/6", "/d", "/h", "20", "/w", "500"]
    );
}

#[test]
fn unix_ping_fixtures_keep_losses_and_duplicate_replies_separate() {
    let address = "127.0.0.1";
    let mut result = ping_result(address.parse().unwrap());
    let output = parse_ping(
        Platform::Linux,
        address,
        "\
64 bytes from 127.0.0.1: icmp_seq=1 ttl=64 time=0.200 ms
64 bytes from 127.0.0.1: icmp_seq=1 ttl=64 time=0.300 ms (DUP!)
64 bytes from 127.0.0.1: icmp_seq=3 ttl=64 time=0.600 ms
3 packets transmitted, 2 received, +1 duplicates, 33.3333% packet loss, time 2037ms",
    );
    output.finish(Ok(exit(0)), &mut result);
    assert_eq!(result.status, Status::Replied);
    assert_eq!(result.samples_sent, Some(3));
    assert_eq!(result.samples_received, Some(2));
    assert_eq!(result.rtts_ms, [0.2, 0.6]);
    assert!((result.jitter_ms.unwrap() - 0.4).abs() < 0.0001);
    assert!((result.loss_percent.unwrap() - 33.3333).abs() < 0.0001);

    let address = "::1";
    let output = parse_ping(
        Platform::MacOs,
        address,
        "\
16 bytes from ::1, icmp_seq=0 hlim=64 time=0.11 ms
16 bytes from ::1, icmp_seq=1 hlim=64 time=0.10 ms
3 packets transmitted, 2 packets received, 33.3% packet loss",
    );
    let mut result = ping_result(address.parse().unwrap());
    output.finish(Ok(exit(0)), &mut result);
    assert_eq!(result.status, Status::Replied);
    assert_eq!(result.rtts_ms, [0.11, 0.1]);
}

#[test]
fn ping_distinguishes_permission_network_no_response_and_command_unavailability() {
    let address = "127.0.0.1";
    for (platform, fixture, code, status) in [
        (
            Platform::Linux,
            "ping: socket: Operation not permitted",
            2,
            Status::PermissionDenied,
        ),
        (
            Platform::Linux,
            "ping: connect: Network is unreachable",
            2,
            Status::NetworkUnreachable,
        ),
        (
            Platform::Linux,
            "3 packets transmitted, 0 received, 100% packet loss, time 2040ms",
            1,
            Status::NoResponse,
        ),
        (
            Platform::MacOs,
            "3 packets transmitted, 0 packets received, 100.0% packet loss",
            2,
            Status::NoResponse,
        ),
        (
            Platform::Linux,
            "ping: invalid option -- 'W'",
            2,
            Status::Unavailable,
        ),
        (
            Platform::Windows,
            "PING: transmit failed. General failure.",
            1,
            Status::UnknownNetwork,
        ),
        (
            Platform::Windows,
            "Reply from 127.0.0.1: Destination host unreachable.\nPackets: Sent = 3, Received = 3, Lost = 0 (0% loss),",
            0,
            Status::NetworkUnreachable,
        ),
        (
            Platform::Windows,
            "unrecognized localized output",
            1,
            Status::UnknownNetwork,
        ),
    ] {
        let output = parse_ping(platform, address, fixture);
        let mut result = ping_result(address.parse().unwrap());
        output.finish(Ok(exit(code)), &mut result);
        assert_eq!(result.status, status, "{fixture}");
        if status != Status::NoResponse {
            assert_eq!(result.loss_percent, None);
        }
    }
}

#[test]
fn windows_ping_never_rounds_less_than_one_ms_to_an_exact_measurement() {
    let address = "127.0.0.1";
    let mut result = ping_result(address.parse().unwrap());
    let output = parse_ping(
        Platform::Windows,
        address,
        "\
Reply from 127.0.0.1: bytes=32 time<1ms TTL=128
Reply from 127.0.0.1: bytes=32 time=2ms TTL=128
Request timed out.
    Packets: Sent = 3, Received = 2, Lost = 1 (33% loss),",
    );
    output.finish(Ok(exit(0)), &mut result);
    let value = serde_json::to_value(result).unwrap();
    assert_eq!(value["status"], "replied");
    assert_eq!(value["rttsMs"], json!([2.0]));
    assert_eq!(value["rttUpperBoundsMs"], json!([1.0]));
    assert!(value["jitterMs"].is_null());
    assert_eq!(value["samplesReceived"], 2);
}

#[test]
fn trace_fixtures_stream_silent_hops_without_treating_them_as_terminal() {
    let target = "2001:db8::cafe".parse().unwrap();
    for platform in [Platform::Linux, Platform::MacOs] {
        let mut output = TraceOutput::default();
        assert!(
            output
                .parse(
                    platform,
                    target,
                    "traceroute to 2001:db8::cafe, 20 hops max"
                )
                .is_none()
        );
        let first = output.parse(platform, target, " 1  *").unwrap();
        let next = output
            .parse(platform, target, " 2  2001:db8::cafe  0.120 ms")
            .unwrap();
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            json!({"hop":1,"probes":[{"address":null,"rttMs":null,"rttUpperBoundMs":null}]})
        );
        assert_eq!(next.probes[0].address, Some(target));
        assert_eq!(output.status(Ok(exit(0))), Status::Reached);
        assert!(
            output
                .parse(platform, target, " 2  2001:db8::cafe  0.120 ms")
                .is_none()
        );
        assert!(output.parse(platform, target, "21  *").is_none());
    }
    let mut output = TraceOutput::default();
    let first = output
        .parse(
            Platform::Windows,
            target,
            " 1     *       *       *     Request timed out.",
        )
        .unwrap();
    assert_eq!(first.probes.len(), 3);
    let next = output
        .parse(
            Platform::Windows,
            target,
            " 2     <1 ms   2 ms    *     2001:db8::cafe",
        )
        .unwrap();
    assert_eq!(next.probes[0].rtt_upper_bound_ms, Some(1.0));
    assert_eq!(next.probes[1].rtt_ms, Some(2.0));
    assert_eq!(next.probes[2].address, None);
    assert_eq!(output.status(Ok(exit(0))), Status::Reached);
}

#[test]
fn trace_does_not_infer_reachability_from_exit_code_or_error_at_target_address() {
    let target = "192.0.2.1".parse().unwrap();
    let mut output = TraceOutput::default();
    let hop = output
        .parse(Platform::Linux, target, " 1  192.0.2.1  0.22 ms !H")
        .unwrap();
    assert_eq!(hop.probes[0].address, Some(target));
    assert_eq!(output.status(Ok(exit(0))), Status::NetworkUnreachable);
    let mut output = TraceOutput::default();
    assert_eq!(output.status(Ok(exit(0))), Status::UnknownNetwork);
    for hop in 1..=20 {
        output
            .parse(Platform::Linux, target, &format!(" {hop}  *"))
            .unwrap();
    }
    assert_eq!(output.status(Ok(exit(0))), Status::NoResponse);
}

#[tokio::test]
async fn pipe_reader_handles_unterminated_line_and_enforces_both_limits() {
    let mut lines = Lines::new(&b"one\r\ntwo"[..]);
    assert_eq!(lines.next().await.unwrap().unwrap(), b"one\r");
    assert_eq!(lines.next().await.unwrap().unwrap(), b"two");
    assert_eq!(lines.next().await.unwrap(), None);
    let oversized = vec![b'x'; MAX_LINE_BYTES + 1];
    assert_eq!(
        Lines::new(oversized.as_slice())
            .next()
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    let oversized = vec![b'\n'; MAX_PIPE_BYTES + 1];
    let mut lines = Lines::new(oversized.as_slice());
    for _ in 0..MAX_PIPE_BYTES {
        assert!(lines.next().await.unwrap().is_some());
    }
    assert!(lines.next().await.is_err());
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "requires iputils ping, traceroute and permitted loopback ICMP"]
async fn real_linux_loopback_icmp_and_trace_cancellation() {
    fn path(var: &str, program: &str) -> PathBuf {
        let path = std::env::var_os(var).map_or_else(
            || executable(Platform::Linux, program).expect("missing local system tool"),
            PathBuf::from,
        );
        assert!(path.is_absolute() && path.is_file());
        path
    }

    let platform = Platform::Linux;
    let address = IpAddr::from([127, 0, 0, 1]);
    let token = CancellationToken::new();
    let ping = path("OPENSHELL_TEST_PING", "ping");
    let trace = path("OPENSHELL_TEST_TRACEROUTE", "traceroute");
    let (_, args) = platform.ping_invocation(address);
    let mut command = tool_command(platform, ping, args, address);
    let mut result = ping_result(address);
    collect_ping(platform, address, &token, &mut command, &mut result).await;
    assert_eq!(result.status, Status::Replied);
    assert_eq!(result.samples_sent, Some(3));
    assert_eq!(result.samples_received, Some(3));
    assert_eq!(result.loss_percent, Some(0.0));
    assert_eq!(result.rtts_ms.len(), 3);

    let (_, args) = platform.trace_invocation(address);
    let command = || tool_command(platform, trace.clone(), args.clone(), address);
    for (keep_going, expected) in [(true, Status::Reached), (false, Status::Cancelled)] {
        let mut hops = Vec::new();
        let status = collect_trace(platform, address, &token, &mut command(), |hop| {
            hops.push(hop);
            keep_going
        })
        .await;
        assert_eq!(status, expected);
        assert_eq!(hops.len(), 1);
        assert_eq!(hops[0].hop, 1);
        assert_eq!(hops[0].probes[0].address, Some(address));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn process_stream_reaps_children_after_cancel_or_deadline() {
    let mut command = Command::new("/bin/sleep");
    command.arg("10");
    let token = CancellationToken::new();
    let (status, ()) = tokio::join!(
        run(&mut command, Duration::from_secs(5), &token, |_, _| true),
        async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            token.cancel();
        }
    );
    assert_eq!(status, Err(Status::Cancelled));
    assert_eq!(
        run(
            &mut command,
            Duration::from_millis(20),
            &CancellationToken::new(),
            |_, _| true
        )
        .await,
        Err(Status::Timeout)
    );

    let mut command = Command::new("/usr/bin/yes");
    command.arg("fixture");
    let mut delivered = 0;
    assert_eq!(
        run(
            &mut command,
            Duration::from_secs(2),
            &CancellationToken::new(),
            |stdout, line| {
                assert!(stdout);
                assert_eq!(line, "fixture");
                delivered += 1;
                false
            }
        )
        .await,
        Err(Status::Cancelled)
    );
    assert_eq!(delivered, 1);
}
