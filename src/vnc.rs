//! WebSocket <-> VNC (RFB) proxy.
//!
//! The browser gets a plain, unauthenticated RFB 3.8 stream on `/ws/vnc`; the
//! authentication against x11vnc (:5900) happens here, server-side.  That
//! keeps the page free of DES and lets the SPA carry its own tiny RFB client
//! (Raw + CopyRect over the LAN is plenty: the Zynthian UI is mostly static).

use des::cipher::generic_array::GenericArray;
use des::cipher::{BlockEncrypt, KeyInit};
use des::Des;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const VNC_ADDR: &str = "127.0.0.1:5900";

/// RFB (d3des) reverses the bits of every key byte relative to standard DES.
fn revbits(b: u8) -> u8 {
    b.reverse_bits()
}

fn encrypt_challenge(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let mut key = [0u8; 8];
    for (i, b) in password.as_bytes().iter().take(8).enumerate() {
        key[i] = revbits(*b);
    }
    let cipher = Des::new_from_slice(&key).expect("des key");
    let mut out = [0u8; 16];
    for i in 0..2 {
        let mut block = GenericArray::clone_from_slice(&challenge[i * 8..i * 8 + 8]);
        cipher.encrypt_block(&mut block);
        out[i * 8..i * 8 + 8].copy_from_slice(&block);
    }
    out
}

async fn read_exact(s: &mut TcpStream, n: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; n];
    s.read_exact(&mut buf).await?;
    Ok(buf)
}

/// Connect to x11vnc, authenticate and complete ServerInit.  Returns the raw
/// ServerInit bytes plus the live stream, positioned right after it.
pub async fn connect_authenticated(
    password: &str,
) -> Result<(TcpStream, Vec<u8>), String> {
    let mut s = TcpStream::connect(VNC_ADDR)
        .await
        .map_err(|e| format!("connect {VNC_ADDR}: {e}"))?;

    let _ver = read_exact(&mut s, 12).await.map_err(|e| e.to_string())?;
    s.write_all(b"RFB 003.008\n").await.map_err(|e| e.to_string())?;

    let n = read_exact(&mut s, 1).await.map_err(|e| e.to_string())?[0] as usize;
    if n == 0 {
        return Err("vnc: connection rejected".into());
    }
    let types = read_exact(&mut s, n).await.map_err(|e| e.to_string())?;
    if !types.contains(&2) {
        return Err(format!("vnc: server offers security types {types:?}, need 2"));
    }
    s.write_all(&[2]).await.map_err(|e| e.to_string())?;

    let chal: [u8; 16] = read_exact(&mut s, 16)
        .await
        .map_err(|e| e.to_string())?
        .try_into()
        .unwrap();
    let resp = encrypt_challenge(password, &chal);
    s.write_all(&resp).await.map_err(|e| e.to_string())?;
    let result = read_exact(&mut s, 4).await.map_err(|e| e.to_string())?;
    if result != [0, 0, 0, 0] {
        return Err("vnc: authentication failed".into());
    }

    // ClientInit (shared = 1)
    s.write_all(&[1]).await.map_err(|e| e.to_string())?;

    // ServerInit: 2+2 width/height + 16 pixel format + 4 name len + name
    let head = read_exact(&mut s, 24).await.map_err(|e| e.to_string())?;
    let name_len = u32::from_be_bytes([head[20], head[21], head[22], head[23]]) as usize;
    if name_len > 4096 {
        return Err("vnc: implausible desktop name length".into());
    }
    let name = read_exact(&mut s, name_len).await.map_err(|e| e.to_string())?;
    let mut server_init = head;
    server_init.extend_from_slice(&name);
    Ok((s, server_init))
}

/// Serve one browser WebSocket connection as an unauthenticated RFB stream.
pub async fn serve_client(mut socket: topcoat::router::content::websocket::WebSocket) {
    use topcoat::router::content::websocket::Message;

    let password = std::env::var("VNC_PASS").unwrap_or_default();
    if password.is_empty() {
        let _ = socket
            .send(Message::text("{\"vnc_error\":\"VNC_PASS is not configured\"}".to_string()))
            .await;
        return;
    }
    let (mut vnc, server_init) = match connect_authenticated(&password).await {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            let _ = socket.send(Message::text(format!("{{\"vnc_error\":\"{e}\"}}"))).await;
            return;
        }
    };

    // Behave like a tiny RFB 3.8 server for the browser: no auth (type 1).
    if socket.send(Message::binary(b"RFB 003.008\n".to_vec())).await.is_err() {
        return;
    }
    // Client version
    match socket.recv().await {
        Some(Ok(Message::Binary(_))) | Some(Ok(Message::Text(_))) => {}
        _ => return,
    }
    // 1 security type: None
    if socket.send(Message::binary(vec![1u8, 1u8])).await.is_err() {
        return;
    }
    // Client picks a security type, then sends ClientInit.
    match socket.recv().await {
        Some(Ok(_)) => {}
        _ => return,
    }
    match socket.recv().await {
        Some(Ok(_)) => {}
        _ => return,
    }
    if socket.send(Message::binary(server_init)).await.is_err() {
        return;
    }

    // Now a plain bidirectional byte pump.
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        tokio::select! {
            r = vnc.read(&mut buf) => match r {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if socket.send(Message::binary(buf[..n].to_vec())).await.is_err() {
                        break;
                    }
                }
            },
            msg = socket.recv() => match msg {
                Some(Ok(Message::Binary(data))) => {
                    if vnc.write_all(&data).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Text(t))) => {
                    // a text frame is a JSON notice from the page: ignore
                    let _ = t;
                }
                Some(Ok(_)) => {}
                _ => break,
            },
        }
    }
}
