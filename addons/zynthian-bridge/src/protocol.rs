// SPDX-License-Identifier: GPL-3.0-or-later
//
// Copyright (C) 2026 the zynthian-webui contributors
//
// Wire protocol of the bridge's Unix-socket RPC (documented in PROTOCOL.md):
//
//   frame   := 4-byte big-endian length prefix + UTF-8 JSON
//   request := {"id": <n>, "fn": "<name>", "args": [<scalar>, ...],
//               "blobs": ["<base64>", ...]}
//   response:= {"id": <n>, "ok": true, "result": <scalar|null>,
//               "blobs": ["<base64>", ...]}
//            | {"id": <n>, "ok": false, "err": "<message>"}
//
// Scalars travel as JSON numbers / booleans, strings and byte buffers as
// base64 (standard alphabet, padded) -- the same encoding as `src/jack.rs` in
// the MIT server, so the web client needs no new dependency.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// A state JSON dump of a big project is a few hundred kB; 16 MiB leaves room
/// for the base64 expansion while still bounding a rogue client's allocation.
pub const MAX_FRAME: usize = 16 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct Request {
    /// Echoed back verbatim; any JSON value (number or string) is allowed.
    #[serde(default)]
    pub id: Value,
    #[serde(rename = "fn")]
    pub func: String,
    #[serde(default)]
    pub args: Vec<Value>,
    /// base64, standard alphabet, padded.
    #[serde(default)]
    pub blobs: Vec<String>,
}

impl Request {
    /// Decode the `blobs` array into raw bytes.
    pub fn decoded_blobs(&self) -> Result<Vec<Vec<u8>>, String> {
        self.blobs
            .iter()
            .enumerate()
            .map(|(i, s)| b64_decode(s).map_err(|e| format!("blobs[{i}]: {e}")))
            .collect()
    }
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub id: Value,
    pub ok: bool,
    /// Always present when `ok` (JSON `null` for void functions).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// Raw byte buffers, base64 encoded; omitted when there are none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blobs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub err: Option<String>,
}

impl Response {
    pub fn ok(id: Value, result: Value, blobs: Vec<Vec<u8>>) -> Self {
        Response {
            id,
            ok: true,
            result: Some(result),
            blobs: blobs.iter().map(|b| b64_encode(b)).collect(),
            err: None,
        }
    }

    pub fn err(id: Value, msg: impl Into<String>) -> Self {
        Response {
            id,
            ok: false,
            result: None,
            blobs: Vec::new(),
            err: Some(msg.into()),
        }
    }
}

/// Read one frame.  `Ok(None)` is a clean disconnect at a frame boundary.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let n = u32::from_be_bytes(len) as usize;
    if n == 0 || n > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("frame length {n} out of range (1..{MAX_FRAME})"),
        ));
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

/// Write one frame (length prefix + payload).
pub async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, payload: &[u8]) -> std::io::Result<()> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    w.write_all(&frame).await?;
    w.flush().await
}

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64, padded.  Hand-rolled like `src/jack.rs` to keep the crate
/// dependency-free.
pub fn b64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | input[i + 2] as u32;
        out.push(B64_ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(B64_ALPHABET[(n >> 6) as usize & 63] as char);
        out.push(B64_ALPHABET[n as usize & 63] as char);
        i += 3;
    }
    match input.len() - i {
        1 => {
            let n = (input[i] as u32) << 16;
            out.push(B64_ALPHABET[(n >> 18) as usize & 63] as char);
            out.push(B64_ALPHABET[(n >> 12) as usize & 63] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
            out.push(B64_ALPHABET[(n >> 18) as usize & 63] as char);
            out.push(B64_ALPHABET[(n >> 12) as usize & 63] as char);
            out.push(B64_ALPHABET[(n >> 6) as usize & 63] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn b64_val(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some((c - b'A') as u32),
        b'a'..=b'z' => Some((c - b'a') as u32 + 26),
        b'0'..=b'9' => Some((c - b'0') as u32 + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Decode standard base64 (padding optional, whitespace tolerated).
pub fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let bytes: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.len() % 4 == 1 {
        return Err("invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    let mut pad = 0usize;
    for &c in &bytes {
        if c == b'=' {
            pad += 1;
            continue;
        }
        if pad > 0 {
            return Err("base64 data after padding".to_string());
        }
        let v = b64_val(c).ok_or_else(|| format!("invalid base64 byte 0x{c:02x}"))?;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    if pad > 2 || (pad > 0 && (bytes.len() % 4) != 0) {
        return Err("invalid base64 padding".to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn base64_matches_known_vectors() {
        for (raw, enc) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(b64_encode(raw.as_bytes()), enc, "encode {raw:?}");
            assert_eq!(b64_decode(enc).unwrap(), raw.as_bytes(), "decode {enc:?}");
        }
    }

    #[test]
    fn base64_round_trips_binary_and_utf8() {
        let raw: Vec<u8> = (0u8..=255).collect();
        assert_eq!(b64_decode(&b64_encode(&raw)).unwrap(), raw);
        // Non-ASCII UTF-8 JSON (the state dump has Greek channel letters).
        let utf8 = "{\"name\":\"ΓΔΛΠΣΩ\"}".as_bytes();
        assert_eq!(b64_decode(&b64_encode(utf8)).unwrap(), utf8);
        assert!(b64_decode("!!").is_err());
        assert!(b64_decode("Zg").unwrap() == b"f");
    }

    #[test]
    fn request_defaults_and_blob_decoding() {
        let r: Request = serde_json::from_value(json!({"id": 7, "fn": "ping"})).unwrap();
        assert_eq!(r.id, json!(7));
        assert_eq!(r.func, "ping");
        assert!(r.args.is_empty());
        assert!(r.decoded_blobs().unwrap().is_empty());

        let r: Request =
            serde_json::from_value(json!({"fn": "setState", "args": [], "blobs": ["e30="]}))
                .unwrap();
        assert_eq!(r.decoded_blobs().unwrap(), vec![b"{}".to_vec()]);
    }

    #[test]
    fn response_shape() {
        let ok = Response::ok(json!(1), json!(null), vec![b"hi".to_vec()]);
        let v = serde_json::to_value(&ok).unwrap();
        assert_eq!(v, json!({"id": 1, "ok": true, "result": null, "blobs": ["aGk="]}));

        let ok = Response::ok(json!("a"), json!(3), vec![]);
        let v = serde_json::to_value(&ok).unwrap();
        assert_eq!(v, json!({"id": "a", "ok": true, "result": 3}));

        let e = Response::err(json!(2), "boom");
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v, json!({"id": 2, "ok": false, "err": "boom"}));
    }

    #[tokio::test]
    async fn framing_round_trips_and_detects_eof() {
        let (mut a, mut b) = tokio::io::duplex(64);
        let send = tokio::spawn(async move {
            write_frame(&mut a, b"{\"fn\":\"ping\"}").await.unwrap();
            write_frame(&mut a, b"{}").await.unwrap();
        });
        assert_eq!(
            read_frame(&mut b).await.unwrap().unwrap(),
            b"{\"fn\":\"ping\"}".to_vec()
        );
        assert_eq!(read_frame(&mut b).await.unwrap().unwrap(), b"{}".to_vec());
        send.await.unwrap();
        assert!(read_frame(&mut b).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn framing_rejects_oversized_length() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&((MAX_FRAME + 1) as u32).to_be_bytes())
            .await
            .unwrap();
        let e = read_frame(&mut b).await.unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::InvalidData);
    }
}
