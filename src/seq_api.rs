//! `/api/seq/*` operations: the engine-backed sequencer view and edits.
//!
//! Deck -> engine mapping (one deterministic layout, native-UI compatible):
//!
//! ```text
//! scene 0, phrase 0, sequence = deck midi_chan (0..15), track 0, position 0
//!   -> pattern getPattern(0, 0, chan, 0, 0)
//! ```
//!
//! That is the layout `libzynseq` creates by default (`insertPhrase` gives
//! phrase 0 one sequence per MIDI channel with `group = chan`, track channel =
//! `chan`, and a pattern at position 0) and the one Zynthian's launcher uses
//! for phrase 0 (`state.scenes[0].phrases[0].sequences[chain.midi_chan]`), so
//! edits made here show up in the native UI and vice versa.
//!
//! Writes that touch the C global `g_pPattern` (`addNote`/`removeNote`) always
//! `selectPattern(target)` immediately before acting; reads take the pattern
//! events from `getState()` (`patns[*].events`), which is side-effect free.

use topcoat::router::{StatusCode, content::Json};

use crate::seq_rpc::{SeqError, SeqRpc};
use serde_json::{Value, json};

/// Layout constants (see module docs).
pub(crate) const SEQ_SCENE: u8 = 0;
pub(crate) const SEQ_PHRASE: u8 = 0;
pub(crate) const SEQ_TRACK: u32 = 0;
pub(crate) const SEQ_PATTERN_POSITION: u32 = 0;

/// `constants.h`: `STOPPED 0`, `PLAYING 1`.
pub(crate) const SEQ_STOPPED: u8 = 0;
pub(crate) const SEQ_PLAYING: u8 = 1;

/// `constants.h`: `TRANSPORT_CLIENT_ZYNSEQ 1` (registered by `setPlayState`);
/// the web UI registers its own client id (free slot 4).
const TRANSPORT_CLIENT_WEBUI: u8 = 4;

/// `MIDI_NOTE_ON` in the pattern event list.
const MIDI_NOTE_ON: u64 = 0x90;

const DEFAULT_VELOCITY: u8 = 100;
const DEFAULT_DURATION: f32 = 1.0;

// ---------------------------------------------------------------------------
// Errors

pub enum SeqApiError {
    BadRequest(String),
    Seq(SeqError),
}

impl From<SeqError> for SeqApiError {
    fn from(err: SeqError) -> Self {
        SeqApiError::Seq(err)
    }
}

/// JSON error reply: `{"ok": false, "error": "..."}` with 400 / 502 / 503.
pub fn reply(result: Result<Value, SeqApiError>) -> (StatusCode, Json<Value>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(value)),
        Err(err) => {
            let (status, message) = match err {
                SeqApiError::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
                SeqApiError::Seq(SeqError::Unavailable(message)) => (
                    StatusCode::SERVICE_UNAVAILABLE,
                    format!("zynseq bridge unavailable: {message}"),
                ),
                SeqApiError::Seq(SeqError::Rpc(message)) => (
                    StatusCode::BAD_GATEWAY,
                    format!("zynseq bridge error: {message}"),
                ),
            };
            (status, Json(json!({"ok": false, "error": message})))
        }
    }
}

fn bad_request(message: impl Into<String>) -> SeqApiError {
    SeqApiError::BadRequest(message.into())
}

// ---------------------------------------------------------------------------
// Request bodies

#[derive(serde::Deserialize)]
pub struct TempoReq {
    pub bpm: f64,
}

#[derive(serde::Deserialize)]
pub struct TransportReq {
    pub action: String,
}

#[derive(serde::Deserialize)]
pub struct NoteReq {
    pub chan: u8,
    pub step: u32,
    pub note: u8,
    #[serde(default)]
    pub velocity: Option<u8>,
    #[serde(default)]
    pub duration: Option<f32>,
    #[serde(default)]
    pub remove: bool,
}

#[derive(serde::Deserialize, Default)]
pub struct ClearReq {
    #[serde(default)]
    pub chan: Option<u8>,
}

#[derive(serde::Deserialize)]
pub struct LengthReq {
    pub chan: u8,
    pub steps: u32,
}

// ---------------------------------------------------------------------------
// Views

#[derive(serde::Serialize)]
pub struct SeqNoteView {
    pub step: u32,
    pub note: u8,
    pub velocity: u8,
    pub duration: f32,
}

#[derive(serde::Serialize)]
pub struct SeqDeckView {
    pub chan: u8,
    pub scene: u8,
    pub phrase: u8,
    pub sequence: u8,
    pub track: u32,
    pub pattern: Option<u32>,
    pub beats: u32,
    pub steps: u32,
    pub steps_per_beat: u32,
    pub clocks_per_step: u32,
    pub play_state: u8,
    pub play_step: u32,
    pub notes: Vec<SeqNoteView>,
}

#[derive(serde::Serialize)]
pub struct SeqStateView {
    pub ok: bool,
    pub scene: u8,
    pub phrase: u8,
    pub tempo: f64,
    pub bpb: u8,
    pub beat: u32,
    pub playing: bool,
    pub playing_sequences: u64,
    /// Playhead step of the first playing deck (0 when stopped).
    pub step: u32,
    pub decks: Vec<SeqDeckView>,
}

#[derive(serde::Serialize)]
pub struct SeqPlayDeckView {
    pub chan: u8,
    pub play_state: u8,
    pub play_step: u32,
}

#[derive(serde::Serialize)]
pub struct SeqPlayheadView {
    pub ok: bool,
    pub beat: u32,
    pub playing: bool,
    pub playing_sequences: u64,
    pub step: u32,
    pub decks: Vec<SeqPlayDeckView>,
}

fn to_value<T: serde::Serialize>(value: &T) -> Result<Value, SeqError> {
    serde_json::to_value(value).map_err(|e| SeqError::Rpc(format!("serialize view: {e}")))
}

// ---------------------------------------------------------------------------
// Deck -> MIDI channel set

/// Unique MIDI channels of the live Zynthian decks, in deck order.
pub fn deck_channels() -> Vec<u8> {
    let z = crate::read_zynthian_state();
    let mut channels: Vec<u8> = Vec::new();
    let Some(chains) = z.get("chains").and_then(Value::as_array) else {
        return channels;
    };
    for chain in chains {
        if chain.get("id").and_then(Value::as_i64).unwrap_or(0) == 0 {
            continue; // chain 0 is the Main bus, not a deck
        }
        if let Some(chan) = chain.get("midi_chan").and_then(Value::as_i64) {
            if (0..16).contains(&chan) && !channels.contains(&(chan as u8)) {
                channels.push(chan as u8);
            }
        }
    }
    channels
}

// ---------------------------------------------------------------------------
// Reads

struct PatternShape {
    beats: u32,
    steps: u32,
    steps_per_beat: u32,
    clocks_per_step: u32,
}

fn steps_per_beat(ppqn: u32, clocks_per_step: u32) -> u32 {
    if clocks_per_step > 0 && ppqn >= clocks_per_step {
        ppqn / clocks_per_step
    } else {
        0
    }
}

async fn pattern_shape(rpc: &SeqRpc, pattern: u32, ppqn: u32) -> Result<PatternShape, SeqError> {
    let beats = rpc.get_beats_in_pattern(pattern).await?;
    let clocks_per_step = rpc.get_clocks_per_step(pattern).await?;
    let spb = steps_per_beat(ppqn, clocks_per_step);
    Ok(PatternShape {
        beats,
        steps: beats.saturating_mul(spb),
        steps_per_beat: spb,
        clocks_per_step,
    })
}

pub(crate) fn clock_to_step(position: u32, clocks_per_step: u32) -> u32 {
    if clocks_per_step > 0 {
        position / clocks_per_step
    } else {
        0
    }
}

pub(crate) fn play_state_is_playing(state: u8) -> bool {
    state != SEQ_STOPPED
}

/// Note events of `pattern` from the `getState()` JSON (`patns[*].events`).
fn pattern_notes(engine_state: &Value, pattern: u32) -> Vec<SeqNoteView> {
    let Some(events) = engine_state
        .get("patns")
        .and_then(|patns| patns.get(pattern.to_string()))
        .and_then(|patn| patn.get("events"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut notes = Vec::new();
    for event in events {
        let Some(fields) = event.as_array() else {
            continue;
        };
        if fields.len() < 8 {
            continue;
        }
        let command = fields[3].as_u64().unwrap_or(0);
        if command != MIDI_NOTE_ON {
            continue;
        }
        notes.push(SeqNoteView {
            step: fields[0].as_u64().unwrap_or(0) as u32,
            note: fields[4].as_u64().unwrap_or(0) as u8,
            velocity: fields[6].as_u64().unwrap_or(0) as u8,
            duration: fields[2].as_f64().unwrap_or(1.0) as f32,
        });
    }
    notes.sort_by_key(|n| (n.step, n.note));
    notes
}

async fn deck_view(
    rpc: &SeqRpc,
    engine_state: &Value,
    chan: u8,
    ppqn: u32,
) -> Result<SeqDeckView, SeqError> {
    let pattern = rpc
        .get_pattern(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
        .await?;
    let play_state = rpc.get_play_state(SEQ_SCENE, SEQ_PHRASE, chan).await?;
    let position = rpc
        .get_sequence_play_position(SEQ_SCENE, SEQ_PHRASE, chan)
        .await?;
    let mut view = SeqDeckView {
        chan,
        scene: SEQ_SCENE,
        phrase: SEQ_PHRASE,
        sequence: chan,
        track: SEQ_TRACK,
        pattern,
        beats: 0,
        steps: 0,
        steps_per_beat: 0,
        clocks_per_step: 0,
        play_state,
        play_step: 0,
        notes: Vec::new(),
    };
    let Some(pattern) = pattern else {
        return Ok(view);
    };
    let shape = pattern_shape(rpc, pattern, ppqn).await?;
    view.beats = shape.beats;
    view.steps = shape.steps;
    view.steps_per_beat = shape.steps_per_beat;
    view.clocks_per_step = shape.clocks_per_step;
    view.play_step = clock_to_step(position, shape.clocks_per_step);
    view.notes = pattern_notes(engine_state, pattern);
    Ok(view)
}

/// `GET /api/seq/state` (and the reply of every mutation).
pub async fn state(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    let view = state_view(rpc).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

/// The engine-backed sequencer view as a typed struct (used by both the HTTP
/// route and the Launchpad surface; one engine mapping for both).
pub async fn state_view(rpc: &SeqRpc) -> Result<SeqStateView, SeqError> {
    let engine_state = rpc.get_state().await?;
    let tempo = rpc.get_tempo().await?;
    let bpb = rpc.get_bpb().await?;
    let beat = rpc.get_beat().await?;
    let playing_sequences = rpc.get_playing_sequences().await?;
    let ppqn = rpc.get_ppqn().await?;

    let mut decks = Vec::new();
    for chan in deck_channels() {
        decks.push(deck_view(rpc, &engine_state, chan, ppqn).await?);
    }
    let playing = decks.iter().any(|d| play_state_is_playing(d.play_state));
    let step = decks
        .iter()
        .find(|d| play_state_is_playing(d.play_state))
        .map(|d| d.play_step)
        .unwrap_or(0);

    Ok(SeqStateView {
        ok: true,
        scene: SEQ_SCENE,
        phrase: SEQ_PHRASE,
        tempo,
        bpb,
        beat,
        playing,
        playing_sequences,
        step,
        decks,
    })
}

/// `GET /api/seq/playhead`: cheap scalar-only poll for the playhead while
/// playing (no `getState()`).
pub async fn playhead(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    let beat = rpc.get_beat().await?;
    let playing_sequences = rpc.get_playing_sequences().await?;
    let mut decks = Vec::new();
    for chan in deck_channels() {
        let play_state = rpc.get_play_state(SEQ_SCENE, SEQ_PHRASE, chan).await?;
        let position = rpc
            .get_sequence_play_position(SEQ_SCENE, SEQ_PHRASE, chan)
            .await?;
        let pattern = rpc
            .get_pattern(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
            .await?;
        let clocks_per_step = match pattern {
            Some(pattern) => rpc.get_clocks_per_step(pattern).await?,
            None => 0,
        };
        decks.push(SeqPlayDeckView {
            chan,
            play_state,
            play_step: clock_to_step(position, clocks_per_step),
        });
    }
    let playing = decks.iter().any(|d| play_state_is_playing(d.play_state));
    let step = decks
        .iter()
        .find(|d| play_state_is_playing(d.play_state))
        .map(|d| d.play_step)
        .unwrap_or(0);
    let view = SeqPlayheadView {
        ok: true,
        beat,
        playing,
        playing_sequences,
        step,
        decks,
    };
    to_value(&view).map_err(SeqApiError::Seq)
}

// ---------------------------------------------------------------------------
// Writes

/// `POST /api/seq/tempo` `{bpm}`.
pub async fn set_tempo(rpc: &SeqRpc, bpm: f64) -> Result<Value, SeqApiError> {
    if !(bpm.is_finite() && (10.0..500.0).contains(&bpm)) {
        return Err(bad_request(format!(
            "bpm {bpm} out of range (10 <= bpm < 500)"
        )));
    }
    rpc.set_tempo(bpm).await?;
    state(rpc).await
}

/// `POST /api/seq/transport` `{action: start|stop|toggle}`.
///
/// `start` resets every deck lane's play position and sets it `PLAYING`, then
/// registers the web UI transport client (`transportStart`).  `PLAYING` (not
/// `STARTING`) starts all lanes on the next engine tick: the engine only
/// advances its `getPlayingSequences()` count on bar-sync ticks, and a stop
/// that lands before the first sync would leave the transport rolling with no
/// sequences.  `stop` sets the lanes `STOPPED` and releases the web UI's
/// transport client; the engine releases its own client (and halts the
/// transport) at the next bar boundary, so other clients stay untouched.
pub async fn transport(rpc: &SeqRpc, action: &str) -> Result<Value, SeqApiError> {
    let view = transport_view(rpc, action).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

/// The single transport/toggle implementation shared by `POST /api/seq/transport`
/// and the Launchpad Capture button.
pub async fn transport_view(rpc: &SeqRpc, action: &str) -> Result<SeqStateView, SeqApiError> {
    let channels = deck_channels();
    match action {
        "start" => start(rpc, &channels).await?,
        "stop" => stop(rpc, &channels).await?,
        "toggle" => {
            let mut any_playing = false;
            for &chan in &channels {
                if play_state_is_playing(
                    rpc.get_play_state(SEQ_SCENE, SEQ_PHRASE, chan).await?,
                ) {
                    any_playing = true;
                    break;
                }
            }
            if any_playing {
                stop(rpc, &channels).await?;
            } else {
                start(rpc, &channels).await?;
            }
        }
        other => {
            return Err(bad_request(format!(
                "unknown action '{other}' (expected start|stop|toggle)"
            )));
        }
    }
    state_view(rpc).await.map_err(SeqApiError::Seq)
}

async fn start(rpc: &SeqRpc, channels: &[u8]) -> Result<(), SeqError> {
    for &chan in channels {
        rpc.set_sequence_play_position(SEQ_SCENE, SEQ_PHRASE, chan, 0)
            .await?;
        // setPlayState(PLAYING) also requests the engine's own transport
        // client, so the lanes are already playing when the transport starts.
        rpc.set_play_state(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_PLAYING)
            .await?;
    }
    rpc.transport_start(TRANSPORT_CLIENT_WEBUI).await?;
    Ok(())
}

async fn stop(rpc: &SeqRpc, channels: &[u8]) -> Result<(), SeqError> {
    for &chan in channels {
        if play_state_is_playing(rpc.get_play_state(SEQ_SCENE, SEQ_PHRASE, chan).await?) {
            rpc.set_play_state(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_STOPPED)
                .await?;
        }
    }
    // Only our own client id: the engine releases TRANSPORT_CLIENT_ZYNSEQ
    // itself once it sees no playing sequences at the next bar boundary.
    rpc.transport_stop(TRANSPORT_CLIENT_WEBUI).await?;
    Ok(())
}

/// Make sure `(scene 0, phrase 0, sequence = chan, track 0, position 0)` has a
/// pattern; creates the track/pattern when the slot is empty.
async fn ensure_pattern(rpc: &SeqRpc, chan: u8) -> Result<u32, SeqApiError> {
    if let Some(pattern) = rpc
        .get_pattern(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
        .await?
    {
        return Ok(pattern);
    }
    let mut track = SEQ_TRACK;
    if rpc
        .get_tracks_in_sequence(SEQ_SCENE, SEQ_PHRASE, chan)
        .await?
        == 0
    {
        track = rpc
            .add_track_to_sequence(SEQ_SCENE, SEQ_PHRASE, chan, u32::MAX)
            .await?;
    }
    if rpc
        .get_channel(SEQ_SCENE, SEQ_PHRASE, chan, track)
        .await?
        != chan
    {
        rpc.set_channel(SEQ_SCENE, SEQ_PHRASE, chan, track, chan)
            .await?;
    }
    let pattern = rpc.create_pattern().await?;
    let attached = rpc
        .add_pattern(
            SEQ_SCENE,
            SEQ_PHRASE,
            chan,
            track,
            SEQ_PATTERN_POSITION,
            pattern,
            true,
        )
        .await?;
    if !attached {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "could not attach pattern {pattern} to sequence {chan}"
        ))));
    }
    match rpc
        .get_pattern(SEQ_SCENE, SEQ_PHRASE, chan, track, SEQ_PATTERN_POSITION)
        .await?
    {
        Some(actual) if actual == pattern => Ok(pattern),
        other => Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "pattern {pattern} not attached to sequence {chan} (got {other:?})"
        )))),
    }
}

/// `POST /api/seq/note` `{chan, step, note, velocity?, duration?, remove?}`.
///
/// Add (or replace) a note on the deck channel's pattern, or remove it when
/// `remove` is true.  Creates the pattern first when the lane is empty.
pub async fn note(rpc: &SeqRpc, req: &NoteReq) -> Result<Value, SeqApiError> {
    let view = note_view(rpc, req).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

/// Typed counterpart of [`note`], shared with the Launchpad stepper/roll/
/// capture actions (same `selectPattern` + `addNote`/`removeNote` mapping).
pub async fn note_view(rpc: &SeqRpc, req: &NoteReq) -> Result<SeqStateView, SeqApiError> {
    if req.chan > 15 {
        return Err(bad_request(format!("chan {} out of range 0..15", req.chan)));
    }
    if req.note > 127 {
        return Err(bad_request(format!("note {} out of range 0..127", req.note)));
    }
    let velocity = req.velocity.unwrap_or(DEFAULT_VELOCITY);
    if velocity > 127 {
        return Err(bad_request(format!(
            "velocity {velocity} out of range 0..127"
        )));
    }
    let duration = req.duration.unwrap_or(DEFAULT_DURATION);
    if !(duration.is_finite() && duration > 0.0 && duration <= 1024.0) {
        return Err(bad_request(format!(
            "duration {duration} out of range (0, 1024]"
        )));
    }

    let pattern = if req.remove {
        rpc.get_pattern(SEQ_SCENE, SEQ_PHRASE, req.chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
            .await?
    } else {
        Some(ensure_pattern(rpc, req.chan).await?)
    };

    if let Some(pattern) = pattern {
        if !req.remove {
            let ppqn = rpc.get_ppqn().await?;
            let shape = pattern_shape(rpc, pattern, ppqn).await?;
            if req.step >= shape.steps {
                return Err(bad_request(format!(
                    "step {} out of range: pattern {pattern} has {} steps",
                    req.step, shape.steps
                )));
            }
        }
        // selectPattern then act immediately: both run under the bridge's
        // engine mutex, so keep them adjacent.
        rpc.select_pattern(pattern).await?;
        if req.remove {
            rpc.remove_note(req.step, req.note).await?;
        } else {
            let added = rpc
                .add_note(req.step, req.note, velocity, duration, 0.0)
                .await?;
            if !added {
                return Err(bad_request(format!(
                    "addNote rejected step {} note {}",
                    req.step, req.note
                )));
            }
        }
    }

    state_view(rpc).await.map_err(SeqApiError::Seq)
}

/// `POST /api/seq/clear` `{chan?}`: clear the deck's pattern (all lanes when
/// `chan` is omitted).
pub async fn clear(rpc: &SeqRpc, req: &ClearReq) -> Result<Value, SeqApiError> {
    let channels: Vec<u8> = match req.chan {
        Some(chan) if chan > 15 => {
            return Err(bad_request(format!("chan {chan} out of range 0..15")));
        }
        Some(chan) => vec![chan],
        None => deck_channels(),
    };
    for chan in channels {
        if let Some(pattern) = rpc
            .get_pattern(SEQ_SCENE, SEQ_PHRASE, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
            .await?
        {
            rpc.clear_pattern(pattern).await?;
        }
    }
    state(rpc).await
}

/// `POST /api/seq/length` `{chan, steps}`: set the deck pattern's length in
/// steps via `setBeatsInPattern` (`steps` must be a multiple of the engine's
/// steps-per-beat).
pub async fn length(rpc: &SeqRpc, req: &LengthReq) -> Result<Value, SeqApiError> {
    if req.chan > 15 {
        return Err(bad_request(format!("chan {} out of range 0..15", req.chan)));
    }
    if req.steps == 0 || req.steps > 4096 {
        return Err(bad_request(format!(
            "steps {} out of range 1..4096",
            req.steps
        )));
    }
    let pattern = ensure_pattern(rpc, req.chan).await?;
    let ppqn = rpc.get_ppqn().await?;
    let shape = pattern_shape(rpc, pattern, ppqn).await?;
    if shape.steps_per_beat == 0 {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "pattern {pattern} reports clocks_per_step {} (ppqn {ppqn})",
            shape.clocks_per_step
        ))));
    }
    if req.steps % shape.steps_per_beat != 0 {
        return Err(bad_request(format!(
            "steps {} must be a multiple of steps_per_beat {}",
            req.steps, shape.steps_per_beat
        )));
    }
    let beats = req.steps / shape.steps_per_beat;
    if beats != shape.beats {
        rpc.set_beats_in_pattern(pattern, beats).await?;
    }
    state(rpc).await
}
