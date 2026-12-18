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

use crate::seq_rpc::{
    PATTERN_NONE, SeqError, SeqReply, SeqRpc, expect_bool, expect_f32, expect_f64, expect_u8,
    expect_u32, expect_u64, state_from_reply,
};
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
pub(crate) const TRANSPORT_CLIENT_WEBUI: u8 = 4;

/// `MIDI_NOTE_ON` in the pattern event list.
const MIDI_NOTE_ON: u64 = 0x90;

const DEFAULT_VELOCITY: u8 = 100;
const DEFAULT_DURATION: f32 = 1.0;

// ---------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum SeqApiError {
    BadRequest(String),
    Seq(SeqError),
    /// Local metadata persistence failure (not an engine error).
    Internal(String),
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
                SeqApiError::Internal(message) => {
                    (StatusCode::INTERNAL_SERVER_ERROR, message)
                }
            };
            (status, Json(json!({"ok": false, "error": message})))
        }
    }
}

pub(crate) fn bad_request(message: impl Into<String>) -> SeqApiError {
    SeqApiError::BadRequest(message.into())
}

pub(crate) fn internal_error(message: impl Into<String>) -> SeqApiError {
    SeqApiError::Internal(message.into())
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
    pub offset: Option<f32>,
    #[serde(default)]
    pub remove: bool,
    /// Scene/phrase row; 0 (the default) preserves the original API.
    #[serde(default)]
    pub phrase: u8,
}

/// One edit in an atomic `/api/seq/notes` batch (same fields as `NoteReq`
/// without `chan`/`phrase`).
#[derive(serde::Deserialize)]
pub struct NoteEditReq {
    pub step: u32,
    pub note: u8,
    #[serde(default)]
    pub velocity: Option<u8>,
    #[serde(default)]
    pub duration: Option<f32>,
    #[serde(default)]
    pub offset: Option<f32>,
    #[serde(default)]
    pub remove: bool,
}

#[derive(serde::Deserialize)]
pub struct NotesReq {
    pub chan: u8,
    #[serde(default)]
    pub phrase: u8,
    #[serde(default)]
    pub notes: Vec<NoteEditReq>,
}

#[derive(serde::Deserialize, Default)]
pub struct ClearReq {
    #[serde(default)]
    pub chan: Option<u8>,
    #[serde(default)]
    pub phrase: u8,
}

#[derive(serde::Deserialize)]
pub struct LengthReq {
    pub chan: u8,
    pub steps: u32,
    #[serde(default)]
    pub phrase: u8,
}

// ---------------------------------------------------------------------------
// Views

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SeqNoteView {
    pub step: u32,
    pub note: u8,
    pub velocity: u8,
    pub duration: f32,
    /// Sub-step start offset (fraction of one engine step, 0.0..0.99).
    pub offset: f32,
}

#[derive(serde::Serialize, serde::Deserialize)]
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

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SeqStateView {
    pub ok: bool,
    /// Monotonic snapshot revision (stale pushes are discarded client-side).
    pub rev: u64,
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

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SeqPlayDeckView {
    pub chan: u8,
    pub play_state: u8,
    pub play_step: u32,
    /// Fractional step position (engine clock / clocks_per_step) for the
    /// client-side playhead clock.
    pub position: f32,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SeqPlayheadView {
    pub ok: bool,
    /// Monotonic snapshot revision (matches SeqStateView ordering).
    pub rev: u64,
    pub beat: u32,
    pub playing: bool,
    pub playing_sequences: u64,
    pub step: u32,
    /// Fractional step of the first playing deck (0 when stopped).
    pub position: f32,
    pub tempo: f64,
    pub bpb: u8,
    pub steps_per_beat: u32,
    pub decks: Vec<SeqPlayDeckView>,
}

/// Engine timing controls.  Metronome mode/volume are engine-global; swing
/// amount/div and quantize are per-pattern in libzynseq.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeqTimingView {
    pub ok: bool,
    pub metronome_mode: u8,
    pub metronome_volume: f32,
    pub swing_amount: f32,
    pub swing_div: u32,
    pub quantize: u8,
}

pub(crate) fn to_value<T: serde::Serialize>(value: &T) -> Result<Value, SeqError> {
    serde_json::to_value(value).map_err(|e| SeqError::Rpc(format!("serialize view: {e}")))
}

// ---------------------------------------------------------------------------
// Deck -> MIDI channel set

/// Unique MIDI channels of the live Zynthian decks, in deck order.
pub fn deck_channels() -> Vec<u8> {
    let z = crate::read_zynthian_state_arc();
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
// JSON body / engine-state helpers

pub(crate) fn validate_chan(chan: u8) -> Result<(), SeqApiError> {
    if chan > 15 {
        return Err(bad_request(format!("chan {chan} out of range 0..15")));
    }
    Ok(())
}

/// Parse a POST body as a JSON object.  An empty body is `{}` so endpoints
/// whose fields are all optional accept `POST` without a body; malformed JSON
/// and non-object bodies become a JSON 400 instead of the extractor's
/// plain-text rejection.
pub(crate) fn parse_json_object(raw: &str, what: &str) -> Result<Value, SeqApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    let value: Value = serde_json::from_str(trimmed)
        .map_err(|e| bad_request(format!("invalid {what} request body: {e}")))?;
    if !value.is_object() {
        return Err(bad_request(format!(
            "invalid {what} request body: expected an object"
        )));
    }
    Ok(value)
}

pub(crate) fn body_u8(obj: &Value, field: &str) -> Result<u8, SeqApiError> {
    let value = obj
        .get(field)
        .filter(|value| !value.is_null())
        .ok_or_else(|| bad_request(format!("{field} is required")))?;
    let n = value
        .as_u64()
        .ok_or_else(|| bad_request(format!("{field} must be an integer 0..255")))?;
    u8::try_from(n).map_err(|_| bad_request(format!("{field} {n} out of range 0..255")))
}

pub(crate) fn body_optional_string(
    obj: &Value,
    field: &str,
) -> Result<Option<String>, SeqApiError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(bad_request(format!("{field} must be a string"))),
    }
}

/// Number of phrase rows in scene 0 from the `getState()` JSON.
pub(crate) fn phrase_count(engine_state: &Value) -> usize {
    engine_state
        .pointer("/scenes/0/phrases")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0)
}

fn phrase_json(engine_state: &Value, phrase: usize) -> Option<&Value> {
    engine_state
        .pointer("/scenes/0/phrases")?
        .as_array()?
        .get(phrase)
}

fn sequence_json(engine_state: &Value, phrase: usize, chan: u8) -> Option<&Value> {
    phrase_json(engine_state, phrase)?
        .get("sequences")?
        .as_array()?
        .get(usize::from(chan))
}

/// Pattern id attached at `(scene 0, phrase, sequence = chan, track 0, pos 0)`
/// in the `getState()` JSON.
pub(crate) fn phrase_deck_pattern(
    engine_state: &Value,
    phrase: usize,
    chan: u8,
) -> Option<u32> {
    let track = sequence_json(engine_state, phrase, chan)?
        .get("tracks")?
        .as_array()?
        .first()?;
    let id = track.get("patns")?.get("0")?.as_u64()?;
    u32::try_from(id).ok()
}

pub(crate) fn phrase_deck_patterns(
    engine_state: &Value,
    phrase: usize,
    channels: &[u8],
) -> Vec<Option<u32>> {
    channels
        .iter()
        .map(|&chan| phrase_deck_pattern(engine_state, phrase, chan))
        .collect()
}

/// Whether a deck sequence's play state in `phrase` is not `STOPPED`.
pub(crate) fn phrase_sequence_playing(
    engine_state: &Value,
    phrase: usize,
    chan: u8,
) -> bool {
    sequence_json(engine_state, phrase, chan)
        .and_then(|seq| seq.get("state"))
        .and_then(Value::as_u64)
        .is_some_and(|state| play_state_is_playing(state as u8))
}

pub(crate) fn phrase_any_deck_playing(
    engine_state: &Value,
    phrase: usize,
    channels: &[u8],
) -> bool {
    channels
        .iter()
        .any(|&chan| phrase_sequence_playing(engine_state, phrase, chan))
}

/// Raw event arrays of a pattern from `getState().patns`; empty when the
/// pattern is empty (libzynseq omits empty patterns from `patns`).
pub(crate) fn pattern_events(engine_state: &Value, pattern: u32) -> Vec<Value> {
    engine_state
        .get("patns")
        .and_then(|patns| patns.get(pattern.to_string()))
        .and_then(|patn| patn.get("events"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn collect_phrase_pattern_ids(phrase: &Value, ids: &mut std::collections::HashSet<u32>) {
    let Some(sequences) = phrase.get("sequences").and_then(Value::as_array) else {
        return;
    };
    for sequence in sequences {
        let Some(tracks) = sequence.get("tracks").and_then(Value::as_array) else {
            continue;
        };
        for track in tracks {
            let Some(patns) = track.get("patns").and_then(Value::as_object) else {
                continue;
            };
            for id in patns.values() {
                if let Some(id) = id.as_u64().and_then(|n| u32::try_from(n).ok()) {
                    ids.insert(id);
                }
            }
        }
    }
}

/// Every pattern id attached anywhere in scene 0's phrase rows.
pub(crate) fn all_attached_pattern_ids(
    engine_state: &Value,
) -> std::collections::HashSet<u32> {
    let mut ids = std::collections::HashSet::new();
    if let Some(phrases) = engine_state
        .pointer("/scenes/0/phrases")
        .and_then(Value::as_array)
    {
        for phrase in phrases {
            collect_phrase_pattern_ids(phrase, &mut ids);
        }
    }
    ids
}

/// True when `phrase` carries any pattern id not present in `before`; used to
/// locate where the engine placed a freshly duplicated phrase.
pub(crate) fn phrase_has_new_pattern(
    engine_state: &Value,
    phrase: usize,
    before: &std::collections::HashSet<u32>,
) -> bool {
    let mut ids = std::collections::HashSet::new();
    if let Some(phrase_json) = phrase_json(engine_state, phrase) {
        collect_phrase_pattern_ids(phrase_json, &mut ids);
    }
    ids.iter().any(|id| !before.contains(id))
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

/// `Pattern::getClocksPerStep()` without a bridge round trip: `steps/beat`
/// derives from `getState().patns[id].steps / beats`.
fn clocks_per_step_for(ppqn: u32, steps_per_beat: u32) -> u32 {
    if steps_per_beat == 0 || steps_per_beat > ppqn {
        1
    } else {
        ppqn / steps_per_beat
    }
}

/// Pattern shape from the engine state JSON when the pattern has events
/// (libzynseq omits empty patterns from `patns`; those need a batched probe).
fn state_pattern_shape(engine_state: &Value, pattern: u32, ppqn: u32) -> Option<PatternShape> {
    let patn = engine_state.get("patns")?.get(pattern.to_string())?;
    let beats = u32::try_from(patn.get("beats")?.as_u64()?).ok()?;
    let steps = u32::try_from(patn.get("steps")?.as_u64()?).ok()?;
    let raw_steps_per_beat = if beats > 0 { steps / beats } else { 0 };
    let clocks_per_step = clocks_per_step_for(ppqn, raw_steps_per_beat);
    let spb = steps_per_beat(ppqn, clocks_per_step);
    Some(PatternShape {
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
        let offset = fields[1]
            .as_f64()
            .filter(|v| v.is_finite())
            .unwrap_or(0.0) as f32;
        notes.push(SeqNoteView {
            step: fields[0].as_u64().unwrap_or(0) as u32,
            note: fields[4].as_u64().unwrap_or(0) as u8,
            velocity: fields[6].as_u64().unwrap_or(0) as u8,
            duration: fields[2].as_f64().unwrap_or(1.0) as f32,
            offset: offset.clamp(0.0, 0.999),
        });
    }
    notes.sort_by(|a, b| {
        a.step
            .cmp(&b.step)
            .then(a.offset.partial_cmp(&b.offset).unwrap_or(std::cmp::Ordering::Equal))
            .then(a.note.cmp(&b.note))
    });
    notes
}

/// Build the full state view from one `getState` snapshot plus batched
/// scalar replies.  Pattern id, play state, shape and notes come from the
/// state JSON; only patterns absent from `patns` (empty lanes) are probed in
/// one extra batch.  This replaces the previous 30+ per-deck RPCs, each of
/// which opened its own socket under the bridge's global engine lock.
async fn state_view_from_parts(
    rpc: &SeqRpc,
    phrase: u8,
    channels: &[u8],
    engine_state: &Value,
    tempo: f64,
    bpb: u8,
    beat: u32,
    playing_sequences: u64,
    ppqn: u32,
    position_replies: &[SeqReply],
    rev: u64,
) -> Result<SeqStateView, SeqError> {
    let mut decks = Vec::with_capacity(channels.len());
    let mut missing: Vec<(usize, u32, u32)> = Vec::new();
    for (index, &chan) in channels.iter().enumerate() {
        let phrase_index = usize::from(phrase);
        let play_state = sequence_json(engine_state, phrase_index, chan)
            .and_then(|seq| seq.get("state"))
            .and_then(Value::as_u64)
            .and_then(|v| u8::try_from(v).ok())
            .unwrap_or(0);
        let pattern = phrase_deck_pattern(engine_state, phrase_index, chan)
            .filter(|&p| p != PATTERN_NONE);
        let position = match position_replies.get(index) {
            Some(reply) => expect_u32(&reply.result, "getSequencePlayPosition")?,
            None => {
                return Err(SeqError::Rpc(
                    "getSequencePlayPosition: missing bridge reply".to_string(),
                ));
            }
        };
        let mut view = SeqDeckView {
            chan,
            scene: SEQ_SCENE,
            phrase,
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
        if let Some(pattern) = pattern {
            view.notes = pattern_notes(engine_state, pattern);
            if let Some(shape) = state_pattern_shape(engine_state, pattern, ppqn) {
                view.beats = shape.beats;
                view.steps = shape.steps;
                view.steps_per_beat = shape.steps_per_beat;
                view.clocks_per_step = shape.clocks_per_step;
                view.play_step = clock_to_step(position, shape.clocks_per_step);
            } else {
                missing.push((index, pattern, position));
            }
        }
        decks.push(view);
    }
    if !missing.is_empty() {
        let mut unique: Vec<u32> = Vec::new();
        for &(_, pattern, _) in &missing {
            if !unique.contains(&pattern) {
                unique.push(pattern);
            }
        }
        let mut calls: Vec<(&str, Value)> = Vec::with_capacity(unique.len() * 2);
        for &pattern in &unique {
            calls.push(("getBeatsInPattern", json!([pattern])));
            calls.push(("getClocksPerStep", json!([pattern])));
        }
        let replies = rpc.call_batch(&calls).await?;
        let mut shapes: Vec<(u32, PatternShape)> = Vec::with_capacity(unique.len());
        for (idx, &pattern) in unique.iter().enumerate() {
            let beats = expect_u32(
                &replies
                    .get(idx * 2)
                    .ok_or_else(|| SeqError::Rpc("getBeatsInPattern: missing bridge reply".into()))?
                    .result,
                "getBeatsInPattern",
            )?;
            let clocks_per_step = expect_u32(
                &replies
                    .get(idx * 2 + 1)
                    .ok_or_else(|| SeqError::Rpc("getClocksPerStep: missing bridge reply".into()))?
                    .result,
                "getClocksPerStep",
            )?;
            let spb = steps_per_beat(ppqn, clocks_per_step);
            shapes.push((
                pattern,
                PatternShape {
                    beats,
                    steps: beats.saturating_mul(spb),
                    steps_per_beat: spb,
                    clocks_per_step,
                },
            ));
        }
        for (index, pattern, position) in missing {
            let Some(shape) = shapes.iter().find(|(p, _)| *p == pattern).map(|(_, s)| s) else {
                continue;
            };
            let deck = &mut decks[index];
            deck.beats = shape.beats;
            deck.steps = shape.steps;
            deck.steps_per_beat = shape.steps_per_beat;
            deck.clocks_per_step = shape.clocks_per_step;
            deck.play_step = clock_to_step(position, shape.clocks_per_step);
        }
    }
    let playing = decks.iter().any(|d| play_state_is_playing(d.play_state));
    let step = decks
        .iter()
        .find(|d| play_state_is_playing(d.play_state))
        .map(|d| d.play_step)
        .unwrap_or(0);
    Ok(SeqStateView {
        ok: true,
        rev,
        scene: SEQ_SCENE,
        phrase,
        tempo,
        bpb,
        beat,
        playing,
        playing_sequences,
        step,
        decks,
    })
}

fn state_view_global_calls(
    calls: &mut Vec<(&'static str, Value)>,
    channels: &[u8],
    phrase: u8,
) {
    calls.push(("getTempo", json!([])));
    calls.push(("getBpb", json!([])));
    calls.push(("getBeat", json!([])));
    calls.push(("getPlayingSequences", json!([])));
    calls.push(("getPPQN", json!([])));
    for &chan in channels {
        calls.push((
            "getSequencePlayPosition",
            json!([SEQ_SCENE, phrase, chan]),
        ));
    }
}

/// Validate a non-default phrase index against the engine's phrase count.
/// Phrase 0 is the fixed default lane and is not probed (keeps the default
/// endpoints' RPC count unchanged).
pub(crate) async fn validate_phrase(rpc: &SeqRpc, phrase: u8) -> Result<(), SeqApiError> {
    if phrase == SEQ_PHRASE {
        return Ok(());
    }
    let engine_state = rpc.get_state().await?;
    let count = phrase_count(&engine_state);
    if usize::from(phrase) >= count {
        return Err(bad_request(format!(
            "phrase {phrase} out of range (0..{count})"
        )));
    }
    Ok(())
}

/// `GET /api/seq/state` (and the reply of every mutation).
pub async fn state(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    state_value(rpc, SEQ_PHRASE).await
}

/// `SeqStateView` as JSON for `phrase`.
pub(crate) async fn state_value(rpc: &SeqRpc, phrase: u8) -> Result<Value, SeqApiError> {
    let view = state_view_for_phrase(rpc, phrase).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

/// The engine-backed sequencer view as a typed struct (used by both the HTTP
/// route and the Launchpad surface; one engine mapping for both).
pub async fn state_view(rpc: &SeqRpc) -> Result<SeqStateView, SeqError> {
    state_view_for_phrase(rpc, SEQ_PHRASE).await
}

/// `SeqStateView` computed for one scene/phrase row.
pub async fn state_view_for_phrase(rpc: &SeqRpc, phrase: u8) -> Result<SeqStateView, SeqError> {
    let channels = deck_channels();
    let mut calls: Vec<(&str, Value)> = Vec::with_capacity(6 + channels.len());
    calls.push(("getState", json!([])));
    state_view_global_calls(&mut calls, &channels, phrase);
    let (replies, rev) = rpc.call_batch_rev(&calls).await?;
    let reply = |i: usize, what: &str| -> Result<&SeqReply, SeqError> {
        replies
            .get(i)
            .ok_or_else(|| SeqError::Rpc(format!("{what}: missing bridge reply")))
    };
    let engine_state = state_from_reply(reply(0, "getState")?)?;
    let tempo = expect_f64(&reply(1, "getTempo")?.result, "getTempo")?;
    let bpb = expect_u8(&reply(2, "getBpb")?.result, "getBpb")?;
    let beat = expect_u32(&reply(3, "getBeat")?.result, "getBeat")?;
    let playing_sequences =
        expect_u64(&reply(4, "getPlayingSequences")?.result, "getPlayingSequences")?;
    let ppqn = expect_u32(&reply(5, "getPPQN")?.result, "getPPQN")?;
    state_view_from_parts(
        rpc,
        phrase,
        &channels,
        &engine_state,
        tempo,
        bpb,
        beat,
        playing_sequences,
        ppqn,
        &replies[6..],
        rev,
    )
    .await
}

/// Same view when the caller already fetched `getState()` (e.g. scene index
/// validation) — avoids generating the ~67 KB state JSON twice per poll.
pub(crate) async fn state_view_for_phrase_from_state(
    rpc: &SeqRpc,
    phrase: u8,
    engine_state: &Value,
    rev: u64,
) -> Result<SeqStateView, SeqError> {
    let channels = deck_channels();
    let mut calls: Vec<(&str, Value)> = Vec::with_capacity(5 + channels.len());
    state_view_global_calls(&mut calls, &channels, phrase);
    let replies = rpc.call_batch(&calls).await?;
    let reply = |i: usize, what: &str| -> Result<&SeqReply, SeqError> {
        replies
            .get(i)
            .ok_or_else(|| SeqError::Rpc(format!("{what}: missing bridge reply")))
    };
    let tempo = expect_f64(&reply(0, "getTempo")?.result, "getTempo")?;
    let bpb = expect_u8(&reply(1, "getBpb")?.result, "getBpb")?;
    let beat = expect_u32(&reply(2, "getBeat")?.result, "getBeat")?;
    let playing_sequences =
        expect_u64(&reply(3, "getPlayingSequences")?.result, "getPlayingSequences")?;
    let ppqn = expect_u32(&reply(4, "getPPQN")?.result, "getPPQN")?;
    state_view_from_parts(
        rpc,
        phrase,
        &channels,
        engine_state,
        tempo,
        bpb,
        beat,
        playing_sequences,
        ppqn,
        &replies[5..],
        rev,
    )
    .await
}

/// Parse the optional `?phrase=N` query for `/api/seq/playhead`.
pub fn parse_phrase_query(query: Option<&str>) -> Result<Option<u8>, SeqApiError> {
    let Some(query) = query else {
        return Ok(None);
    };
    let mut phrase = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key != "phrase" {
            continue;
        }
        if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
            return Err(bad_request(format!(
                "invalid phrase query '{value}' (expected an integer 0..255)"
            )));
        }
        let parsed = value
            .parse::<u8>()
            .map_err(|_| bad_request(format!("invalid phrase query '{value}'")))?;
        phrase = Some(parsed);
    }
    Ok(phrase)
}

/// `GET /api/seq/playhead`: cheap scalar-only poll for the playhead while
/// playing (no `getState()`).
pub async fn playhead(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    playhead_for_phrase(rpc, SEQ_PHRASE).await
}

/// Playhead poll for one scene/phrase row (`?phrase=N`).  All per-deck
/// scalars travel in one ordered batch (plus one batched clock lookup for the
/// attached patterns) instead of ~30 separate socket round trips.
pub async fn playhead_for_phrase(rpc: &SeqRpc, phrase: u8) -> Result<Value, SeqApiError> {
    let rev = crate::seq_rpc::next_snapshot_rev();
    let channels = deck_channels();
    let probe_tracks = phrase != SEQ_PHRASE;
    let mut calls: Vec<(&str, Value)> = Vec::with_capacity(6 + channels.len() * 3);
    if probe_tracks {
        // Cheap existence probe: every phrase created by libzynseq has track 0
        // on sequence 0, while a nonexistent phrase reports 0 tracks.
        calls.push((
            "getTracksInSequence",
            json!([SEQ_SCENE, phrase, channels.first().copied().unwrap_or(0)]),
        ));
    }
    calls.push(("getTempo", json!([])));
    calls.push(("getBpb", json!([])));
    calls.push(("getPPQN", json!([])));
    calls.push(("getBeat", json!([])));
    calls.push(("getPlayingSequences", json!([])));
    for &chan in &channels {
        calls.push(("getPlayState", json!([SEQ_SCENE, phrase, chan])));
        calls.push((
            "getSequencePlayPosition",
            json!([SEQ_SCENE, phrase, chan]),
        ));
        calls.push((
            "getPattern",
            json!([SEQ_SCENE, phrase, chan, SEQ_TRACK, SEQ_PATTERN_POSITION]),
        ));
    }
    let replies = rpc.call_batch(&calls).await?;
    let reply = |i: usize, what: &str| -> Result<&SeqReply, SeqApiError> {
        replies
            .get(i)
            .ok_or_else(|| SeqApiError::Seq(SeqError::Rpc(format!("{what}: missing bridge reply"))))
    };
    let mut idx = 0usize;
    if probe_tracks {
        if expect_u32(&reply(idx, "getTracksInSequence")?.result, "getTracksInSequence")? == 0 {
            return Err(bad_request(format!("phrase {phrase} does not exist")));
        }
        idx += 1;
    }
    let tempo = expect_f64(&reply(idx, "getTempo")?.result, "getTempo")?;
    idx += 1;
    let bpb = expect_u8(&reply(idx, "getBpb")?.result, "getBpb")?;
    idx += 1;
    let ppqn = expect_u32(&reply(idx, "getPPQN")?.result, "getPPQN")?;
    idx += 1;
    let beat = expect_u32(&reply(idx, "getBeat")?.result, "getBeat")?;
    idx += 1;
    let playing_sequences =
        expect_u64(&reply(idx, "getPlayingSequences")?.result, "getPlayingSequences")?;
    idx += 1;
    let mut raw: Vec<(u8, u8, u32, Option<u32>)> = Vec::with_capacity(channels.len());
    for &chan in &channels {
        let play_state = expect_u8(&reply(idx, "getPlayState")?.result, "getPlayState")?;
        idx += 1;
        let position =
            expect_u32(&reply(idx, "getSequencePlayPosition")?.result, "getSequencePlayPosition")?;
        idx += 1;
        let pattern_id = expect_u32(&reply(idx, "getPattern")?.result, "getPattern")?;
        idx += 1;
        raw.push((
            chan,
            play_state,
            position,
            (pattern_id != PATTERN_NONE).then_some(pattern_id),
        ));
    }
    let mut unique_patterns: Vec<u32> = Vec::new();
    for &(_, _, _, pattern) in &raw {
        if let Some(pattern) = pattern {
            if !unique_patterns.contains(&pattern) {
                unique_patterns.push(pattern);
            }
        }
    }
    let mut clocks: Vec<(u32, u32)> = Vec::with_capacity(unique_patterns.len());
    if !unique_patterns.is_empty() {
        let clock_calls: Vec<(&str, Value)> = unique_patterns
            .iter()
            .map(|&pattern| ("getClocksPerStep", json!([pattern])))
            .collect();
        let clock_replies = rpc.call_batch(&clock_calls).await?;
        for (i, &pattern) in unique_patterns.iter().enumerate() {
            let cps = expect_u32(
                &clock_replies
                    .get(i)
                    .ok_or_else(|| {
                        SeqApiError::Seq(SeqError::Rpc(
                            "getClocksPerStep: missing bridge reply".to_string(),
                        ))
                    })?
                    .result,
                "getClocksPerStep",
            )?;
            clocks.push((pattern, cps));
        }
    }
    let mut decks = Vec::with_capacity(channels.len());
    let mut fallback_spb = 0u32;
    let mut playing_spb: Option<u32> = None;
    for (chan, play_state, position, pattern) in raw {
        let clocks_per_step = pattern
            .and_then(|pattern| clocks.iter().find(|(id, _)| *id == pattern).map(|(_, cps)| *cps))
            .unwrap_or(0);
        let spb = steps_per_beat(ppqn, clocks_per_step);
        if fallback_spb == 0 {
            fallback_spb = spb;
        }
        if play_state_is_playing(play_state) && playing_spb.is_none() {
            playing_spb = Some(spb);
        }
        let position_steps = if clocks_per_step > 0 {
            position as f32 / clocks_per_step as f32
        } else {
            0.0
        };
        decks.push(SeqPlayDeckView {
            chan,
            play_state,
            play_step: clock_to_step(position, clocks_per_step),
            position: position_steps,
        });
    }
    let playing = decks.iter().any(|d| play_state_is_playing(d.play_state));
    let first_playing = decks.iter().find(|d| play_state_is_playing(d.play_state));
    let step = first_playing.map(|d| d.play_step).unwrap_or(0);
    let position = first_playing.map(|d| d.position).unwrap_or(0.0);
    let steps_per_beat = playing_spb.unwrap_or(fallback_spb);
    let view = SeqPlayheadView {
        ok: true,
        rev,
        beat,
        playing,
        playing_sequences,
        step,
        position,
        tempo,
        bpb,
        steps_per_beat,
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
            let state_calls: Vec<(&str, Value)> = channels
                .iter()
                .map(|&chan| ("getPlayState", json!([SEQ_SCENE, SEQ_PHRASE, chan])))
                .collect();
            let replies = rpc.call_batch(&state_calls).await?;
            let mut any_playing = false;
            for reply in &replies {
                if play_state_is_playing(expect_u8(&reply.result, "getPlayState")?) {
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
    let mut calls: Vec<(&str, Value)> = Vec::with_capacity(channels.len() * 2 + 1);
    for &chan in channels {
        calls.push((
            "setSequencePlayPosition",
            json!([SEQ_SCENE, SEQ_PHRASE, chan, 0]),
        ));
        // setPlayState(PLAYING) also requests the engine's own transport
        // client, so the lanes are already playing when the transport starts.
        calls.push((
            "setPlayState",
            json!([SEQ_SCENE, SEQ_PHRASE, chan, SEQ_PLAYING]),
        ));
    }
    calls.push((
        "transportStart",
        json!([TRANSPORT_CLIENT_WEBUI]),
    ));
    rpc.call_batch(&calls).await?;
    Ok(())
}

async fn stop(rpc: &SeqRpc, channels: &[u8]) -> Result<(), SeqError> {
    let state_calls: Vec<(&str, Value)> = channels
        .iter()
        .map(|&chan| ("getPlayState", json!([SEQ_SCENE, SEQ_PHRASE, chan])))
        .collect();
    let states = rpc.call_batch(&state_calls).await?;
    let mut calls: Vec<(&str, Value)> = Vec::with_capacity(channels.len() + 1);
    for (i, &chan) in channels.iter().enumerate() {
        let state = states
            .get(i)
            .ok_or_else(|| SeqError::Rpc("getPlayState: missing bridge reply".to_string()))?;
        if play_state_is_playing(expect_u8(&state.result, "getPlayState")?) {
            calls.push((
                "setPlayState",
                json!([SEQ_SCENE, SEQ_PHRASE, chan, SEQ_STOPPED]),
            ));
        }
    }
    // Only our own client id: the engine releases TRANSPORT_CLIENT_ZYNSEQ
    // itself once it sees no playing sequences at the next bar boundary.
    calls.push((
        "transportStop",
        json!([TRANSPORT_CLIENT_WEBUI]),
    ));
    rpc.call_batch(&calls).await?;
    Ok(())
}

/// Make sure `(scene 0, phrase, sequence = chan, track 0, position 0)` has a
/// pattern; creates the track/pattern when the slot is empty.
pub(crate) async fn ensure_pattern(
    rpc: &SeqRpc,
    phrase: u8,
    chan: u8,
) -> Result<u32, SeqApiError> {
    if let Some(pattern) = rpc
        .get_pattern(SEQ_SCENE, phrase, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
        .await?
    {
        return Ok(pattern);
    }
    let mut track = SEQ_TRACK;
    if rpc
        .get_tracks_in_sequence(SEQ_SCENE, phrase, chan)
        .await?
        == 0
    {
        track = rpc
            .add_track_to_sequence(SEQ_SCENE, phrase, chan, u32::MAX)
            .await?;
    }
    if rpc
        .get_channel(SEQ_SCENE, phrase, chan, track)
        .await?
        != chan
    {
        rpc.set_channel(SEQ_SCENE, phrase, chan, track, chan)
            .await?;
    }
    let pattern = rpc.create_pattern().await?;
    let attached = rpc
        .add_pattern(
            SEQ_SCENE,
            phrase,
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
        .get_pattern(SEQ_SCENE, phrase, chan, track, SEQ_PATTERN_POSITION)
        .await?
    {
        Some(actual) if actual == pattern => Ok(pattern),
        other => Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "pattern {pattern} not attached to sequence {chan} (got {other:?})"
        )))),
    }
}

/// `POST /api/seq/note` `{chan, step, note, velocity?, duration?, remove?,
/// phrase?}`.
///
/// Add (or replace) a note on the deck channel's pattern in `phrase`
/// (default 0), or remove it when `remove` is true.  Creates the pattern first
/// when the lane is empty and snapshots the edited pattern so `/api/seq/undo`
/// can revert it (libzynseq does not snapshot edits automatically).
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
    let offset = validate_note_offset(req.offset)?;
    validate_phrase(rpc, req.phrase).await?;

    let pattern = if req.remove {
        rpc.get_pattern(SEQ_SCENE, req.phrase, req.chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
            .await?
    } else {
        Some(ensure_pattern(rpc, req.phrase, req.chan).await?)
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
        if req.remove {
            // selectPattern + mutate + snapshot over one connection: the
            // bridge answers in order, so no other handler can change
            // g_pPattern in between.
            rpc.call_batch(&[
                ("selectPattern", json!([pattern])),
                ("removeNote", json!([req.step, req.note])),
                ("savePatternSnapshot", json!([])),
            ])
            .await?;
        } else {
            let replies = rpc
                .call_batch(&[
                    ("selectPattern", json!([pattern])),
                    ("addNote", json!([req.step, req.note, velocity, duration, offset])),
                ])
                .await?;
            let added = expect_bool(&replies[1].result, "addNote")?;
            if !added {
                return Err(bad_request(format!(
                    "addNote rejected step {} note {}",
                    req.step, req.note
                )));
            }
            rpc.call_batch(&[
                ("selectPattern", json!([pattern])),
                ("savePatternSnapshot", json!([])),
            ])
            .await?;
        }
    }

    state_view_for_phrase(rpc, req.phrase)
        .await
        .map_err(SeqApiError::Seq)
}

fn validate_note_offset(offset: Option<f32>) -> Result<f32, SeqApiError> {
    let offset = offset.unwrap_or(0.0);
    if !(offset.is_finite() && (0.0..1.0).contains(&offset)) {
        return Err(bad_request(format!(
            "offset {offset} out of range [0, 1)"
        )));
    }
    Ok(offset)
}

/// Validate one batch note edit (pitch, velocity, duration, offset).
fn validate_note_edit(edit: &NoteEditReq) -> Result<(u8, f32, f32), SeqApiError> {
    if edit.note > 127 {
        return Err(bad_request(format!("note {} out of range 0..127", edit.note)));
    }
    let velocity = edit.velocity.unwrap_or(DEFAULT_VELOCITY);
    if velocity > 127 {
        return Err(bad_request(format!(
            "velocity {velocity} out of range 0..127"
        )));
    }
    let duration = edit.duration.unwrap_or(DEFAULT_DURATION);
    if !(duration.is_finite() && duration > 0.0 && duration <= 1024.0) {
        return Err(bad_request(format!(
            "duration {duration} out of range (0, 1024]"
        )));
    }
    let offset = validate_note_offset(edit.offset)?;
    Ok((velocity, duration, offset))
}

/// `POST /api/seq/notes` `{chan, phrase?, notes:[{step, note, velocity?,
/// duration?, remove?}, ...]}`.
///
/// Applies an ordered note-edit batch (removals and adds/replacements) to the
/// deck's pattern and saves exactly one undo snapshot, so a selection move,
/// resize, paste, duplicate or delete undoes atomically like the native editor.
/// Empty batches are a read-only state reply.
pub async fn notes(rpc: &SeqRpc, req: &NotesReq) -> Result<Value, SeqApiError> {
    let view = notes_view(rpc, req).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

const MAX_NOTE_BATCH: usize = 1024;

pub async fn notes_view(rpc: &SeqRpc, req: &NotesReq) -> Result<SeqStateView, SeqApiError> {
    validate_chan(req.chan)?;
    validate_phrase(rpc, req.phrase).await?;
    if req.notes.len() > MAX_NOTE_BATCH {
        return Err(bad_request(format!(
            "notes batch too large: {} (max {MAX_NOTE_BATCH})",
            req.notes.len()
        )));
    }
    if req.notes.is_empty() {
        return state_view_for_phrase(rpc, req.phrase)
            .await
            .map_err(SeqApiError::Seq);
    }
    let mut prepared: Vec<(u8, f32, f32)> = Vec::with_capacity(req.notes.len());
    for edit in &req.notes {
        prepared.push(validate_note_edit(edit)?);
    }
    let has_adds = req.notes.iter().any(|edit| !edit.remove);
    let pattern = if has_adds {
        Some(ensure_pattern(rpc, req.phrase, req.chan).await?)
    } else {
        rpc.get_pattern(
            SEQ_SCENE,
            req.phrase,
            req.chan,
            SEQ_TRACK,
            SEQ_PATTERN_POSITION,
        )
        .await?
    };
    let Some(pattern) = pattern else {
        return state_view_for_phrase(rpc, req.phrase)
            .await
            .map_err(SeqApiError::Seq);
    };
    let ppqn = rpc.get_ppqn().await?;
    let shape = pattern_shape(rpc, pattern, ppqn).await?;
    for edit in &req.notes {
        if !edit.remove && edit.step >= shape.steps {
            return Err(bad_request(format!(
                "step {} out of range: pattern {pattern} has {} steps",
                edit.step, shape.steps
            )));
        }
    }
    let mut calls: Vec<(&'static str, Value)> = Vec::with_capacity(req.notes.len() + 2);
    calls.push(("selectPattern", json!([pattern])));
    let mut add_replies: Vec<(usize, u32, u8)> = Vec::new();
    for (edit, (velocity, duration, offset)) in req.notes.iter().zip(prepared) {
        if edit.remove {
            calls.push(("removeNote", json!([edit.step, edit.note])));
        } else {
            let index = calls.len();
            calls.push((
                "addNote",
                json!([edit.step, edit.note, velocity, duration, offset]),
            ));
            add_replies.push((index, edit.step, edit.note));
        }
    }
    calls.push(("savePatternSnapshot", json!([])));
    let replies = rpc.call_batch(&calls).await?;
    for (index, step, note) in add_replies {
        let reply = replies.get(index).ok_or_else(|| {
            SeqApiError::Seq(SeqError::Rpc(format!(
                "addNote({step}, {note}) on channel {}: missing bridge reply",
                req.chan
            )))
        })?;
        let added = expect_bool(&reply.result, "addNote")?;
        if !added {
            return Err(bad_request(format!(
                "addNote rejected step {step} note {note}"
            )));
        }
    }
    state_view_for_phrase(rpc, req.phrase)
        .await
        .map_err(SeqApiError::Seq)
}

/// `POST /api/seq/clear` `{chan?, phrase?}`: clear the deck's pattern in
/// `phrase` (all lanes when `chan` is omitted).
pub async fn clear(rpc: &SeqRpc, req: &ClearReq) -> Result<Value, SeqApiError> {
    let channels: Vec<u8> = match req.chan {
        Some(chan) if chan > 15 => {
            return Err(bad_request(format!("chan {chan} out of range 0..15")));
        }
        Some(chan) => vec![chan],
        None => deck_channels(),
    };
    validate_phrase(rpc, req.phrase).await?;
    for chan in channels {
        if let Some(pattern) = rpc
            .get_pattern(SEQ_SCENE, req.phrase, chan, SEQ_TRACK, SEQ_PATTERN_POSITION)
            .await?
        {
            rpc.call_batch(&[
                ("selectPattern", json!([pattern])),
                ("clearPattern", json!([pattern])),
                ("savePatternSnapshot", json!([])),
            ])
            .await?;
        }
    }
    state_value(rpc, req.phrase).await
}

/// `POST /api/seq/length` `{chan, steps, phrase?}`: set the deck pattern's
/// length in steps via `setBeatsInPattern` (`steps` must be a multiple of the
/// engine's steps-per-beat).  Resets the selected pattern's undo history, as
/// the native pattern editor does after a length change.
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
    validate_phrase(rpc, req.phrase).await?;
    let pattern = ensure_pattern(rpc, req.phrase, req.chan).await?;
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
        rpc.call_batch(&[
            ("selectPattern", json!([pattern])),
            ("setBeatsInPattern", json!([pattern, beats])),
            ("resetPatternSnapshots", json!([])),
        ])
        .await?;
    }
    state_value(rpc, req.phrase).await
}

// ---------------------------------------------------------------------------
// Undo / redo

/// `POST /api/seq/undo` | `POST /api/seq/redo` `{phrase, chan}`.
pub async fn undo(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    undo_redo(rpc, body, false).await
}

pub async fn redo(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    undo_redo(rpc, body, true).await
}

async fn undo_redo(rpc: &SeqRpc, body: &str, redo: bool) -> Result<Value, SeqApiError> {
    let what = if redo { "redo" } else { "undo" };
    let obj = parse_json_object(body, what)?;
    let phrase = body_u8(&obj, "phrase")?;
    let chan = body_u8(&obj, "chan")?;
    validate_chan(chan)?;
    validate_phrase(rpc, phrase).await?;
    let pattern = ensure_pattern(rpc, phrase, chan).await?;
    let op = if redo { "redoPattern" } else { "undoPattern" };
    let replies = rpc
        .call_batch(&[
            ("selectPattern", json!([pattern])),
            (op, json!([])),
        ])
        .await?;
    let changed = expect_bool(&replies[1].result, op)?;
    let view = state_view_for_phrase(rpc, phrase)
        .await
        .map_err(SeqApiError::Seq)?;
    Ok(json!({"ok": true, "changed": changed, "view": view}))
}

// ---------------------------------------------------------------------------
// Timing controls

/// `GET /api/seq/timing`: metronome mode/volume plus swing/quantize from the
/// canonical live deck pattern (first live deck in the active phrase, falling
/// back to phrase 0 / any attached pattern / pattern 0).
pub async fn timing(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    let engine_state = rpc.get_state().await?;
    let count = phrase_count(&engine_state);
    let meta = crate::seq_scenes::read_metadata();
    let active = crate::seq_scenes::resolve_active(&meta, count);
    let channels = deck_channels();
    let pattern = canonical_timing_pattern(&engine_state, active, &channels);
    let replies = rpc
        .call_batch(&[
            ("selectPattern", json!([pattern])),
            ("getMetronomeMode", json!([])),
            ("getMetronomeVolume", json!([])),
            ("getSwingAmount", json!([])),
            ("getSwingDiv", json!([])),
            ("getQuantizeNotes", json!([])),
        ])
        .await?;
    let view = SeqTimingView {
        ok: true,
        metronome_mode: expect_u8(&replies[1].result, "getMetronomeMode")?,
        metronome_volume: expect_f32(&replies[2].result, "getMetronomeVolume")?,
        swing_amount: expect_f32(&replies[3].result, "getSwingAmount")?,
        swing_div: expect_u32(&replies[4].result, "getSwingDiv")?,
        quantize: expect_u8(&replies[5].result, "getQuantizeNotes")?,
    };
    to_value(&view).map_err(SeqApiError::Seq)
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct TimingUpdate {
    metronome_mode: Option<u8>,
    metronome_volume: Option<f32>,
    swing_amount: Option<f32>,
    swing_div: Option<u32>,
    quantize: Option<u8>,
}

fn optional_timing_number(obj: &Value, field: &str) -> Result<Option<f64>, SeqApiError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let Some(n) = value.as_f64() else {
                return Err(bad_request(format!("{field} must be a finite number")));
            };
            if !n.is_finite() {
                return Err(bad_request(format!("{field} must be a finite number")));
            }
            Ok(Some(n))
        }
    }
}

fn optional_timing_integer(obj: &Value, field: &str) -> Result<Option<u64>, SeqApiError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| bad_request(format!("{field} must be a non-negative integer"))),
    }
}

/// Validate the timing POST fields against the engine-observed limits:
/// `metronomeMode` 0..=5 (`METRO_MODE_LAST - 1`), `metronomeVolume` 0..=1,
/// `swingAmount` 0..=1 (per-pattern value has no engine clamp),
/// `swingDiv` 1..=steps_per_beat (checked later), `quantize` 0..=16
/// (0 off, 1 step, N>1 = 1/N step; native UI offers 0,1,2,3,4,6,8).
fn parse_timing_update(obj: &Value) -> Result<TimingUpdate, SeqApiError> {
    let mut update = TimingUpdate::default();
    if let Some(n) = optional_timing_integer(obj, "metronomeMode")? {
        let mode = u8::try_from(n)
            .map_err(|_| bad_request(format!("metronomeMode {n} out of range 0..5")))?;
        if mode > 5 {
            return Err(bad_request(format!(
                "metronomeMode {mode} out of range 0..5"
            )));
        }
        update.metronome_mode = Some(mode);
    }
    if let Some(n) = optional_timing_number(obj, "metronomeVolume")? {
        if !(0.0..=1.0).contains(&n) {
            return Err(bad_request(format!(
                "metronomeVolume {n} out of range 0..1"
            )));
        }
        update.metronome_volume = Some(n as f32);
    }
    if let Some(n) = optional_timing_number(obj, "swingAmount")? {
        if !(0.0..=1.0).contains(&n) {
            return Err(bad_request(format!("swingAmount {n} out of range 0..1")));
        }
        update.swing_amount = Some(n as f32);
    }
    if let Some(n) = optional_timing_integer(obj, "swingDiv")? {
        let div = u32::try_from(n)
            .map_err(|_| bad_request(format!("swingDiv {n} out of range 1..=steps_per_beat")))?;
        if div == 0 {
            return Err(bad_request("swingDiv 0 out of range 1..=steps_per_beat"));
        }
        update.swing_div = Some(div);
    }
    if let Some(n) = optional_timing_integer(obj, "quantize")? {
        let quantize = u8::try_from(n)
            .map_err(|_| bad_request(format!("quantize {n} out of range 0..16")))?;
        if quantize > 16 {
            return Err(bad_request(format!(
                "quantize {quantize} out of range 0..16"
            )));
        }
        update.quantize = Some(quantize);
    }
    Ok(update)
}

fn canonical_timing_pattern(engine_state: &Value, active: u8, channels: &[u8]) -> u32 {
    let count = phrase_count(engine_state);
    if usize::from(active) < count {
        if let Some(pattern) =
            phrase_deck_patterns(engine_state, usize::from(active), channels)
                .into_iter()
                .flatten()
                .next()
        {
            return pattern;
        }
    }
    if count > 0 {
        if let Some(pattern) = phrase_deck_patterns(engine_state, 0, channels)
            .into_iter()
            .flatten()
            .next()
        {
            return pattern;
        }
    }
    all_attached_pattern_ids(engine_state)
        .into_iter()
        .min()
        .unwrap_or(0)
}

fn timing_target_patterns(engine_state: &Value, channels: &[u8], canonical: u32) -> Vec<u32> {
    let count = phrase_count(engine_state);
    let mut targets = Vec::new();
    for phrase in 0..count {
        for &chan in channels {
            if let Some(pattern) = phrase_deck_pattern(engine_state, phrase, chan) {
                if !targets.contains(&pattern) {
                    targets.push(pattern);
                }
            }
        }
    }
    if targets.is_empty() {
        targets.push(canonical);
    } else if !targets.contains(&canonical) {
        targets.push(canonical);
    }
    targets
}

/// `POST /api/seq/timing`: accepts any subset of `metronomeMode`,
/// `metronomeVolume`, `swingAmount`, `swingDiv`, `quantize`; validates them,
/// calls the engine setters, and returns the full timing object read back from
/// the engine getters.  Metronome values are engine-global; swing/quantize are
/// per-pattern in libzynseq, so they are fanned out to every live deck pattern
/// in every phrase (and the canonical pattern is selected for the getter
/// read-back).
pub async fn set_timing(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "timing")?;
    let update = parse_timing_update(&obj)?;
    let engine_state = rpc.get_state().await?;
    let count = phrase_count(&engine_state);
    let meta = crate::seq_scenes::read_metadata();
    let active = crate::seq_scenes::resolve_active(&meta, count);
    let channels = deck_channels();
    let canonical = canonical_timing_pattern(&engine_state, active, &channels);

    if let Some(div) = update.swing_div {
        let ppqn = rpc.get_ppqn().await?;
        let shape = pattern_shape(rpc, canonical, ppqn).await?;
        if shape.steps_per_beat == 0 {
            return Err(SeqApiError::Seq(SeqError::Rpc(format!(
                "pattern {canonical} reports clocks_per_step {} (ppqn {ppqn})",
                shape.clocks_per_step
            ))));
        }
        if div > shape.steps_per_beat {
            return Err(bad_request(format!(
                "swingDiv {div} out of range 1..={}",
                shape.steps_per_beat
            )));
        }
    }

    let mut calls: Vec<(&str, Value)> = Vec::new();
    if let Some(mode) = update.metronome_mode {
        calls.push(("setMetronomeMode", json!([mode])));
    }
    if let Some(volume) = update.metronome_volume {
        calls.push(("setMetronomeVolume", json!([volume])));
    }
    if update.swing_amount.is_some() || update.swing_div.is_some() || update.quantize.is_some() {
        for pattern in timing_target_patterns(&engine_state, &channels, canonical) {
            calls.push(("selectPattern", json!([pattern])));
            if let Some(amount) = update.swing_amount {
                calls.push(("setSwingAmount", json!([amount])));
            }
            if let Some(div) = update.swing_div {
                calls.push(("setSwingDiv", json!([div])));
            }
            if let Some(quantize) = update.quantize {
                calls.push(("setQuantizeNotes", json!([quantize])));
            }
        }
    }
    calls.push(("selectPattern", json!([canonical])));
    calls.push(("getMetronomeMode", json!([])));
    calls.push(("getMetronomeVolume", json!([])));
    calls.push(("getSwingAmount", json!([])));
    calls.push(("getSwingDiv", json!([])));
    calls.push(("getQuantizeNotes", json!([])));
    let replies = rpc.call_batch(&calls).await?;
    let n = replies.len();
    let view = SeqTimingView {
        ok: true,
        metronome_mode: expect_u8(&replies[n - 5].result, "getMetronomeMode")?,
        metronome_volume: expect_f32(&replies[n - 4].result, "getMetronomeVolume")?,
        swing_amount: expect_f32(&replies[n - 3].result, "getSwingAmount")?,
        swing_div: expect_u32(&replies[n - 2].result, "getSwingDiv")?,
        quantize: expect_u8(&replies[n - 1].result, "getQuantizeNotes")?,
    };
    to_value(&view).map_err(SeqApiError::Seq)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timing_update_accepts_valid_subsets_and_rejects_invalid_values() {
        assert_eq!(
            parse_timing_update(&json!({
                "metronomeMode": 1,
                "metronomeVolume": 0.5,
                "swingAmount": 0.25,
                "swingDiv": 2,
                "quantize": 4
            }))
            .unwrap(),
            TimingUpdate {
                metronome_mode: Some(1),
                metronome_volume: Some(0.5),
                swing_amount: Some(0.25),
                swing_div: Some(2),
                quantize: Some(4),
            }
        );
        assert_eq!(
            parse_timing_update(&json!({})).unwrap(),
            TimingUpdate::default()
        );
        // Explicit null behaves like an absent field; unknown keys are ignored.
        assert_eq!(
            parse_timing_update(&json!({"metronomeMode": null, "bogus": 1})).unwrap(),
            TimingUpdate::default()
        );

        for bad in [
            json!({"metronomeMode": 6}),
            json!({"metronomeMode": -1}),
            json!({"metronomeMode": 1.5}),
            json!({"metronomeMode": "1"}),
            json!({"metronomeVolume": -0.1}),
            json!({"metronomeVolume": 1.1}),
            json!({"metronomeVolume": "loud"}),
            json!({"swingAmount": -0.1}),
            json!({"swingAmount": 1.1}),
            json!({"swingAmount": "half"}),
            json!({"swingDiv": 0}),
            json!({"swingDiv": -1}),
            json!({"swingDiv": 1.5}),
            json!({"quantize": 17}),
            json!({"quantize": -1}),
            json!({"quantize": 2.5}),
        ] {
            assert!(
                matches!(parse_timing_update(&bad), Err(SeqApiError::BadRequest(_))),
                "expected 400 for {bad}"
            );
        }
    }

    #[test]
    fn note_batch_validation_checks_pitch_velocity_and_duration() {
        let ok = NoteEditReq {
            step: 3,
            note: 64,
            velocity: Some(90),
            duration: Some(4.0),
            offset: Some(0.5),
            remove: false,
        };
        assert_eq!(validate_note_edit(&ok).unwrap(), (90, 4.0, 0.5));
        let defaults = NoteEditReq {
            step: 0,
            note: 60,
            velocity: None,
            duration: None,
            offset: None,
            remove: true,
        };
        assert_eq!(validate_note_edit(&defaults).unwrap(), (100, 1.0, 0.0));
        for bad in [
            NoteEditReq { note: 128, ..ok },
            NoteEditReq { velocity: Some(128), ..ok },
            NoteEditReq { duration: Some(0.0), ..ok },
            NoteEditReq { duration: Some(f32::NAN), ..ok },
            NoteEditReq { duration: Some(1025.0), ..ok },
            NoteEditReq { offset: Some(-0.1), ..ok },
            NoteEditReq { offset: Some(1.0), ..ok },
            NoteEditReq { offset: Some(f32::NAN), ..ok },
        ] {
            assert!(matches!(
                validate_note_edit(&bad),
                Err(SeqApiError::BadRequest(_))
            ));
        }
    }

    #[test]
    fn phrase_query_accepts_only_decimal_u8_values() {
        assert_eq!(parse_phrase_query(None).unwrap(), None);
        assert_eq!(parse_phrase_query(Some("")).unwrap(), None);
        assert_eq!(parse_phrase_query(Some("phrase=0")).unwrap(), Some(0));
        assert_eq!(
            parse_phrase_query(Some("other=1&phrase=15")).unwrap(),
            Some(15)
        );
        for bad in ["phrase=", "phrase=+1", "phrase=-1", "phrase=256", "phrase=abc"] {
            assert!(
                matches!(
                    parse_phrase_query(Some(bad)),
                    Err(SeqApiError::BadRequest(_))
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn json_body_helpers_report_json_validation_errors() {
        assert_eq!(parse_json_object("", "test").unwrap(), json!({}));
        assert_eq!(
            parse_json_object("{\"index\": 2}", "test").unwrap(),
            json!({"index": 2})
        );
        assert!(matches!(
            parse_json_object("{not json", "test"),
            Err(SeqApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_json_object("[1]", "test"),
            Err(SeqApiError::BadRequest(_))
        ));
        let obj = json!({"index": 255, "label": "x"});
        assert_eq!(body_u8(&obj, "index").unwrap(), 255);
        assert!(matches!(body_u8(&obj, "missing"), Err(SeqApiError::BadRequest(_))));
        assert!(matches!(
            body_u8(&json!({"index": 256}), "index"),
            Err(SeqApiError::BadRequest(_))
        ));
        assert_eq!(
            body_optional_string(&obj, "label").unwrap(),
            Some("x".to_string())
        );
        assert_eq!(body_optional_string(&obj, "missing").unwrap(), None);
        assert!(matches!(
            body_optional_string(&json!({"label": 5}), "label"),
            Err(SeqApiError::BadRequest(_))
        ));
    }
}
