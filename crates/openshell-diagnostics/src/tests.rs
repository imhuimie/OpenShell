use super::*;
use serde_json::json;
use tokio::net::TcpListener;

#[test]
fn accepts_only_one_canonical_host_and_port() {
    let target = DiagnosticTarget::new("EXAMPLE.COM.", 22).unwrap();
    assert_eq!(target.host(), "example.com.");
    assert_eq!(target.port(), 22);
    assert_eq!(
        DiagnosticTarget::new("[0:0:0:0:0:0:0:1]", 22)
            .unwrap()
            .host(),
        "::1"
    );
    assert_eq!(
        DiagnosticTarget::new("::ffff:127.0.0.1", 22)
            .unwrap()
            .host(),
        "127.0.0.1"
    );
    assert_eq!(
        DiagnosticTarget::new("Bücher.example", 22).unwrap().host(),
        "xn--bcher-kva.example"
    );
    for host in [
        "-c",
        "127.0.0.1 --help",
        "127.0.0.1,127.0.0.2",
        "127.0.0.0/24",
        "127.0.0.1-2",
        "https://localhost",
        "[::1]:22",
        "host:22",
        "hosts\nlocalhost",
        "host.example..",
        "..",
        "fe80::1%eth0",
        "fe80::1",
        "ff02::1",
        "224.0.0.1",
        "::ffff:224.0.0.1",
        "255.255.255.255",
        "0.0.0.0",
        "::",
        "0x7f000001",
        "127.1",
        "2130706433",
        "127.000.000.001",
        "127.0.0.1.",
    ] {
        assert!(
            DiagnosticTarget::new(host, 22).is_err(),
            "accepted {host:?}"
        );
    }
    assert!(DiagnosticTarget::new("localhost", 0).is_err());
}

#[tokio::test]
async fn dns_and_tcp_probe_only_the_configured_loopback_socket() {
    let first = ("localhost", 0)
        .to_socket_addrs()
        .unwrap()
        .map(|addr| addr.ip().to_canonical())
        .find(|ip| unicast(*ip))
        .unwrap();
    assert!(first.is_loopback());
    let listener = TcpListener::bind(SocketAddr::new(first, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let target = DiagnosticTarget::new("LOCALHOST", port).unwrap();
    let result = Diagnostics::new()
        .check(&target, &CancellationToken::new())
        .await;
    assert_eq!(result.dns.status, DiagnosticStatus::Resolved);
    assert!(result.dns.addresses.iter().all(IpAddr::is_loopback));
    assert_eq!(result.tcp.status, DiagnosticStatus::Connected);
    assert_eq!(result.tcp.address, Some(first));
    let (_, peer) = timeout(Duration::from_secs(1), listener.accept())
        .await
        .unwrap()
        .unwrap();
    assert!(peer.ip().is_loopback());
    let wire = serde_json::to_value(result).unwrap();
    assert_eq!(wire["source"], "local");
    assert!(wire["sampledAtMs"].as_u64().is_some_and(|time| time > 0));
    assert_eq!(wire["target"], json!({ "host": "localhost", "port": port }));
    assert_eq!(wire["tcp"]["address"], first.to_string());
    assert_eq!(wire["tcp"]["status"], "connected");
    assert!(wire["tcp"]["elapsedMs"].is_u64());
}

#[tokio::test]
async fn numeric_resolution_is_distinct_from_dns_and_refused_port_is_not_icmp() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let target = DiagnosticTarget::new("127.0.0.1", port).unwrap();
    let result = Diagnostics::new()
        .check(&target, &CancellationToken::new())
        .await;
    assert_eq!(result.dns.status, DiagnosticStatus::NumericAddress);
    assert_eq!(result.tcp.status, DiagnosticStatus::ConnectionRefused);
}

#[tokio::test]
async fn service_rejects_concurrent_or_repeated_work_across_clones() {
    let diagnostics = Diagnostics::new();
    let cancel = CancellationToken::new();
    let permit = diagnostics.start(Operation::Ping, &cancel).unwrap();
    let other = diagnostics.clone();
    assert!(matches!(
        other.start(Operation::Trace, &cancel),
        Err(DiagnosticStatus::Busy)
    ));
    drop(permit);
    assert!(matches!(
        other.start(Operation::Ping, &cancel),
        Err(DiagnosticStatus::RateLimited)
    ));
    assert!(other.start(Operation::Trace, &cancel).is_ok());
    cancel.cancel();
    let target = DiagnosticTarget::new("127.0.0.1", 22).unwrap();
    let result = other.check(&target, &cancel).await;
    assert_eq!(result.dns.status, DiagnosticStatus::Cancelled);
    assert_eq!(result.tcp.status, DiagnosticStatus::NotAttempted);
}
