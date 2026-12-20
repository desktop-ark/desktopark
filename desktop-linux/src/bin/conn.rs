// ============================================================================
// DesktopArk standalone RDP connector (`conn`).
//
// One binary doing the whole chain — the standalone twin of the (benched)
// Tauri app's `rdp.rs::run_bridge`:
//   1. obtain the relay token. PREFERRED: the SERVER mints it and hands it to us
//      via TUNNEL_TOKEN, so the device holds NO HMAC secret (UMS/IGEL builds).
//      DEV-ONLY fallback: DESKTOPARK_DEV_SELF_MINT=1 signs the token on-device
//      with mint() (HS256 JWS from TUNNEL_HMAC_SECRET) — the only path that reads
//      the secret; used by the local dev testbed + the QUIC A/B, never shipped.
//   2. build the relay URL with ?token=<token>.
//   3. bind a local TCP listener on 127.0.0.1:0.
//   4. on first connect, bridge() pumps bytes TCP <-> WSS (binary frames).
//   5. launch sdl-freerdp /v:127.0.0.1:<port> ... — it thinks it's talking to a
//      local RDP server; it's actually the DMZ tunnel.
//
// GPU-box change vs the old no-GPU server: SDL_RENDER_DRIVER is now an OPTIONAL
// pass-through. Unset => SDL auto-selects the hardware renderer (gpu / opengles2
// / vulkan). Set it explicitly (e.g. =software) only to A/B against the old box.
//
// Logging: both conn's own lines AND sdl-freerdp's stdout/stderr are written to
// CONN_LOG (default /tmp/desktopark-conn.log) so the run can be inspected
// without copy-pasting from a headless/SSH GUI box. Still echoed to the terminal.
//
// Transport A/B: setting QUIC_RELAY_ADDR=<host:port> routes the relay hop over
// QUIC to an experimental QUIC relay (not in this repo) instead of WSS to dmz-relay — same token, same buffers,
// same process structure, so any measured difference is the transport. Options:
//   QUIC_CERT_FINGERPRINT  pin the relay's cert (sha256 hex, printed by the
//                          relay at startup); unset = accept any (like the WSS
//                          path's danger_accept_invalid_certs)
//   QUIC_SERVER_NAME       SNI override; defaults to the host part of the addr
// ============================================================================

use std::env;
use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::net::SocketAddr;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{connect_async_tls_with_config, tungstenite::protocol::Message, Connector};
use uuid::Uuid;

/// Bigger buffer than run_bridge (64K) — RDP/RFX framebuffer bursts are large.
const BRIDGE_BUFFER_BYTES: usize = 128 * 1024;
/// Hard cap on the size of a single uplink WS message (WSS path only).
///
/// A loopback read can return up to BRIDGE_BUFFER_BYTES, and we used to ship
/// whatever came back as ONE binary message. coder/websocket (the relay)
/// buffers a whole message before handing it to its pump, so it defaults to a
/// 32 KiB per-message read limit and closes the connection on anything larger.
/// Keystrokes and mouse moves never came close; a camera keyframe arriving as
/// one ~40 KB read did, and killed the session mid-RDP. Updated relays now
/// raise that limit, but chunking here means a field device (IGEL) also
/// survives an un-updated one. Cost is negligible — uplink is tiny apart from
/// camera. QUIC is a stream, not messages, so its pump is unaffected.
const WS_MAX_UP_CHUNK_BYTES: usize = 32 * 1024;
/// Short-lived, single-use token (relay enforces the jti nonce).
const TOKEN_TTL_SECS: u64 = 60;
/// How long to wait for sdl-freerdp to dial the loopback before giving up.
///
/// The listener sits on an ALREADY-AUTHORIZED tunnel — whoever connects first
/// gets it — so it must not stay open indefinitely. Matches desktop-windows'
/// ACCEPT_TIMEOUT_SECS, and lines up with TOKEN_TTL_SECS: past this point the
/// token has expired anyway, so nothing is lost by closing the door.
const ACCEPT_TIMEOUT_SECS: u64 = 60;

/// JWS payload — field names/types must match dmz-relay/auth.go `rawClaims`.
#[derive(Serialize)]
struct RawClaims {
    sub: String,
    jti: String,
    wsp: String,
    #[serde(rename = "desktopId")]
    desktop_id: String,
    #[serde(rename = "desktopName")]
    desktop_name: String,
    host: String,
    port: u16,
    iat: u64,
    exp: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Write a line to stderr (still visible on the terminal) AND the shared log
/// file, so there's a single artifact to inspect when running headless/SSH.
fn logln(log: &Arc<Mutex<File>>, line: &str) {
    eprintln!("{line}");
    if let Ok(mut f) = log.lock() {
        let _ = writeln!(f, "{line}");
        let _ = f.flush();
    }
}

/// Mint an HS256 JWS the relay will accept. Key = raw bytes of the shared
/// secret (dmz-relay/main.go: `HMACSecret: []byte(hmac)`). Same claims as the
/// Windows launcher's tunnel.rs.
///
/// DEV PATH ONLY — prod/UMS uses a server-minted TUNNEL_TOKEN. The target is a
/// literal IP; GUID/vmId identity targets were removed (nothing minted them).
fn mint(secret: &str, host: &str, port: u16) -> Result<String, String> {
    let now = now_secs();
    let claims = RawClaims {
        sub: "test@desktopark".to_string(),
        jti: Uuid::new_v4().to_string(),
        wsp: "test".to_string(),
        desktop_id: format!("direct-{}", &Uuid::new_v4().simple().to_string()[..8]),
        desktop_name: host.to_string(),
        host: host.to_string(),
        port,
        iat: now,
        exp: now + TOKEN_TTL_SECS,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| format!("jwt encode failed: {e}"))
}

/// Pump bytes between the local TCP (sdl-freerdp) and the relay WSS, both
/// directions, as binary frames — mirrors dmz-relay's runRawPump.
async fn bridge(tcp: TcpStream, ws_url: String) -> Result<(), String> {
    let tls = native_tls::TlsConnector::builder()
        // Inner RDP TLS is end-to-end to the target; this only covers the outer
        // relay hop (often a self-signed/nginx cert). TODO: pin in production.
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("tls connector build: {e}"))?;

    // disable_nagle = true => set_nodelay(true) on the outbound WSS TCP socket.
    // RDP input (e.g. mouse moves while dragging) is a stream of tiny PDUs; with
    // Nagle on they batch into ~40ms Nagle/delayed-ACK stalls on this WAN hop.
    // The loopback socket already sets nodelay; this is the hop that matters.
    let (ws, _resp) =
        connect_async_tls_with_config(ws_url.as_str(), None, true, Some(Connector::NativeTls(tls)))
            .await
            .map_err(|e| format!("wss connect: {e}"))?;

    let (mut ws_sink, mut ws_rx) = ws.split();
    let (mut tcp_read, mut tcp_write) = tcp.into_split();

    // TCP -> WS
    let up = async move {
        let mut buf = vec![0u8; BRIDGE_BUFFER_BYTES];
        'pump: loop {
            match tcp_read.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    // One read can exceed the relay's per-message limit, so a
                    // big read becomes several messages. The tunnel is a raw
                    // byte pipe — message boundaries carry no meaning, so
                    // splitting is invisible to RDP.
                    for chunk in buf[..n].chunks(WS_MAX_UP_CHUNK_BYTES) {
                        if ws_sink
                            .send(Message::Binary(chunk.to_vec().into()))
                            .await
                            .is_err()
                        {
                            break 'pump;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let _ = ws_sink.close().await;
    };

    // WS -> TCP
    let down = async move {
        while let Some(msg) = ws_rx.next().await {
            match msg {
                Ok(Message::Binary(data)) => {
                    if tcp_write.write_all(&data[..]).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) => break,
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        let _ = tcp_write.shutdown().await;
    };

    tokio::pin!(up);
    tokio::pin!(down);
    tokio::select! {
        _ = &mut up => {},
        _ = &mut down => {},
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// QUIC transport (experimental A/B vs WSS; the QUIC relay server is not in this repo). Selected by QUIC_RELAY_ADDR.
// ---------------------------------------------------------------------------

/// ALPN — must match the QUIC relay's tunnel ALPN exactly.
const QUIC_ALPN: &[u8] = b"desktopark-rdp-tunnel/1";

/// Cert verifier for the relay hop: pins the relay's self-signed cert by
/// SHA-256 fingerprint when QUIC_CERT_FINGERPRINT is set, else accepts any —
/// the same posture as the WSS path's danger_accept_invalid_certs (the inner
/// RDP TLS is still end-to-end to the target either way).
#[derive(Debug)]
struct RelayCertVerifier {
    pin: Option<[u8; 32]>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for RelayCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        if let Some(pin) = &self.pin {
            let got: [u8; 32] = Sha256::digest(end_entity.as_ref()).into();
            if &got != pin {
                return Err(rustls::Error::General(format!(
                    "relay cert fingerprint mismatch (got {})",
                    hex_encode(&got)
                )));
            }
        }
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn hex_encode(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Parse a SHA-256 fingerprint: 64 hex chars; colons/spaces tolerated so
/// `openssl x509 -fingerprint -sha256` output pastes cleanly.
fn parse_fingerprint(s: &str) -> Result<[u8; 32], String> {
    let hex: String = s.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if hex.len() != 64 {
        return Err(format!(
            "QUIC_CERT_FINGERPRINT must be 64 hex chars (sha256 of the cert DER), got {}",
            hex.len()
        ));
    }
    let mut out = [0u8; 32];
    for (i, chunk) in hex.as_bytes().chunks(2).enumerate() {
        let pair = std::str::from_utf8(chunk).expect("filtered ascii");
        out[i] = u8::from_str_radix(pair, 16).map_err(|e| format!("bad hex: {e}"))?;
    }
    Ok(out)
}

/// Pump bytes between the local TCP (sdl-freerdp) and the QUIC relay — the
/// QUIC twin of bridge(). One bidi stream: newline-JSON hello/ack handshake
/// (token in-band, not in a URL), then raw RDP bytes both ways. Same 128K
/// buffers as the WSS path so the A/B measures the transport, not the plumbing.
async fn bridge_quic(
    tcp: TcpStream,
    relay_addr: String,
    token: String,
    log: Arc<Mutex<File>>,
) -> Result<(), String> {
    let pin = match env::var("QUIC_CERT_FINGERPRINT") {
        Ok(s) => Some(parse_fingerprint(&s)?),
        Err(_) => None,
    };
    if pin.is_none() {
        logln(
            &log,
            "[conn] WARNING: QUIC_CERT_FINGERPRINT unset — accepting any relay cert",
        );
    }

    let server_addr: SocketAddr = tokio::net::lookup_host(&relay_addr)
        .await
        .map_err(|e| format!("resolve {relay_addr}: {e}"))?
        .next()
        .ok_or_else(|| format!("no address for {relay_addr}"))?;
    // SNI: host part of the addr unless overridden. Not actually checked by
    // the pin/accept-any verifier above, but quinn requires a name.
    let server_name = env::var("QUIC_SERVER_NAME").unwrap_or_else(|_| {
        relay_addr
            .rsplit_once(':')
            .map(|(h, _)| h.trim_start_matches('[').trim_end_matches(']').to_string())
            .unwrap_or_else(|| relay_addr.clone())
    });

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13]) // QUIC is TLS 1.3 only
        .map_err(|e| format!("tls versions: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(RelayCertVerifier { pin, provider }))
        .with_no_client_auth();
    tls.alpn_protocols = vec![QUIC_ALPN.to_vec()];

    let quic_tls = quinn::crypto::rustls::QuicClientConfig::try_from(tls)
        .map_err(|e| format!("quic tls config: {e}"))?;
    let mut client_cfg = quinn::ClientConfig::new(Arc::new(quic_tls));
    let mut transport = quinn::TransportConfig::default();
    // Keep the NAT/firewall UDP binding warm; the relay pings at 20s too.
    transport.keep_alive_interval(Some(Duration::from_secs(15)));
    transport.max_idle_timeout(Some(
        quinn::IdleTimeout::try_from(Duration::from_secs(90)).expect("static idle timeout"),
    ));
    client_cfg.transport_config(Arc::new(transport));

    let mut endpoint = quinn::Endpoint::client("0.0.0.0:0".parse().expect("static addr"))
        .map_err(|e| format!("quic endpoint: {e}"))?;
    endpoint.set_default_client_config(client_cfg);

    let conn = endpoint
        .connect(server_addr, &server_name)
        .map_err(|e| format!("quic connect setup: {e}"))?
        .await
        .map_err(|e| format!("quic connect: {e}"))?;
    logln(
        &log,
        &format!(
            "[conn] QUIC connected to {server_addr} (initial rtt {:?})",
            conn.stats().path.rtt
        ),
    );

    let (mut send, mut recv) = conn
        .open_bi()
        .await
        .map_err(|e| format!("quic open_bi: {e}"))?;

    // Hello — serde_json so the token is properly escaped/framed.
    let hello = format!("{}\n", serde_json::json!({ "token": token }));
    send.write_all(hello.as_bytes())
        .await
        .map_err(|e| format!("hello write: {e}"))?;

    // Ack: one JSON line, read byte-at-a-time so nothing past the newline is
    // ever buffered away from the pump.
    let mut ack_line = Vec::with_capacity(64);
    let mut one = [0u8; 1];
    loop {
        recv.read_exact(&mut one)
            .await
            .map_err(|e| format!("ack read: {e}"))?;
        if one[0] == b'\n' {
            break;
        }
        ack_line.push(one[0]);
        if ack_line.len() > 4096 {
            return Err("ack too long".into());
        }
    }
    let ack: serde_json::Value =
        serde_json::from_slice(&ack_line).map_err(|e| format!("ack json: {e}"))?;
    if !ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let reason = ack
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        return Err(format!("relay rejected tunnel: {reason}"));
    }
    logln(&log, "[conn] relay ack ok — pumping");

    // Periodic transport stats — the QUIC arm of the A/B gets these for free
    // (rtt/cwnd/loss straight from the congestion controller).
    let stats_conn = conn.clone();
    let stats_log = log.clone();
    let stats_task = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let s = stats_conn.stats();
            logln(
                &stats_log,
                &format!(
                    "[conn] quic stats: rtt={:?} cwnd={} lost={} congestion_events={}",
                    s.path.rtt, s.path.cwnd, s.path.lost_packets, s.path.congestion_events
                ),
            );
        }
    });

    let (mut tcp_read, mut tcp_write) = tcp.into_split();

    // TCP -> QUIC
    let up = async move {
        let mut buf = vec![0u8; BRIDGE_BUFFER_BYTES];
        loop {
            match tcp_read.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if send.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = send.finish();
    };

    // QUIC -> TCP
    let down = async move {
        let mut buf = vec![0u8; BRIDGE_BUFFER_BYTES];
        loop {
            match recv.read(&mut buf).await {
                Ok(Some(n)) => {
                    if tcp_write.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break, // relay FIN'd the stream
                Err(_) => break,
            }
        }
        let _ = tcp_write.shutdown().await;
    };

    tokio::pin!(up);
    tokio::pin!(down);
    tokio::select! {
        _ = &mut up => {},
        _ = &mut down => {},
    }
    stats_task.abort();
    conn.close(0u32.into(), b"done");
    Ok(())
}

fn env_req(key: &str) -> Result<String, String> {
    env::var(key).map_err(|_| format!("missing required env var {key}"))
}

#[tokio::main]
async fn main() -> Result<(), String> {
    // Direct (LAN) mode: sdl-freerdp dials the target host itself — no relay,
    // token, or loopback bridge. Set by the launcher when the user picks
    // "Direct (LAN)". Everything relay-specific is skipped below.
    let direct = env::var("RDP_DIRECT").ok().as_deref() == Some("1");

    // Common inputs (both modes).
    let port: u16 = env::var("RDP_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3389);
    let user = env_req("RDP_USER")?;
    let pass = env_req("RDP_PASS")?;
    // Default binary name is platform-specific: on Windows it must be
    // `sdl-freerdp.exe` (EXE_SUFFIX = ".exe"); on Linux EXE_SUFFIX is empty so
    // this is a no-op. An explicit SDL_FREERDP_BIN (set by the launcher) wins.
    let sdl_bin = env::var("SDL_FREERDP_BIN")
        .unwrap_or_else(|_| format!("sdl-freerdp{}", std::env::consts::EXE_SUFFIX));

    // Single log file capturing BOTH conn's tunnel logs and sdl-freerdp's RDP
    // diagnostics — inspectable without copy-pasting from the GUI/SSH box.
    // Default log path lives in the OS temp dir (`/tmp` on Linux, `%TEMP%` on
    // Windows). Hard-coding `/tmp` would fail on Windows where it doesn't exist.
    let log_path = env::var("CONN_LOG").unwrap_or_else(|_| {
        std::env::temp_dir()
            .join("desktopark-conn.log")
            .to_string_lossy()
            .into_owned()
    });
    let log_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .map_err(|e| format!("open log {log_path}: {e}"))?;
    let log = Arc::new(Mutex::new(log_file));
    logln(&log, &format!("[conn] logging to {log_path}"));

    // Log size cap — kiosk sessions can run for weeks, and /tmp is tmpfs
    // (shared RAM): an unbounded WARN flood would degrade the whole device,
    // not just us. At the cap the file is decapitated (set_len(0)): writers
    // keep appending at their old offsets (the freed range becomes a sparse
    // hole costing no memory), so the recent tail — the diagnostically useful
    // part — keeps flowing. IMPORTANT: measure ALLOCATED bytes (blocks), not
    // len() — after a truncate the apparent length stays at the offset
    // high-water mark forever, but allocation restarts from zero.
    {
        use std::os::unix::fs::MetadataExt;
        const LOG_MAX_BYTES: u64 = 16 * 1024 * 1024;
        let cap_log = log.clone();
        let cap_path = log_path.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let allocated = std::fs::metadata(&cap_path)
                    .map(|m| m.blocks() * 512)
                    .unwrap_or(0);
                if allocated > LOG_MAX_BYTES {
                    if let Ok(f) = cap_log.lock() {
                        let _ = f.set_len(0);
                    }
                    logln(&cap_log, "[conn] log cap reached — truncated, logging continues");
                }
            }
        });
    }

    // Resolve the address sdl-freerdp dials, and (relay mode only) spin up the
    // bridge task. Direct => "host:port" straight; relay => "127.0.0.1:<loopback>"
    // pumped to the DMZ/QUIC relay.
    let (target, bridge_handle) = if direct {
        let host = env_req("RDP_HOST")?;
        logln(
            &log,
            &format!("[conn] DIRECT mode — dialing {host}:{port} straight (no relay)"),
        );
        (format!("{host}:{port}"), None)
    } else {
        // Transport A/B: QUIC_RELAY_ADDR set => QUIC leg to the QUIC relay; unset =>
        // the existing WSS leg to dmz-relay (RELAY_URL only required then).
        let quic_addr = env::var("QUIC_RELAY_ADDR").ok();
        let relay_url = match &quic_addr {
            Some(_) => env::var("RELAY_URL").unwrap_or_default(),
            None => env_req("RELAY_URL")?,
        };
        // Relay authorization token. PREFERRED (prod/UMS): the server minted it and
        // passed it in via TUNNEL_TOKEN — the device holds no HMAC secret, and the
        // target (host/port) is baked into that signed token, so RDP_HOST isn't
        // needed here. DEV/testbed FALLBACK: DESKTOPARK_DEV_SELF_MINT=1 signs the
        // token on-device from TUNNEL_HMAC_SECRET (the ONLY code path that reads it).
        let (token, target_label) = if let Some(tok) =
            env::var("TUNNEL_TOKEN").ok().filter(|s| !s.is_empty())
        {
            logln(
                &log,
                "[conn] relay: using server-minted token (no on-device secret)",
            );
            let label = env::var("RDP_HOST")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "<server-minted target>".to_string());
            (tok, label)
        } else if env::var("DESKTOPARK_DEV_SELF_MINT").ok().as_deref() == Some("1") {
            let secret = env_req("TUNNEL_HMAC_SECRET")?;
            let host = env_req("RDP_HOST")?;
            logln(
                &log,
                "[conn] relay: WARNING dev self-mint — signing token on-device from TUNNEL_HMAC_SECRET",
            );
            (mint(&secret, &host, port)?, host)
        } else {
            return Err(
                "relay mode needs a server-minted TUNNEL_TOKEN (set \
                 DESKTOPARK_DEV_SELF_MINT=1 to use the dev on-device self-mint path)"
                    .into(),
            );
        };

        let ws_url = if relay_url.contains('?') {
            format!("{relay_url}&token={token}")
        } else {
            format!("{relay_url}?token={token}")
        };

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("bind local listener: {e}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("local addr: {e}"))?
            .port();
        logln(
            &log,
            &format!(
                "[conn] listening on 127.0.0.1:{local_port} -> relay -> {target_label}:{port} (transport: {})",
                if quic_addr.is_some() { "QUIC" } else { "WSS" }
            ),
        );

        // First connection (sdl-freerdp) gets bridged to the relay.
        let log_bg = log.clone();
        let handle = tokio::spawn(async move {
            match tokio::time::timeout(
                Duration::from_secs(ACCEPT_TIMEOUT_SECS),
                listener.accept(),
            )
            .await
            {
                Ok(Ok((tcp, peer))) => {
                    let _ = tcp.set_nodelay(true);
                    let res = if let Some(addr) = quic_addr {
                        logln(
                            &log_bg,
                            &format!("[conn] sdl-freerdp connected from {peer}; opening QUIC tunnel via {addr}"),
                        );
                        bridge_quic(tcp, addr, token, log_bg.clone()).await
                    } else {
                        logln(
                            &log_bg,
                            &format!("[conn] sdl-freerdp connected from {peer}; opening WSS tunnel"),
                        );
                        bridge(tcp, ws_url).await
                    };
                    if let Err(e) = res {
                        logln(&log_bg, &format!("[conn] bridge error: {e}"));
                    }
                    logln(&log_bg, "[conn] tunnel closed");
                }
                Ok(Err(e)) => logln(&log_bg, &format!("[conn] accept failed: {e}")),
                Err(_) => logln(
                    &log_bg,
                    &format!(
                        "[conn] sdl-freerdp never dialed the tunnel within {ACCEPT_TIMEOUT_SECS}s — closing it"
                    ),
                ),
            }
        });

        (format!("127.0.0.1:{local_port}"), Some(handle))
    };

    // ---- password delivery -------------------------------------------------
    // Default: `/p:<password>` on the command line. Proven, but argv is exposed
    // through /proc/<pid>/cmdline — world-readable on Linux — and FreeRDP never
    // scrubs its own argv, so the password stays visible to any local process for
    // the entire session.
    //
    // DESKTOPARK_PASSWORD_STDIN=1 omits `/p:` and passes `/from-stdin` instead,
    // writing the credential into the child's stdin pipe where it never appears
    // in /proc.
    //
    // Why opt-in and not the default: with /from-stdin FreeRDP PROMPTS for
    // whatever it lacks, reading one stdin line per item in the order
    // username -> domain -> password (client/common/client.c:582). We always pass
    // /u: so username is never prompted, but `settings->Domain` has no initializer
    // and is NULL unless `/d:` was given — so domain IS prompted in that case and
    // eats a line. The line count therefore depends on whether a domain was
    // supplied, which couples us to FreeRDP's prompt order across upstream syncs.
    // Get it wrong and the password is submitted as the domain and auth fails.
    // Verify against a real desktop before flipping this on by default.
    let use_stdin_pw = env::var("DESKTOPARK_PASSWORD_STDIN").ok().as_deref() == Some("1");
    // A domain reaches sdl-freerdp only through RDP_ARGS (e.g. "/d:CORP").
    let has_domain = env::var("RDP_ARGS")
        .map(|a| a.split_whitespace().any(|t| t.starts_with("/d:")))
        .unwrap_or(false);

    // /cert:ignore — the target's RDP TLS terminates at the real host (through
    // the tunnel in relay mode, or directly in direct mode); we can't pre-trust it.
    let mut cmd = Command::new(&sdl_bin);
    cmd.arg(format!("/v:{target}"))
        .arg(format!("/u:{user}"))
        .arg("/cert:ignore");
    if use_stdin_pw {
        cmd.arg("/from-stdin").stdin(Stdio::piped());
        logln(
            &log,
            "[conn] password via stdin (/from-stdin) — not on the command line",
        );
    } else {
        cmd.arg(format!("/p:{pass}"));
    }

    // Capture sdl-freerdp's stdout+stderr into the SAME log file (dup'd fds).
    if let Ok(f) = log.lock() {
        if let Ok(out) = f.try_clone() {
            cmd.stdout(Stdio::from(out));
        }
        if let Ok(err) = f.try_clone() {
            cmd.stderr(Stdio::from(err));
        }
    }

    // FreeRDP log volume: WARN by default for production. The unset default
    // (INFO) chatters into the log file on every decode hiccup — the "massive
    // debug log slowing the desktop" failure class; desktop-windows' DEBUG-to-
    // file default is the cautionary tale. DESKTOPARK_WLOG_LEVEL overrides for
    // diagnosis (DEBUG/INFO/WARN/ERROR).
    cmd.env(
        "WLOG_LEVEL",
        env::var("DESKTOPARK_WLOG_LEVEL").unwrap_or_else(|_| "WARN".into()),
    );

    // GPU change: only honor SDL_RENDER_DRIVER if the operator set it; otherwise
    // leave it unset so SDL picks the hardware renderer on this AMD box.
    if let Ok(driver) = env::var("SDL_RENDER_DRIVER") {
        cmd.env("SDL_RENDER_DRIVER", driver);
    }

    // Extra freerdp args (e.g. "/size:1600x900 /sound /d:DOMAIN"), space-split.
    if let Ok(extra) = env::var("RDP_ARGS") {
        for a in extra.split_whitespace() {
            cmd.arg(a);
        }
    }

    let status = if use_stdin_pw {
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to launch {sdl_bin}: {e}"))?;
        if let Some(mut si) = child.stdin.take() {
            // Feed exactly the prompts FreeRDP will issue. Username is never one
            // of them (/u: is always set); domain is prompted only when /d: was
            // absent, and an empty line there means "no domain".
            if !has_domain {
                let _ = si.write_all(b"\n");
            }
            let _ = si.write_all(pass.as_bytes());
            let _ = si.write_all(b"\n");
            let _ = si.flush();
            // Dropping `si` closes the pipe, so a prompt we did not anticipate
            // fails fast (EOF) instead of hanging the session forever.
        }
        child
            .wait()
            .map_err(|e| format!("failed waiting for {sdl_bin}: {e}"))?
    } else {
        cmd.status()
            .map_err(|e| format!("failed to launch {sdl_bin}: {e}"))?
    };
    logln(&log, &format!("[conn] sdl-freerdp exited: {status}"));

    // Direct mode has no bridge task; only relay mode spawned one.
    if let Some(handle) = bridge_handle {
        handle.abort();
    }

    // PROPAGATE the engine's exit code instead of always reporting success.
    // FreeRDP encodes WHY a session ended (132 auth failure, 134 logon failure,
    // 154 wrong password, 135 locked out, 143 TLS…), and the launcher turns
    // that into something a user can act on. Swallowing it is what made a
    // mistyped password look like a window that flashed and vanished.
    // process::exit skips destructors — safe here: logln writes unbuffered and
    // the bridge task is already aborted.
    std::process::exit(status.code().unwrap_or(1));
}
