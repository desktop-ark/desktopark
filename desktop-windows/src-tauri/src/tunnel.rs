// ============================================================================
// DMZ WSS tunnel (in-process).
//
// Same flow as desktop-linux/src/bin/conn.rs, in-process. The SERVER mints the short-lived
// token now (this client no longer holds any relay/HMAC secret); here we just
// bind a loopback TCP port for sdl-freerdp to dial and pump bytes between that
// socket and the relay WebSocket. sdl-freerdp thinks it's talking to a local RDP
// server; it's actually the DMZ tunnel to the target host.
// ============================================================================

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_tungstenite::{connect_async_tls_with_config, tungstenite::protocol::Message};
#[cfg(not(target_os = "android"))]
use tokio_tungstenite::Connector;

/// Bigger buffer than the 64K default — RDP/RFX framebuffer bursts are large.
const BRIDGE_BUFFER_BYTES: usize = 128 * 1024;
/// Hard cap on the size of a single uplink WS message.
///
/// A loopback read can return up to BRIDGE_BUFFER_BYTES, and we used to ship
/// whatever came back as ONE binary message. coder/websocket (the relay)
/// buffers a whole message before handing it to its pump, so it defaults to a
/// 32 KiB per-message read limit and closes the connection on anything larger.
/// Keystrokes and mouse moves never came close; a camera keyframe arriving as
/// one ~40 KB read did, and killed the session mid-RDP. Updated relays now
/// raise that limit, but chunking here means a field device also survives an
/// un-updated one. Cost is negligible — uplink is tiny apart from camera.
const WS_MAX_UP_CHUNK_BYTES: usize = 32 * 1024;
/// How long to wait for sdl-freerdp to dial the loopback before giving up.
const ACCEPT_TIMEOUT_SECS: u64 = 60;

/// Append the token to the relay URL as a query parameter.
pub fn build_ws_url(relay_url: &str, token: &str) -> String {
    if relay_url.contains('?') {
        format!("{relay_url}&token={token}")
    } else {
        format!("{relay_url}?token={token}")
    }
}

/// Bind the loopback listener sdl-freerdp will connect to. Returns (listener, port).
pub async fn bind_local() -> Result<(TcpListener, u16), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind local listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local addr: {e}"))?
        .port();
    Ok((listener, port))
}

/// Accept the first (sdl-freerdp) connection within a timeout, then bridge it to
/// the relay WSS until either side closes. Runs as a background task.
pub async fn accept_and_bridge(listener: TcpListener, ws_url: String) {
    match timeout(Duration::from_secs(ACCEPT_TIMEOUT_SECS), listener.accept()).await {
        Ok(Ok((tcp, _peer))) => {
            // RDP input is a stream of tiny PDUs; Nagle would batch them into
            // ~40ms stalls. The loopback already sets nodelay; this is belt-and-braces.
            let _ = tcp.set_nodelay(true);
            if let Err(e) = bridge(tcp, ws_url).await {
                eprintln!("[desktop-windows] tunnel bridge error: {e}");
            }
        }
        Ok(Err(e)) => eprintln!("[desktop-windows] tunnel accept failed: {e}"),
        Err(_) => eprintln!("[desktop-windows] sdl-freerdp never connected to the tunnel"),
    }
}

/// Pump bytes between the local TCP (sdl-freerdp) and the relay WSS, both
/// directions, as binary frames — mirrors dmz-relay's runRawPump.
async fn bridge(tcp: TcpStream, ws_url: String) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    let connector = {
        let tls = native_tls::TlsConnector::builder()
            // The inner RDP TLS is end-to-end to the target; this only covers the
            // outer relay hop (often a self-signed/nginx cert). TODO: pin in production.
            .danger_accept_invalid_certs(true)
            .build()
            .map_err(|e| format!("tls connector build: {e}"))?;
        Some(Connector::NativeTls(tls))
    };
    // Android: NO accept-invalid escape hatch. None = tokio-tungstenite's rustls
    // connector with the webpki root store, i.e. a full chain + hostname check.
    // A relay on a self-signed cert is refused here until server-delivered pinning
    // exists — that is deliberate (the relay token rides this hop).
    #[cfg(target_os = "android")]
    let connector = None;

    // disable_nagle = true => set_nodelay on the outbound WSS socket (the WAN hop).
    let (ws, _resp) = connect_async_tls_with_config(ws_url.as_str(), None, true, connector)
        .await
        .map_err(|e| format!("wss connect: {e}"))?;

    let (mut ws_sink, mut ws_rx) = ws.split();
    let (mut tcp_read, mut tcp_write) = tcp.into_split();

    // Each pump reports WHY it exited. The tunnel deaths we keep chasing all
    // surface client-side as an opaque BIO_read failure in the engine — the
    // actual reason (relay close frame, nginx cutting the socket, engine EOF)
    // arrives HERE and used to be silently discarded. The first leg to exit is
    // the cause; the other side's teardown is a consequence.

    // TCP -> WS
    let up = async move {
        let mut buf = vec![0u8; BRIDGE_BUFFER_BYTES];
        let cause;
        'pump: loop {
            match tcp_read.read(&mut buf).await {
                Ok(0) => {
                    cause = "engine closed the loopback (EOF)".to_string();
                    break;
                }
                Ok(n) => {
                    // One read can exceed the relay's per-message limit, so a
                    // big read becomes several messages. The tunnel is a raw
                    // byte pipe — message boundaries carry no meaning, so
                    // splitting is invisible to RDP.
                    for chunk in buf[..n].chunks(WS_MAX_UP_CHUNK_BYTES) {
                        if let Err(e) = ws_sink.send(Message::Binary(chunk.to_vec().into())).await {
                            cause = format!("ws send failed: {e}");
                            break 'pump;
                        }
                    }
                }
                Err(e) => {
                    cause = format!("loopback read failed: {e}");
                    break;
                }
            }
        }
        let _ = ws_sink.close().await;
        cause
    };

    // WS -> TCP
    let down = async move {
        let cause;
        loop {
            match ws_rx.next().await {
                Some(Ok(Message::Binary(data))) => {
                    if let Err(e) = tcp_write.write_all(&data[..]).await {
                        cause = format!("loopback write failed: {e}");
                        break;
                    }
                }
                // The relay closes with a code+reason (e.g. its pump ended
                // because the GUEST leg died) — this is the evidence.
                Some(Ok(Message::Close(frame))) => {
                    cause = match frame {
                        Some(f) => {
                            format!("relay sent close frame: code={:?} reason={:?}", f.code, f.reason)
                        }
                        None => "relay sent close frame (no code)".to_string(),
                    };
                    break;
                }
                Some(Ok(_)) => continue,
                // Abrupt TCP death of the WSS with NO close frame — nginx
                // timeouts / NAT drops / network loss look like this
                // (typically "ResetWithoutClosingHandshake").
                Some(Err(e)) => {
                    cause = format!("ws receive failed: {e}");
                    break;
                }
                None => {
                    cause = "ws stream ended with no close frame".to_string();
                    break;
                }
            }
        }
        let _ = tcp_write.shutdown().await;
        cause
    };

    tokio::pin!(up);
    tokio::pin!(down);
    let (first_leg, cause) = tokio::select! {
        c = &mut up => ("engine->relay", c),
        c = &mut down => ("relay->engine", c),
    };
    eprintln!("[desktop-windows] TUNNEL ENDED — first leg down: {first_leg}: {cause}");
    Ok(())
}
