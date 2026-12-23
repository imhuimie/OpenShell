use std::net::IpAddr;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use zeroize::Zeroizing;

use crate::{ConnectionStage, Endpoint, Error, SocketGuard, connect_tcp};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyKind {
    Socks5,
    Http,
}

#[derive(Clone)]
pub struct Proxy {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<Zeroizing<String>>,
}

fn valid_host(host: &str) -> bool {
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }
    let name = host.strip_suffix('.').unwrap_or(host);
    name.len() <= 253
        && !name.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn same_host(a: &str, b: &str) -> bool {
    match (a.parse::<IpAddr>(), b.parse::<IpAddr>()) {
        (Ok(a), Ok(b)) => a.to_canonical() == b.to_canonical(),
        _ => a
            .trim_end_matches('.')
            .eq_ignore_ascii_case(b.trim_end_matches('.')),
    }
}

impl Proxy {
    pub(super) async fn connect(
        self,
        target: &Endpoint,
        progress: &mut impl FnMut(ConnectionStage),
    ) -> Result<(TcpStream, SocketGuard), Error> {
        if !valid_host(&target.host) {
            return Err(Error::InvalidEndpoint);
        }
        if !valid_host(&self.host)
            || self.port == 0
            || (self.port == target.port && same_host(&self.host, &target.host))
        {
            return Err(Error::InvalidProxy);
        }
        let credentials = match (self.username.as_deref(), self.password.as_deref()) {
            (None, None) => None,
            (Some(user), Some(pass))
                if [user, pass.as_str()].iter().all(|value| {
                    (1..=255).contains(&value.len()) && !value.contains(char::is_control)
                }) && !(self.kind == ProxyKind::Http && user.contains(':')) =>
            {
                Some((user, pass.as_str()))
            }
            _ => return Err(Error::InvalidProxy),
        };
        let (mut stream, guard) =
            connect_tcp(&self.host, self.port, progress)
                .await
                .map_err(|error| match error {
                    Error::Connect(kind) => Error::ProxyConnect(kind),
                    other => other,
                })?;
        match self.kind {
            ProxyKind::Socks5 => socks5(&mut stream, target, credentials).await?,
            ProxyKind::Http => http(&mut stream, target, credentials).await?,
        }
        Ok((stream, guard))
    }
}

fn handshake_error(_: std::io::Error) -> Error {
    Error::ProxyHandshake
}

async fn socks5(
    stream: &mut TcpStream,
    target: &Endpoint,
    credentials: Option<(&str, &str)>,
) -> Result<(), Error> {
    let method = if credentials.is_some() { 2 } else { 0 };
    stream
        .write_all(&[5, 1, method])
        .await
        .map_err(handshake_error)?;
    let mut reply = [0; 2];
    stream
        .read_exact(&mut reply)
        .await
        .map_err(handshake_error)?;
    if reply == [5, 255] {
        return Err(Error::ProxyAuthenticationRejected);
    }
    if reply != [5, method] {
        return Err(Error::ProxyHandshake);
    }
    if let Some((user, pass)) = credentials {
        let mut auth = Zeroizing::new(Vec::with_capacity(3 + user.len() + pass.len()));
        auth.extend([1, user.len() as u8]);
        auth.extend_from_slice(user.as_bytes());
        auth.push(pass.len() as u8);
        auth.extend_from_slice(pass.as_bytes());
        stream.write_all(&auth).await.map_err(handshake_error)?;
        drop(auth);
        stream
            .read_exact(&mut reply)
            .await
            .map_err(handshake_error)?;
        if reply[0] != 1 {
            return Err(Error::ProxyHandshake);
        }
        if reply[1] != 0 {
            return Err(Error::ProxyAuthenticationRejected);
        }
    }
    let mut request = vec![5, 1, 0];
    match target.host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            request.push(1);
            request.extend(ip.octets());
        }
        Ok(IpAddr::V6(ip)) => {
            request.push(4);
            request.extend(ip.octets());
        }
        Err(_) => {
            request.extend([3, target.host.len() as u8]);
            request.extend_from_slice(target.host.as_bytes());
        }
    }
    request.extend(target.port.to_be_bytes());
    stream.write_all(&request).await.map_err(handshake_error)?;
    let mut header = [0; 4];
    stream
        .read_exact(&mut header)
        .await
        .map_err(handshake_error)?;
    let len = match header {
        [5, 0, 0, 1] => 4,
        [5, 0, 0, 4] => 16,
        [5, 0, 0, 3] => match stream.read_u8().await.map_err(handshake_error)? {
            0 => return Err(Error::ProxyHandshake),
            n => usize::from(n),
        },
        _ => return Err(Error::ProxyHandshake),
    };
    stream
        .read_exact(&mut [0; 257][..len + 2])
        .await
        .map_err(handshake_error)?;
    Ok(())
}

async fn http(
    stream: &mut TcpStream,
    target: &Endpoint,
    credentials: Option<(&str, &str)>,
) -> Result<(), Error> {
    let authority = if target.host.contains(':') {
        format!("[{}]:{}", target.host, target.port)
    } else {
        format!("{}:{}", target.host, target.port)
    };
    let mut request = Zeroizing::new(format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n"
    ));
    if let Some((user, pass)) = credentials {
        let mut raw = Zeroizing::new(String::with_capacity(user.len() + pass.len() + 1));
        raw.push_str(user);
        raw.push(':');
        raw.push_str(pass);
        let token = Zeroizing::new(STANDARD.encode(raw.as_bytes()));
        request.push_str("Proxy-Authorization: Basic ");
        request.reserve(token.len() + 4);
        request.push_str(&token);
        request.push_str("\r\n");
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(handshake_error)?;
    drop(request);
    // The proxy can send the SSH banner in the same packet as the final CRLF.
    let mut response = Zeroizing::new(Vec::with_capacity(8192));
    while response.len() < 8192 {
        response.push(stream.read_u8().await.map_err(handshake_error)?);
        if let Some(head) = response.strip_suffix(b"\r\n\r\n") {
            return check_response(head);
        }
    }
    Err(Error::ProxyHandshake)
}

fn check_response(head: &[u8]) -> Result<(), Error> {
    let text = std::str::from_utf8(head).map_err(|_| Error::ProxyHandshake)?;
    let mut lines = text.split("\r\n");
    let status = lines.next().ok_or(Error::ProxyHandshake)?;
    let mut fields = status.splitn(3, ' ');
    let version = fields.next();
    let code = fields.next().ok_or(Error::ProxyHandshake)?;
    let valid_text = |s: &str| !s.chars().any(|c| c.is_control() && c != '\t');
    if !matches!(version, Some("HTTP/1.1" | "HTTP/1.0"))
        || code.len() != 3
        || !code.bytes().all(|b| b.is_ascii_digit())
        || !valid_text(fields.next().unwrap_or_default())
    {
        return Err(Error::ProxyHandshake);
    }
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(Error::ProxyHandshake)?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
            || !valid_text(value)
        {
            return Err(Error::ProxyHandshake);
        }
    }
    match code {
        "407" => Err(Error::ProxyAuthenticationRejected),
        _ if code.starts_with('2') => Ok(()),
        _ => Err(Error::ProxyHandshake),
    }
}
