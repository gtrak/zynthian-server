//! Bridge push bridge: subscribes to `zynthian-bridge` events over a
//! dedicated Unix-socket connection and fans changes out to the server event
//! bus (`events.rs`).
//!
//! The bridge sends `{"event":"change"}` (coalesced mutation) and
//! `{"event":"playhead"}` (4 Hz while playing).  On every trigger this module
//! recomputes:
//!
//! * `seq` state for every watched phrase (one shared `getState()` snapshot),
//! * `playhead` anchors for every watched phrase (cheap batched scalars),
//!
//! so browser tabs and the Launchpad/MPK tasks receive fresh data without any
//! timer polling.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::events;
use crate::seq_api;
use crate::seq_rpc::SeqRpc;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const RECONNECT_DELAY: Duration = Duration::from_millis(500);

/// Spawn the bridge subscription loop and the seq/playhead push tasks.
pub fn spawn(seq: Arc<SeqRpc>) {
    tokio::spawn({
        let seq = seq.clone();
        async move {
            loop {
                if let Err(err) = subscribe_once(&seq).await {
                    eprintln!("seq-events: bridge subscription ended: {err}");
                }
                // Resync after a bridge restart/reconnect.
                events::request_seq_refresh();
                events::request_playhead_refresh();
                tokio::time::sleep(RECONNECT_DELAY).await;
            }
        }
    });

    tokio::spawn({
        let seq = seq.clone();
        async move {
            loop {
                events::bus().seq_refresh_notified().await;
                push_seq_state(&seq).await;
            }
        }
    });

    tokio::spawn({
        let seq = seq.clone();
        async move {
            loop {
                events::bus().playhead_refresh_notified().await;
                push_playheads(&seq).await;
            }
        }
    });
}

async fn subscribe_once(seq: &SeqRpc) -> Result<(), String> {
    let mut stream = UnixStream::connect(seq.socket_path())
        .await
        .map_err(|e| format!("{}: {e}", seq.socket_path().display()))?;
    let request = serde_json::to_vec(&json!({"id": 0, "fn": "subscribe", "args": []}))
        .map_err(|e| e.to_string())?;
    let mut frame = Vec::with_capacity(4 + request.len());
    frame.extend_from_slice(&(request.len() as u32).to_be_bytes());
    frame.extend_from_slice(&request);
    stream
        .write_all(&frame)
        .await
        .map_err(|e| format!("write subscribe: {e}"))?;
    stream.flush().await.map_err(|e| e.to_string())?;
    // Ack response frame.
    let _ack = read_frame(&mut stream).await?;
    let ack: Value = serde_json::from_slice(&_ack).map_err(|e| e.to_string())?;
    if ack.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("subscribe rejected: {ack}"));
    }
    loop {
        let payload = read_frame(&mut stream).await?;
        let value: Value = serde_json::from_slice(&payload).map_err(|e| e.to_string())?;
        match value.get("event").and_then(Value::as_str) {
            Some("change") => {
                events::request_seq_refresh();
                events::request_playhead_refresh();
            }
            Some("playhead") => events::request_playhead_refresh(),
            _ => {}
        }
    }
}

async fn read_frame(stream: &mut UnixStream) -> Result<Vec<u8>, String> {
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .await
        .map_err(|e| format!("read frame header: {e}"))?;
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(format!("invalid frame length {len}"));
    }
    let mut body = vec![0u8; len];
    stream
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("read frame body: {e}"))?;
    Ok(body)
}

async fn push_seq_state(seq: &Arc<SeqRpc>) {
    let watched = events::watched_phrases();
    let (engine_state, rev) = match seq.get_state_rev().await {
        Ok(pair) => pair,
        Err(err) => {
            let message = err.to_string();
            for phrase in watched {
                events::publish(json!({"type": "seq", "phrase": phrase, "error": message}));
            }
            return;
        }
    };
    let count = seq_api::phrase_count(&engine_state);
    for phrase in watched {
        if usize::from(phrase) >= count {
            events::publish(json!({
                "type": "seq",
                "phrase": phrase,
                "error": format!("phrase {phrase} does not exist")
            }));
            continue;
        }
        match seq_api::state_view_for_phrase_from_state(seq, phrase, &engine_state, rev).await {
            Ok(view) => events::publish(json!({"type": "seq", "phrase": phrase, "state": view})),
            Err(err) => events::publish(json!({
                "type": "seq",
                "phrase": phrase,
                "error": err.to_string()
            })),
        }
    }
}

async fn push_playheads(seq: &Arc<SeqRpc>) {
    for phrase in events::watched_phrases() {
        match seq_api::playhead_for_phrase(seq, phrase).await {
            Ok(view) => events::publish(json!({"type": "playhead", "phrase": phrase, "view": view})),
            Err(_) => {}
        }
    }
}
