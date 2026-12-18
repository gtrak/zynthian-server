//! Minimal MIT client for the `zynthian-bridge` RPC socket.
//!
//! The GPL addon `addons/zynthian-bridge/` is the only process that links
//! `libzynseq.so`; this module speaks its documented wire protocol
//! (`addons/zynthian-bridge/PROTOCOL.md`):
//!
//! ```text
//! frame    := uint32_be length | UTF-8 JSON payload
//! request  := {"id": <number>, "fn": "<name>", "args": [...]}
//! response := {"id": <same>, "ok": true,  "result": <...>, "blobs": ["<base64>", ...]}
//!           | {"id": <same>, "ok": false, "err": "<message>"}
//! ```
//!
//! Requests are serialized locally by a mutex and executed on the blocking
//! thread pool so a slow call (`getState` takes ~130 ms on the Pi) never
//! blocks a tokio worker; [`SeqRpc::call_batch`] sends an ordered sequence on
//! one connection (the bridge answers frames on a connection in order).
//! Nothing here is GPL code: only the documented protocol.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::Mutex;

/// Default bridge socket (`RuntimeDirectory=` of `zynthian-bridge.service`).
pub const DEFAULT_SOCKET: &str = "/run/zynthian-bridge/seq.sock";
/// `getState()` on the Pi takes ~130 ms; past this bound the bridge is wedged.
const IO_TIMEOUT: Duration = Duration::from_secs(8);
/// Bound for the health probe's `ping` round trip.
const PING_IO_TIMEOUT: Duration = Duration::from_millis(400);
/// Short per-request connect retry: the daemon may be restarting.
const CONNECT_ATTEMPTS: u32 = 3;
const CONNECT_RETRY_DELAY: Duration = Duration::from_millis(60);
/// Protocol frame limit (16 MiB).
const MAX_FRAME: usize = 16 * 1024 * 1024;
/// `getPattern()` / `getPatternAt()` answer this when the slot is empty.
pub const PATTERN_NONE: u32 = u32::MAX;

/// Monotonic revision assigned to each engine-state/playhead snapshot.  Used
/// by push clients to discard snapshots older than an action reply.
static SNAPSHOT_REV: AtomicU64 = AtomicU64::new(0);

pub(crate) fn next_snapshot_rev() -> u64 {
    SNAPSHOT_REV.fetch_add(1, Ordering::SeqCst) + 1
}

/// Why a bridge call failed.  Mapped onto HTTP status codes by the routes:
/// `Unavailable` -> 503 (the engine host is down), `Rpc` -> 502 (the bridge
/// answered a domain error or a bad frame).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SeqError {
    Unavailable(String),
    Rpc(String),
}

impl std::fmt::Display for SeqError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SeqError::Unavailable(m) => write!(f, "unavailable: {m}"),
            SeqError::Rpc(m) => write!(f, "rpc error: {m}"),
        }
    }
}

/// One RPC answer: the JSON `result` plus any decoded `blobs`.
#[derive(Clone, Debug)]
pub struct SeqReply {
    pub result: Value,
    pub blobs: Vec<Vec<u8>>,
}

/// Serialized Unix-socket client for `/run/zynthian-bridge/seq.sock`.
pub struct SeqRpc {
    socket: PathBuf,
    next_id: AtomicU64,
    /// The bridge serializes libzynseq calls itself; this lock keeps one
    /// in-process request (e.g. `selectPattern` followed by `addNote`) from
    /// interleaving with another HTTP handler's request.
    lock: Mutex<()>,
}

impl SeqRpc {
    /// Socket path from `ZYNSEQ_SOCK`, then `ZYNTHIAN_BRIDGE_SOCK`, else
    /// [`DEFAULT_SOCKET`].  The env overrides exist for tests.
    pub fn from_env() -> Self {
        let socket = std::env::var("ZYNSEQ_SOCK")
            .or_else(|_| std::env::var("ZYNTHIAN_BRIDGE_SOCK"))
            .unwrap_or_else(|_| DEFAULT_SOCKET.to_string());
        Self::with_socket(socket)
    }

    pub fn with_socket(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            next_id: AtomicU64::new(0),
            lock: Mutex::new(()),
        }
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket
    }

    /// Health probe: `ping` over its own short-lived connection.
    ///
    /// The daemon answers `ping` without touching libzynseq, so this probe
    /// deliberately bypasses the shared call lock and takes a bounded I/O
    /// timeout: a wedged engine call must not make the health check hang.
    pub async fn ping(&self) -> Result<(), SeqError> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        tokio::task::spawn_blocking(move || ping_blocking(&socket, id))
            .await
            .map_err(|e| SeqError::Rpc(format!("ping worker failed: {e}")))?
    }

    /// One framed request/response round trip.
    pub async fn call(&self, func: &str, args: Value) -> Result<SeqReply, SeqError> {
        let _serial = self.lock.lock().await;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let socket = self.socket.clone();
        let func = func.to_string();
        let args = if args.is_null() { json!([]) } else { args };
        tokio::task::spawn_blocking(move || call_blocking(&socket, id, &func, args))
            .await
            .map_err(|e| SeqError::Rpc(format!("rpc worker failed: {e}")))?
    }

    /// Ordered sequence of requests over one connection, serialized under a
    /// single local lock.
    ///
    /// The bridge answers requests on one connection in order, so a
    /// `selectPattern` and the global-pattern operation that follows it
    /// cannot interleave with another webui handler; the engine mutex inside
    /// the bridge still serializes individual calls against other clients.
    /// All arguments must already be non-null arrays (use `json!([])` for no
    /// arguments).
    pub async fn call_batch(&self, calls: &[(&str, Value)]) -> Result<Vec<SeqReply>, SeqError> {
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        let _serial = self.lock.lock().await;
        let base = self.next_id.fetch_add(calls.len() as u64, Ordering::Relaxed) + 1;
        let socket = self.socket.clone();
        let owned: Vec<(String, Value)> = calls
            .iter()
            .map(|(func, args)| ((*func).to_string(), args.clone()))
            .collect();
        tokio::task::spawn_blocking(move || batch_blocking(&socket, base, &owned))
            .await
            .map_err(|e| SeqError::Rpc(format!("rpc worker failed: {e}")))?
    }

    // -- typed helpers used by the /api/seq routes -------------------------

    /// `getState` -> the engine's state JSON (`patns` holds pattern events).
    pub async fn get_state(&self) -> Result<Value, SeqError> {
        self.get_state_rev().await.map(|(state, _)| state)
    }

    /// `getState` plus the snapshot revision assigned under the RPC lock so
    /// concurrent views are ordered by when they read engine state.
    pub async fn get_state_rev(&self) -> Result<(Value, u64), SeqError> {
        let _serial = self.lock.lock().await;
        let rev = next_snapshot_rev();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let socket = self.socket.clone();
        let reply = tokio::task::spawn_blocking(move || {
            call_blocking(&socket, id, "getState", json!([]))
        })
        .await
        .map_err(|e| SeqError::Rpc(format!("rpc worker failed: {e}")))??;
        Ok((state_from_reply(&reply)?, rev))
    }

    /// Ordered batch that begins with `getState`, returning the shared
    /// snapshot revision assigned under the RPC lock.
    pub async fn call_batch_rev(
        &self,
        calls: &[(&str, Value)],
    ) -> Result<(Vec<SeqReply>, u64), SeqError> {
        if calls.is_empty() {
            return Ok((Vec::new(), next_snapshot_rev()));
        }
        let _serial = self.lock.lock().await;
        let rev = next_snapshot_rev();
        let base = self.next_id.fetch_add(calls.len() as u64, Ordering::Relaxed) + 1;
        let socket = self.socket.clone();
        let owned: Vec<(String, Value)> = calls
            .iter()
            .map(|(func, args)| ((*func).to_string(), args.clone()))
            .collect();
        let replies = tokio::task::spawn_blocking(move || batch_blocking(&socket, base, &owned))
            .await
            .map_err(|e| SeqError::Rpc(format!("rpc worker failed: {e}")))??;
        Ok((replies, rev))
    }

    pub async fn get_tempo(&self) -> Result<f64, SeqError> {
        let reply = self.call("getTempo", json!([])).await?;
        expect_f64(&reply.result, "getTempo")
    }

    pub async fn set_tempo(&self, bpm: f64) -> Result<(), SeqError> {
        self.call("setTempo", json!([bpm])).await.map(|_| ())
    }

    pub async fn get_bpb(&self) -> Result<u8, SeqError> {
        let reply = self.call("getBpb", json!([])).await?;
        expect_u8(&reply.result, "getBpb")
    }

    pub async fn get_beat(&self) -> Result<u32, SeqError> {
        let reply = self.call("getBeat", json!([])).await?;
        expect_u32(&reply.result, "getBeat")
    }

    pub async fn get_ppqn(&self) -> Result<u32, SeqError> {
        let reply = self.call("getPPQN", json!([])).await?;
        expect_u32(&reply.result, "getPPQN")
    }

    pub async fn get_playing_sequences(&self) -> Result<u64, SeqError> {
        let reply = self.call("getPlayingSequences", json!([])).await?;
        expect_u64(&reply.result, "getPlayingSequences")
    }

    /// Pattern id attached at `(scene, phrase, sequence, track, position)`, or
    /// `None` when the slot is empty.
    pub async fn get_pattern(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
        position: u32,
    ) -> Result<Option<u32>, SeqError> {
        let reply = self
            .call("getPattern", json!([scene, phrase, sequence, track, position]))
            .await?;
        let id = expect_u32(&reply.result, "getPattern")?;
        Ok((id != PATTERN_NONE).then_some(id))
    }

    pub async fn get_beats_in_pattern(&self, pattern: u32) -> Result<u32, SeqError> {
        let reply = self.call("getBeatsInPattern", json!([pattern])).await?;
        expect_u32(&reply.result, "getBeatsInPattern")
    }

    pub async fn set_beats_in_pattern(&self, pattern: u32, beats: u32) -> Result<(), SeqError> {
        self.call("setBeatsInPattern", json!([pattern, beats])).await.map(|_| ())
    }

    pub async fn get_clocks_per_step(&self, pattern: u32) -> Result<u32, SeqError> {
        let reply = self.call("getClocksPerStep", json!([pattern])).await?;
        expect_u32(&reply.result, "getClocksPerStep")
    }

    pub async fn get_play_state(&self, scene: u8, phrase: u8, sequence: u8) -> Result<u8, SeqError> {
        let reply = self.call("getPlayState", json!([scene, phrase, sequence])).await?;
        expect_u8(&reply.result, "getPlayState")
    }

    pub async fn set_play_state(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        state: u8,
    ) -> Result<(), SeqError> {
        self.call("setPlayState", json!([scene, phrase, sequence, state]))
            .await
            .map(|_| ())
    }

    pub async fn get_sequence_play_position(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
    ) -> Result<u32, SeqError> {
        let reply = self
            .call("getSequencePlayPosition", json!([scene, phrase, sequence]))
            .await?;
        expect_u32(&reply.result, "getSequencePlayPosition")
    }

    pub async fn set_sequence_play_position(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        clock: u32,
    ) -> Result<(), SeqError> {
        self.call(
            "setSequencePlayPosition",
            json!([scene, phrase, sequence, clock]),
        )
        .await
        .map(|_| ())
    }

    pub async fn transport_start(&self, id: u8) -> Result<(), SeqError> {
        self.call("transportStart", json!([id])).await.map(|_| ())
    }

    pub async fn transport_stop(&self, id: u8) -> Result<(), SeqError> {
        self.call("transportStop", json!([id])).await.map(|_| ())
    }

    /// Select the C global pattern (`g_pPattern`) that `addNote` / `removeNote`
    /// act on.
    pub async fn select_pattern(&self, pattern: u32) -> Result<(), SeqError> {
        self.call("selectPattern", json!([pattern])).await.map(|_| ())
    }

    /// Add (or replace) a note in the selected pattern.  `false` when the
    /// engine rejects it (step outside the pattern, bad note/velocity).
    pub async fn add_note(
        &self,
        step: u32,
        note: u8,
        velocity: u8,
        duration: f32,
        offset: f32,
    ) -> Result<bool, SeqError> {
        let reply = self
            .call("addNote", json!([step, note, velocity, duration, offset]))
            .await?;
        expect_bool(&reply.result, "addNote")
    }

    pub async fn remove_note(&self, step: u32, note: u8) -> Result<(), SeqError> {
        self.call("removeNote", json!([step, note])).await.map(|_| ())
    }

    pub async fn clear_pattern(&self, pattern: u32) -> Result<(), SeqError> {
        self.call("clearPattern", json!([pattern])).await.map(|_| ())
    }

    pub async fn get_tracks_in_sequence(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
    ) -> Result<u32, SeqError> {
        let reply = self
            .call("getTracksInSequence", json!([scene, phrase, sequence]))
            .await?;
        expect_u32(&reply.result, "getTracksInSequence")
    }

    /// Append a track to a sequence; returns the new track index.
    pub async fn add_track_to_sequence(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
    ) -> Result<u32, SeqError> {
        let reply = self
            .call("addTrackToSequence", json!([scene, phrase, sequence, track]))
            .await?;
        expect_u32(&reply.result, "addTrackToSequence")
    }

    pub async fn get_channel(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
    ) -> Result<u8, SeqError> {
        let reply = self
            .call("getChannel", json!([scene, phrase, sequence, track]))
            .await?;
        expect_u8(&reply.result, "getChannel")
    }

    pub async fn set_channel(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
        channel: u8,
    ) -> Result<(), SeqError> {
        self.call("setChannel", json!([scene, phrase, sequence, track, channel]))
            .await
            .map(|_| ())
    }

    /// Allocate a new empty pattern; returns its id.
    pub async fn create_pattern(&self) -> Result<u32, SeqError> {
        let reply = self.call("createPattern", json!([])).await?;
        expect_u32(&reply.result, "createPattern")
    }

    pub async fn add_pattern(
        &self,
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
        position: u32,
        pattern: u32,
        force: bool,
    ) -> Result<bool, SeqError> {
        let reply = self
            .call(
                "addPattern",
                json!([scene, phrase, sequence, track, position, pattern, force]),
            )
            .await?;
        expect_bool(&reply.result, "addPattern")
    }

    // -- phrases / pattern copy -------------------------------------------

    /// `insertPhrase(scene, phrase)`: inserts at `phrase` when it is below the
    /// current phrase count, otherwise appends at the end.  libzynseq creates
    /// track 0 (channel = chan) and a blank pattern at position 0 for each of
    /// channels 0..15.
    pub async fn insert_phrase(&self, scene: u8, phrase: u8) -> Result<(), SeqError> {
        self.call("insertPhrase", json!([scene, phrase]))
            .await
            .map(|_| ())
    }

    /// `duplicatePhrase(scene, phrase)`: libzynseq inserts the copy at
    /// `phrase` (shifting the source and later phrases down by one) and copies
    /// track 0's position-0 pattern for channels 0..15.
    pub async fn duplicate_phrase(&self, scene: u8, phrase: u8) -> Result<(), SeqError> {
        self.call("duplicatePhrase", json!([scene, phrase]))
            .await
            .map(|_| ())
    }

    /// `removePhrase(scene, phrase)`: libzynseq stops playback globally, then
    /// removes the phrase and shifts later phrases up by one.
    pub async fn remove_phrase(&self, scene: u8, phrase: u8) -> Result<(), SeqError> {
        self.call("removePhrase", json!([scene, phrase]))
            .await
            .map(|_| ())
    }

    /// `copyPattern(source, destination)`: assigns the source pattern's events
    /// and settings onto the already allocated destination pattern.
    pub async fn copy_pattern(&self, source: u32, destination: u32) -> Result<(), SeqError> {
        self.call("copyPattern", json!([source, destination]))
            .await
            .map(|_| ())
    }

    // -- undo / redo ------------------------------------------------------

    /// `undoPattern()` acts on the selected pattern; `false` when there is no
    /// earlier snapshot.
    pub async fn undo_pattern(&self) -> Result<bool, SeqError> {
        let reply = self.call("undoPattern", json!([])).await?;
        expect_bool(&reply.result, "undoPattern")
    }

    pub async fn redo_pattern(&self) -> Result<bool, SeqError> {
        let reply = self.call("redoPattern", json!([])).await?;
        expect_bool(&reply.result, "redoPattern")
    }

    /// `savePatternSnapshot()` appends the selected pattern's current events
    /// to its undo history; libzynseq does not snapshot edits automatically.
    pub async fn save_pattern_snapshot(&self) -> Result<(), SeqError> {
        self.call("savePatternSnapshot", json!([]))
            .await
            .map(|_| ())
    }

    /// `resetPatternSnapshots()` discards the selected pattern's undo history
    /// and re-seeds it with the current events.
    pub async fn reset_pattern_snapshots(&self) -> Result<(), SeqError> {
        self.call("resetPatternSnapshots", json!([]))
            .await
            .map(|_| ())
    }

    // -- timing controls --------------------------------------------------

    pub async fn get_metronome_mode(&self) -> Result<u8, SeqError> {
        let reply = self.call("getMetronomeMode", json!([])).await?;
        expect_u8(&reply.result, "getMetronomeMode")
    }

    pub async fn set_metronome_mode(&self, mode: u8) -> Result<(), SeqError> {
        self.call("setMetronomeMode", json!([mode]))
            .await
            .map(|_| ())
    }

    pub async fn get_metronome_volume(&self) -> Result<f32, SeqError> {
        let reply = self.call("getMetronomeVolume", json!([])).await?;
        expect_f32(&reply.result, "getMetronomeVolume")
    }

    pub async fn set_metronome_volume(&self, level: f32) -> Result<(), SeqError> {
        self.call("setMetronomeVolume", json!([level]))
            .await
            .map(|_| ())
    }

    /// Swing/quantize are per-pattern in libzynseq: these read and write the
    /// currently selected pattern (`g_pPattern`).
    pub async fn get_swing_amount(&self) -> Result<f32, SeqError> {
        let reply = self.call("getSwingAmount", json!([])).await?;
        expect_f32(&reply.result, "getSwingAmount")
    }

    pub async fn set_swing_amount(&self, amount: f32) -> Result<(), SeqError> {
        self.call("setSwingAmount", json!([amount]))
            .await
            .map(|_| ())
    }

    pub async fn get_swing_div(&self) -> Result<u32, SeqError> {
        let reply = self.call("getSwingDiv", json!([])).await?;
        expect_u32(&reply.result, "getSwingDiv")
    }

    pub async fn set_swing_div(&self, div: u32) -> Result<(), SeqError> {
        self.call("setSwingDiv", json!([div]))
            .await
            .map(|_| ())
    }

    pub async fn get_quantize_notes(&self) -> Result<u8, SeqError> {
        let reply = self.call("getQuantizeNotes", json!([])).await?;
        expect_u8(&reply.result, "getQuantizeNotes")
    }

    pub async fn set_quantize_notes(&self, quantize: u8) -> Result<(), SeqError> {
        self.call("setQuantizeNotes", json!([quantize]))
            .await
            .map(|_| ())
    }
}

fn ping_blocking(socket: &Path, id: u64) -> Result<(), SeqError> {
    let payload = serde_json::to_vec(&json!({"id": id, "fn": "ping", "args": []}))
        .map_err(|e| SeqError::Rpc(format!("encode request: {e}")))?;
    let mut stream = UnixStream::connect(socket)
        .map_err(|e| SeqError::Unavailable(format!("{}: {e}", socket.display())))?;
    stream
        .set_write_timeout(Some(PING_IO_TIMEOUT))
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    stream
        .set_read_timeout(Some(PING_IO_TIMEOUT))
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&payload);
    stream
        .write_all(&frame)
        .and_then(|_| stream.flush())
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(SeqError::Rpc(format!("bad response frame length {len}")));
    }
    let mut body = vec![0u8; len];
    stream
        .read_exact(&mut body)
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    let value: Value = serde_json::from_slice(&body)
        .map_err(|e| SeqError::Rpc(format!("malformed response: {e}")))?;
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = value
            .get("err")
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        return Err(SeqError::Rpc(format!("ping: {message}")));
    }
    Ok(())
}

fn call_blocking(socket: &Path, id: u64, func: &str, args: Value) -> Result<SeqReply, SeqError> {
    let mut stream = connect_with_retry(socket)?;
    configure_stream(&stream)?;
    exchange_blocking(&mut stream, id, func, &args)
}

fn batch_blocking(
    socket: &Path,
    base_id: u64,
    calls: &[(String, Value)],
) -> Result<Vec<SeqReply>, SeqError> {
    let mut stream = connect_with_retry(socket)?;
    configure_stream(&stream)?;
    let mut replies = Vec::with_capacity(calls.len());
    for (offset, (func, args)) in calls.iter().enumerate() {
        replies.push(exchange_blocking(
            &mut stream,
            base_id + offset as u64,
            func,
            args,
        )?);
    }
    Ok(replies)
}

fn configure_stream(stream: &UnixStream) -> Result<(), SeqError> {
    stream
        .set_write_timeout(Some(IO_TIMEOUT))
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    stream
        .set_read_timeout(Some(IO_TIMEOUT))
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    Ok(())
}

/// Write one request frame to an open connection and decode its response.
fn exchange_blocking(
    stream: &mut UnixStream,
    id: u64,
    func: &str,
    args: &Value,
) -> Result<SeqReply, SeqError> {
    let payload = serde_json::to_vec(&json!({"id": id, "fn": func, "args": args}))
        .map_err(|e| SeqError::Rpc(format!("encode request: {e}")))?;
    if payload.len() > MAX_FRAME {
        return Err(SeqError::Rpc(format!("request too large ({} bytes)", payload.len())));
    }
    let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&payload);
    stream
        .write_all(&frame)
        .and_then(|_| stream.flush())
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;

    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(SeqError::Rpc(format!("bad response frame length {len}")));
    }
    let mut body = vec![0u8; len];
    stream
        .read_exact(&mut body)
        .map_err(|e| SeqError::Unavailable(e.to_string()))?;

    let value: Value = serde_json::from_slice(&body)
        .map_err(|e| SeqError::Rpc(format!("malformed response: {e}")))?;
    if !value.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let message = value
            .get("err")
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        return Err(SeqError::Rpc(format!("{func}: {message}")));
    }
    let result = value.get("result").cloned().unwrap_or(Value::Null);
    let mut blobs = Vec::new();
    if let Some(items) = value.get("blobs").and_then(Value::as_array) {
        for item in items {
            let encoded = item
                .as_str()
                .ok_or_else(|| SeqError::Rpc("blob is not a base64 string".to_string()))?;
            blobs.push(base64_decode(encoded).map_err(|e| SeqError::Rpc(format!("bad blob: {e}")))?);
        }
    }
    Ok(SeqReply { result, blobs })
}

fn connect_with_retry(socket: &Path) -> Result<UnixStream, SeqError> {
    let mut last = String::new();
    for attempt in 0..CONNECT_ATTEMPTS {
        if attempt > 0 {
            std::thread::sleep(CONNECT_RETRY_DELAY);
        }
        match UnixStream::connect(socket) {
            Ok(stream) => return Ok(stream),
            Err(e) => last = e.to_string(),
        }
    }
    Err(SeqError::Unavailable(format!("{}: {last}", socket.display())))
}

/// Standard base64 (`A-Z a-z 0-9 + /`, `=` padding); missing padding is
/// tolerated, as the protocol allows.
fn base64_decode(encoded: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(encoded.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for byte in encoded.bytes() {
        if byte == b'=' || byte.is_ascii_whitespace() {
            continue;
        }
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            other => return Err(format!("invalid base64 byte {other:#x}")),
        };
        acc = (acc << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

/// Decode the engine state JSON blob carried by a `getState` reply (also used
/// when `getState` is combined with other calls in one batch).
pub(crate) fn state_from_reply(reply: &SeqReply) -> Result<Value, SeqError> {
    let bytes = reply
        .blobs
        .first()
        .ok_or_else(|| SeqError::Rpc("getState: response carries no state blob".to_string()))?;
    serde_json::from_slice(bytes)
        .map_err(|e| SeqError::Rpc(format!("getState: malformed state JSON: {e}")))
}

pub(crate) fn expect_f64(value: &Value, what: &str) -> Result<f64, SeqError> {
    value
        .as_f64()
        .ok_or_else(|| SeqError::Rpc(format!("{what}: expected a number, got {value}")))
}

pub(crate) fn expect_f32(value: &Value, what: &str) -> Result<f32, SeqError> {
    let n = expect_f64(value, what)?;
    if !n.is_finite() {
        return Err(SeqError::Rpc(format!("{what}: non-finite number {value}")));
    }
    Ok(n as f32)
}

pub(crate) fn expect_u64(value: &Value, what: &str) -> Result<u64, SeqError> {
    value
        .as_u64()
        .ok_or_else(|| SeqError::Rpc(format!("{what}: expected an unsigned integer, got {value}")))
}

pub(crate) fn expect_u32(value: &Value, what: &str) -> Result<u32, SeqError> {
    let n = expect_u64(value, what)?;
    u32::try_from(n).map_err(|_| SeqError::Rpc(format!("{what}: {n} overflows u32")))
}

pub(crate) fn expect_u8(value: &Value, what: &str) -> Result<u8, SeqError> {
    let n = expect_u64(value, what)?;
    u8::try_from(n).map_err(|_| SeqError::Rpc(format!("{what}: {n} overflows u8")))
}

pub(crate) fn expect_bool(value: &Value, what: &str) -> Result<bool, SeqError> {
    value
        .as_bool()
        .ok_or_else(|| SeqError::Rpc(format!("{what}: expected a bool, got {value}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes_standard_alphabet_and_missing_padding() {
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("cG9uZw==").unwrap(), b"pong");
        assert_eq!(base64_decode("cG9uZw").unwrap(), b"pong");
        assert_eq!(base64_decode("eyJhIjoxfQ==").unwrap(), b"{\"a\":1}");
        assert_eq!(base64_decode("+/8=").unwrap(), vec![0xfb, 0xff]);
        assert!(base64_decode("not base64!").is_err());
    }

    #[test]
    fn missing_socket_is_reported_unavailable() {
        let path = std::env::temp_dir().join(format!("zynthian-seq-missing-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let rpc = SeqRpc::with_socket(&path);
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let err = runtime.block_on(rpc.call("ping", json!([]))).unwrap_err();
        match err {
            SeqError::Unavailable(msg) => assert!(msg.contains("zynthian-seq-missing"), "{msg}"),
            other => panic!("expected Unavailable, got {other:?}"),
        }
    }

    #[test]
    fn framed_calls_round_trip_against_a_stub_bridge() {
        use std::os::unix::net::UnixListener;

        let path = std::env::temp_dir().join(format!("zynthian-seq-stub-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut header = [0u8; 4];
                stream.read_exact(&mut header).unwrap();
                let len = u32::from_be_bytes(header) as usize;
                let mut body = vec![0u8; len];
                stream.read_exact(&mut body).unwrap();
                let request: Value = serde_json::from_slice(&body).unwrap();
                let func = request["fn"].as_str().unwrap();
                let response = match func {
                    "ping" => json!({"id": request["id"], "ok": true, "result": "pong"}),
                    "getState" => json!({
                        "id": request["id"], "ok": true, "result": 8,
                        "blobs": ["eyJ0ZW1wbyI6MTIwfQ"]
                    }),
                    "getTempo" => json!({"id": request["id"], "ok": false, "err": "boom"}),
                    other => json!({"id": request["id"], "ok": false, "err": format!("unknown {other}")}),
                };
                let payload = serde_json::to_vec(&response).unwrap();
                stream.write_all(&(payload.len() as u32).to_be_bytes()).unwrap();
                stream.write_all(&payload).unwrap();
                stream.flush().unwrap();
            }
        });

        let rpc = SeqRpc::with_socket(&path);
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let pong = rpc.call("ping", json!([])).await.unwrap();
            assert_eq!(pong.result, json!("pong"));
            let state = rpc.get_state().await.unwrap();
            assert_eq!(state, json!({"tempo": 120}));
            match rpc.get_tempo().await.unwrap_err() {
                SeqError::Rpc(msg) => assert!(msg.contains("boom"), "{msg}"),
                other => panic!("expected Rpc, got {other:?}"),
            }
            rpc.ping().await.unwrap();
        });
        server.join().unwrap();
        let _ = std::fs::remove_file(&path);
    }
}
