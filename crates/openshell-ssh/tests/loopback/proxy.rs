use super::*;
use openshell_ssh::{Proxy, ProxyKind, SessionOptions, SetupTimeout};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::TcpStream,
};

async fn listener(kind: ProxyKind, auth: bool) -> (TcpListener, Proxy) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let proxy = Proxy {
        kind,
        host: "127.0.0.1".into(),
        port: listener.local_addr().unwrap().port(),
        username: auth.then(|| "user".into()),
        password: auth.then(|| zeroize::Zeroizing::new("pass".into())),
    };
    (listener, proxy)
}

async fn expect(stream: &mut TcpStream, expected: &[u8]) {
    let mut bytes = vec![0; expected.len()];
    stream.read_exact(&mut bytes).await.unwrap();
    assert_eq!(bytes, expected);
}

async fn tunnel(listener: &TcpListener, kind: ProxyKind, auth: bool, port: u16) -> JoinHandle<()> {
    let (mut stream, _) = listener.accept().await.unwrap();
    match kind {
        ProxyKind::Socks5 => {
            let method = if auth { 2 } else { 0 };
            expect(&mut stream, &[5, 1, method]).await;
            stream.write_all(&[5, method]).await.unwrap();
            if auth {
                expect(&mut stream, b"\x01\x04user\x04pass").await;
                stream.write_all(&[1, 0]).await.unwrap();
            }
            expect(&mut stream, b"\x05\x01\0\x03\x0etarget.invalid").await;
            expect(&mut stream, &port.to_be_bytes()).await;
            stream
                .write_all(&[5, 0, 0, 3, 1, b'x', 0, 0])
                .await
                .unwrap();
        }
        ProxyKind::Http => {
            let authorization = if auth {
                "Proxy-Authorization: Basic dXNlcjpwYXNz\r\n"
            } else {
                ""
            };
            let request = format!(
                "CONNECT target.invalid:{port} HTTP/1.1\r\nHost: target.invalid:{port}\r\n{authorization}\r\n"
            );
            expect(&mut stream, request.as_bytes()).await;
            stream
                .write_all(if auth {
                    b"HTTP/1.1 200 Connection established\r\nVia: local\r\n\r\n"
                } else {
                    b"HTTP/1.1 200\r\n\r\n"
                })
                .await
                .unwrap();
        }
    }
    let mut target = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tokio::spawn(async move {
        let _ = copy_bidirectional(&mut stream, &mut target).await;
    })
}

fn remote(server: &Server) -> Endpoint {
    Endpoint {
        host: "target.invalid".into(),
        ..server.endpoint.clone()
    }
}

fn options(proxy: Proxy) -> SessionOptions {
    SessionOptions {
        proxy: Some(proxy),
        ..Default::default()
    }
}

#[tokio::test]
async fn authenticated_proxy_preserves_target_trust_and_can_host_a_jump() {
    for kind in [ProxyKind::Socks5, ProxyKind::Http] {
        let mut target = Server::start(Shell::Echo, None).await;
        let mut root = Server::start(Shell::Jump(target.endpoint.port), None).await;
        let (listener, proxy) = listener(kind, true).await;
        let mut stages = Vec::new();
        let (result, relay) = within(async {
            tokio::join!(
                open_with_progress(
                    remote(&root),
                    password(),
                    SIZE,
                    HostTrust::Unknown,
                    options(proxy.clone()),
                    |s| stages.push(s)
                ),
                tunnel(&listener, kind, true, root.endpoint.port)
            )
        })
        .await;
        assert_eq!(
            result.err(),
            Some(Error::UnknownHost {
                fingerprint: root.fingerprint.clone()
            })
        );
        assert!(!stages.contains(&ConnectionStage::ResolveAddress));
        root.event(Event::Disconnected(0)).await;
        within(relay).await.unwrap();
        let (result, relay) = within(async {
            tokio::join!(
                open_with_progress(
                    remote(&root),
                    password(),
                    SIZE,
                    HostTrust::Known(root.fingerprint.clone()),
                    options(proxy.clone()),
                    |_| {}
                ),
                tunnel(&listener, kind, true, root.endpoint.port)
            )
        })
        .await;
        let mut parent = result.unwrap();
        root.initialized(1).await;
        output(&mut parent, b"ready").await;
        let invalid = sftp::open_via(
            remote(&target),
            password(),
            HostTrust::Unknown,
            parent.jump_host(),
            Some(proxy),
        );
        assert_eq!(within(invalid).await.err(), Some(Error::InvalidProxy));
        let mut child = through(&parent, &mut target).await;
        root.event(Event::JumpOpening).await;
        child.write(b"test").await.unwrap();
        output(&mut child, b"test!").await;
        within(child.close()).await;
        // The relay may close first, in which case russh omits the peer-close callback.
        target.event(Event::Disconnected(0)).await;
        parent.write(b"still alive").await.unwrap();
        output(&mut parent, b"still alive!").await;
        within(parent.close()).await;
        within(relay).await.unwrap();
    }
}

#[tokio::test]
async fn proxy_rejections_and_bad_packets_never_dial_target_or_echo_secrets() {
    let target = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let endpoint = Endpoint {
        host: "127.0.0.1".into(),
        port: target.local_addr().unwrap().port(),
        username: "test".into(),
    };
    let unused = tokio::net::TcpSocket::new_v4().unwrap();
    unused.bind(([127, 0, 0, 1], 0).into()).unwrap();
    let proxy = Proxy {
        kind: ProxyKind::Http,
        host: "127.0.0.1".into(),
        port: unused.local_addr().unwrap().port(),
        username: None,
        password: None,
    };
    let err = within(open_with_progress(
        endpoint.clone(),
        password(),
        SIZE,
        HostTrust::Unknown,
        options(proxy),
        |_| {},
    ))
    .await
    .err()
    .unwrap();
    assert_eq!(
        err,
        Error::ProxyConnect(std::io::ErrorKind::ConnectionRefused)
    );
    assert!(err.retryable() && err.to_string().contains("未回落直连"));
    for response in [
        b"HTTP/1.1 407 pass\r\n\r\n".to_vec(),
        b"HTTP/1.1 2000 pass\r\n\r\n".to_vec(),
        b"HTTP/2 200 pass\r\n\r\n".to_vec(),
        b"HTTP/1.1 200 pass\r\nBad header: yes\r\n\r\n".to_vec(),
        format!("HTTP/1.1 200 OK\r\nX: {}\r\n\r\n", "x".repeat(8192)).into_bytes(),
        vec![5, 0],
        vec![4, 2],
        vec![5, 255],
        vec![5, 2, 1, 1],
        vec![5, 2, 1, 0, 5, 0, 1, 1],
        vec![5, 2, 1, 0, 5, 0, 0, 3, 0],
        vec![5, 2, 1, 0, 5, 1, 0, 1],
    ] {
        let http = response.starts_with(b"HTTP");
        let (listener, proxy) = listener(
            if http {
                ProxyKind::Http
            } else {
                ProxyKind::Socks5
            },
            true,
        )
        .await;
        let server = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            if http {
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    bytes.push(stream.read_u8().await.unwrap());
                }
                stream.write_all(&response).await.unwrap();
            } else {
                expect(&mut stream, &[5, 1, 2]).await;
                stream.write_all(&response[..2]).await.unwrap();
                if response.len() > 2 {
                    expect(&mut stream, b"\x01\x04user\x04pass").await;
                    stream.write_all(&response[2..4]).await.unwrap();
                    if response.len() > 4 {
                        expect(&mut stream, &[5, 1, 0, 1, 127, 0, 0, 1]).await;
                        expect(&mut stream, &endpoint.port.to_be_bytes()).await;
                        stream.write_all(&response[4..]).await.unwrap();
                    }
                }
            }
        };
        let (result, ()) = within(async {
            tokio::join!(
                open_with_progress(
                    endpoint.clone(),
                    password(),
                    SIZE,
                    HostTrust::Unknown,
                    options(proxy),
                    |_| {}
                ),
                server
            )
        })
        .await;
        let err = result.err().unwrap();
        assert!(!format!("{err:?} {err}").contains("pass"));
        assert_eq!(
            err,
            if response.starts_with(b"HTTP/1.1 407")
                || response == [5, 255]
                || response == [5, 2, 1, 1]
            {
                Error::ProxyAuthenticationRejected
            } else {
                Error::ProxyHandshake
            }
        );
    }
    assert!(
        timeout(Duration::from_millis(50), target.accept())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn invalid_proxy_inputs_fail_before_network() {
    let (_listener, proxy) = listener(ProxyKind::Http, true).await;
    let endpoint = Endpoint {
        host: "target.invalid".into(),
        port: 22,
        username: "test".into(),
    };
    for host in [
        "evil\r\nX: y",
        "a:22",
        "[::1]",
        "a..b",
        "u@h",
        "a/b",
        "\0",
        "-host",
        &"a".repeat(64),
    ] {
        let bad = Endpoint {
            host: host.into(),
            ..endpoint.clone()
        };
        assert_eq!(
            open_with_progress(
                bad,
                password(),
                SIZE,
                HostTrust::Unknown,
                options(proxy.clone()),
                |_| panic!()
            )
            .await
            .err(),
            Some(Error::InvalidEndpoint)
        );
    }
    for bad in [
        Proxy {
            host: "TARGET.INVALID.".into(),
            port: 22,
            ..proxy.clone()
        },
        Proxy {
            password: None,
            ..proxy.clone()
        },
        Proxy {
            username: Some("a:b".into()),
            ..proxy.clone()
        },
        Proxy {
            host: "x/y".into(),
            ..proxy.clone()
        },
        Proxy {
            kind: ProxyKind::Socks5,
            username: Some("a".repeat(256)),
            ..proxy
        },
    ] {
        assert_eq!(
            open_with_progress(
                endpoint.clone(),
                password(),
                SIZE,
                HostTrust::Unknown,
                options(bad),
                |_| panic!()
            )
            .await
            .err(),
            Some(Error::InvalidProxy)
        );
    }
}

#[tokio::test]
async fn stalled_proxy_closes_on_sftp_cancel_and_ssh_deadline() {
    let (listener, proxy) = listener(ProxyKind::Http, false).await;
    let endpoint = Endpoint {
        host: "::1".into(),
        port: 22,
        username: "test".into(),
    };
    let accept = || async {
        let (mut stream, _) = listener.accept().await.unwrap();
        expect(
            &mut stream,
            b"CONNECT [::1]:22 HTTP/1.1\r\nHost: [::1]:22\r\n\r\n",
        )
        .await;
        stream
    };
    let task = tokio::spawn(sftp::open_via(
        endpoint.clone(),
        password(),
        HostTrust::Unknown,
        None,
        Some(proxy.clone()),
    ));
    let mut peer = within(accept()).await;
    task.abort();
    assert!(task.await.err().unwrap().is_cancelled());
    assert_eq!(within(peer.read(&mut [0])).await.unwrap(), 0);
    let mut opts = options(proxy);
    opts.setup_timeout = SetupTimeout::Short;
    let (result, mut peer) = timeout(Duration::from_secs(15), async {
        tokio::join!(
            open_with_progress(endpoint, password(), SIZE, HostTrust::Unknown, opts, |_| {}),
            accept()
        )
    })
    .await
    .unwrap();
    assert_eq!(result.err(), Some(Error::SetupTimeout));
    assert_eq!(within(peer.read(&mut [0])).await.unwrap(), 0);
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires the OpenSSH sftp-server executable"]
async fn real_openssh_sftp_proxy_distinguishes_targets_sharing_one_proxy() {
    let executable = std::env::var_os("OPENSHELL_TEST_SFTP_SERVER")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "/usr/lib/openssh/sftp-server".into());
    assert!(executable.is_absolute() && executable.is_file());
    let first = Server::start_with_subsystem(Shell::Echo, None, Some(executable.clone())).await;
    let second = Server::start_with_subsystem(Shell::Echo, None, Some(executable)).await;
    for kind in [ProxyKind::Socks5, ProxyKind::Http] {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().to_str().unwrap();
        let (listener, proxy) = listener(kind, false).await;
        let mut clients = Vec::new();
        let mut relays = Vec::new();
        for server in [&first, &second, &first] {
            let (result, relay) = within(async {
                tokio::join!(
                    sftp::open_via(
                        remote(server),
                        password(),
                        HostTrust::Known(server.fingerprint.clone()),
                        None,
                        Some(proxy.clone())
                    ),
                    tunnel(&listener, kind, false, server.endpoint.port)
                )
            })
            .await;
            let client = result.unwrap();
            assert!(within(client.list(path)).await.unwrap().entries.is_empty());
            clients.push(client);
            relays.push(relay);
        }
        assert!(!clients[0].same_server(&clients[1]));
        assert!(clients[0].same_server(&clients[2]));
        let mut gateway = Server::start(Shell::Jump(first.endpoint.port), None).await;
        let (result, relay) = within(async {
            tokio::join!(
                open_with_progress(
                    remote(&gateway),
                    password(),
                    SIZE,
                    HostTrust::Known(gateway.fingerprint.clone()),
                    options(proxy),
                    |_| {}
                ),
                tunnel(&listener, kind, false, gateway.endpoint.port)
            )
        })
        .await;
        let mut parent = result.unwrap();
        gateway.initialized(0).await;
        output(&mut parent, b"ready").await;
        let child = within(sftp::open_via(
            remote(&first),
            password(),
            HostTrust::Known(first.fingerprint.clone()),
            parent.jump_host(),
            None,
        ))
        .await
        .unwrap();
        gateway.event(Event::JumpOpening).await;
        assert!(child.same_server(&clients[0]));
        let bytes = b"proxy jump upload\0download";
        assert!(
            within(child.upload(
                path,
                "file",
                ".part",
                &bytes[..],
                bytes.len() as u64,
                std::future::pending(),
                |_| Ok(())
            ))
            .await
            .unwrap()
        );
        let file = within(child.open_file(folder.path().join("file").to_str().unwrap()))
            .await
            .unwrap();
        assert_eq!(
            within(child.read_chunk(&file, 0)).await.unwrap().unwrap(),
            bytes
        );
        within(child.close_file(file)).await.unwrap();
        drop(child);
        gateway.event(Event::JumpClosed).await;
        within(parent.close()).await;
        within(relay).await.unwrap();
        drop(clients);
        for relay in relays {
            within(relay).await.unwrap();
        }
    }
}
