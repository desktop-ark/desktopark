// ---- minimal blocking HTTPS client (server-mint call) -----------------------
// A tiny hand-rolled HTTP/1.1-over-TLS POST so we don't pull in an HTTP-client
// crate — native-tls is already a dependency (the WSS relay hop uses it), so the
// device gains no new code. Deliberately narrow: https only, one request, one
// response, `Connection: close`. TLS validation is native-tls's default (system
// roots + SNI) — this is the PUBLIC mint endpoint, not the danger-accept relay hop.

/// Parse `https://host[:port]/path` -> (host, port, path). https only; DNS-name
/// authority only (no bracketed IPv6 literal — the mint endpoint is a hostname).
fn parse_https_url(url: &str) -> Result<(String, u16, String), String> {
    let rest = url
        .strip_prefix("https://")
        .ok_or("mint URL must be https://")?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err("mint URL has no host".into());
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (
            h.to_string(),
            p.parse::<u16>().map_err(|_| "bad port in mint URL")?,
        ),
        None => (authority.to_string(), 443),
    };
    Ok((host, port, path.to_string()))
}

/// Blocking HTTPS POST of a JSON `body` with a Bearer token and any extra request
/// headers. Returns (status, body).
/// POST helper kept for the mint/release call sites; pools need GET and DELETE
/// as well, so the transport itself is method-agnostic (`https_json`).
pub(crate) fn https_post_json(
    url: &str,
    bearer: &str,
    extra_headers: &[(&str, &str)],
    body: &str,
    timeout: std::time::Duration,
) -> Result<(u16, String), String> {
    https_json("POST", url, bearer, extra_headers, body, timeout)
}

pub(crate) fn https_json(
    method: &str,
    url: &str,
    bearer: &str,
    extra_headers: &[(&str, &str)],
    body: &str,
    timeout: std::time::Duration,
) -> Result<(u16, String), String> {
    use std::io::{Read as _, Write as _};
    use std::net::ToSocketAddrs as _;
    let (host, port, path) = parse_https_url(url)?;

    // Render extra headers, stripping CR/LF from values so a config value can't
    // inject additional headers/requests.
    let extra: String = extra_headers
        .iter()
        .map(|(k, v)| {
            let v: String = v.chars().filter(|c| *c != '\r' && *c != '\n').collect();
            format!("{k}: {v}\r\n")
        })
        .collect();

    // Bound the CONNECT phase too (set_read_timeout only covers reads), so a dead
    // mint endpoint can't hang the UI thread for the OS connect timeout.
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| format!("resolve {host}: {e}"))?
        .next()
        .ok_or_else(|| format!("no address for {host}"))?;
    let tcp = std::net::TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("connect {host}:{port}: {e}"))?;
    let _ = tcp.set_read_timeout(Some(timeout));
    let _ = tcp.set_write_timeout(Some(timeout));

    let connector = native_tls::TlsConnector::new().map_err(|e| format!("tls init: {e}"))?;
    let mut stream = connector
        .connect(&host, tcp)
        .map_err(|e| format!("tls handshake: {e}"))?;

    let req = format!(
        "{method} {path} HTTP/1.1\r\n\
         Host: {host}\r\n\
         Authorization: Bearer {bearer}\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json\r\n\
         {extra}\
         Content-Length: {len}\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write request: {e}"))?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("read response: {e}"))?;

    // Split headers / body on the first CRLFCRLF.
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("malformed HTTP response (no header terminator)")?;
    let head = String::from_utf8_lossy(&raw[..sep]).to_string();
    let body_bytes = &raw[sep + 4..];

    // Status line: "HTTP/1.1 200 OK".
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or("malformed HTTP status line")?;

    let chunked = head.lines().any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    let body_str = if chunked {
        dechunk(body_bytes)?
    } else {
        String::from_utf8_lossy(body_bytes).to_string()
    };
    Ok((status, body_str))
}

/// Decode HTTP/1.1 chunked transfer-encoding into the raw body (proxies in front
/// of the mint endpoint may chunk even with `Connection: close`).
fn dechunk(mut data: &[u8]) -> Result<String, String> {
    let mut out = Vec::new();
    loop {
        let nl = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or("chunk: no size line")?;
        let size_line = std::str::from_utf8(&data[..nl]).map_err(|_| "chunk: bad size line")?;
        // A chunk size may carry a ";ext" suffix — take the hex prefix only.
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let n = usize::from_str_radix(hex, 16).map_err(|_| "chunk: bad hex size")?;
        data = &data[nl + 2..];
        if n == 0 {
            break;
        }
        if data.len() < n {
            return Err("chunk: truncated body".into());
        }
        out.extend_from_slice(&data[..n]);
        data = &data[n..];
        if data.len() >= 2 && &data[..2] == b"\r\n" {
            data = &data[2..]; // trailing CRLF after chunk data
        }
    }
    Ok(String::from_utf8_lossy(&out).to_string())
}
