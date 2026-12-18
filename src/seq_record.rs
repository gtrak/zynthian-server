//! Server-side MIDI recording into the selected scene/phrase.
//!
//! Capture path:
//! * `jack.rs` copies every channel message actually written to `midi_out`
//!   (both queued `/ws/midi` notes and RT-routed hardware/Launchpad notes)
//!   into a lock-free queue while recording is armed.
//! * Raw hardware taps whose capture has no active RT `RouteRule` and is not a
//!   Launchpad or owned MPK mini play are parsed directly here (the native
//!   router owns those notes).  Captures with an RT rule, a Launchpad
//!   transform or an MPK transform are skipped so their transformed output is
//!   only recorded once (from the RT record queue).
//!
//! A 5 ms background task drains the queue/taps, tracks held notes per
//! `(chan, note)` and turns note-offs into quantized step/duration notes.  On
//! `stop` the take is finalized into the phrase's deck patterns over an
//! ordered bridge batch (`selectPattern`, optional `clearPattern`, `addNote`,
//! `savePatternSnapshot`) so undo/redo sees the whole take.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::jack::{DeviceKind, JackBridge, TapEvent};
use crate::seq_api::{self, SeqApiError, SeqStateView, bad_request, parse_json_object, to_value};
use crate::seq_rpc::{SeqError, SeqReply, SeqRpc, expect_bool};
use crate::seq_scenes;

/// Record queue drain interval (also bounds capture latency).
const DRAIN_INTERVAL: Duration = Duration::from_millis(5);
/// Default pattern shape when the engine view has no usable lane shape.
const DEFAULT_STEPS: u32 = 16;
const DEFAULT_STEPS_PER_BEAT: u32 = 4;
/// Quantize values accepted by `POST /api/seq/record` (grid in engine steps;
/// fractional values below 1 allow sub-step 1/32 and 1/64 quantization).
const QUANTIZE_CHOICES: [f64; 9] = [0.25, 0.5, 1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 16.0];

fn matches_quantize_choice(value: f64) -> bool {
    value.is_finite() && QUANTIZE_CHOICES.iter().any(|v| (v - value).abs() < 1e-9)
}

// ---------------------------------------------------------------------------
// Status

#[derive(Clone, Debug, PartialEq)]
pub struct RecordStatus {
    pub recording: bool,
    pub phrase: u8,
    pub chan: Option<u8>,
    pub count_in: u8,
    pub quantize: f64,
    pub replace: bool,
    pub recorded: u16,
    pub elapsed_secs: f32,
}

impl Default for RecordStatus {
    fn default() -> Self {
        Self {
            recording: false,
            phrase: 0,
            chan: None,
            count_in: 0,
            quantize: 1.0,
            replace: false,
            recorded: 0,
            elapsed_secs: 0.0,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordStatusView {
    ok: bool,
    recording: bool,
    phrase: u8,
    chan: Option<u8>,
    count_in: u8,
    quantize: f64,
    replace: bool,
    recorded: u16,
    elapsed_secs: f32,
    /// Quantized take preview (completed + held notes) while recording.
    notes: Vec<TakeNote>,
}

impl RecordStatusView {
    fn new(ok: bool, status: &RecordStatus, notes: Vec<TakeNote>) -> Self {
        Self {
            ok,
            recording: status.recording,
            phrase: status.phrase,
            chan: status.chan,
            count_in: status.count_in,
            quantize: status.quantize,
            replace: status.replace,
            recorded: status.recorded,
            elapsed_secs: status.elapsed_secs,
            notes,
        }
    }
}

fn status_json(ok: bool, status: &RecordStatus) -> Value {
    serde_json::to_value(RecordStatusView::new(ok, status, Vec::new()))
        .unwrap_or_else(|_| json!({"ok": ok}))
}

// ---------------------------------------------------------------------------
// Pure MIDI parsing / quantization / duration helpers

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteEvent {
    On { chan: u8, note: u8, velocity: u8 },
    Off { chan: u8, note: u8 },
    /// CC 123 (all notes off) / CC 120 (all sound off) on one channel.
    ClearChannel { chan: u8 },
}

/// Parse a channel-voice message into the recorder's note events.  CCs other
/// than 120/123, SysEx and all other messages are ignored.
pub fn parse_midi_event(bytes: &[u8]) -> Option<NoteEvent> {
    if bytes.len() < 2 {
        return None;
    }
    let status = bytes[0];
    if !(0x80..0xF0).contains(&status) {
        return None;
    }
    let kind = status & 0xF0;
    let chan = status & 0x0F;
    match kind {
        0x80 => {
            if bytes.len() < 3 {
                return None;
            }
            Some(NoteEvent::Off {
                chan,
                note: bytes[1] & 0x7F,
            })
        }
        0x90 => {
            if bytes.len() < 3 {
                return None;
            }
            let note = bytes[1] & 0x7F;
            let velocity = bytes[2] & 0x7F;
            if velocity == 0 {
                Some(NoteEvent::Off { chan, note })
            } else {
                Some(NoteEvent::On {
                    chan,
                    note,
                    velocity,
                })
            }
        }
        0xB0 => {
            if bytes.len() < 3 {
                return None;
            }
            let controller = bytes[1] & 0x7F;
            (controller == 120 || controller == 123).then_some(NoteEvent::ClearChannel { chan })
        }
        _ => None,
    }
}

/// Quantize `raw_step` to the grid and wrap it into the lane length, splitting
/// the wrapped result into an integer step and a fractional sub-step offset.
pub fn quantize_start(raw_step: f64, quantize: f64, lane_steps: u32) -> (u32, f32) {
    let lane = lane_steps.max(1);
    let grid = if quantize.is_finite() && quantize > 0.0 {
        quantize
    } else {
        1.0
    };
    let raw = if raw_step.is_finite() && raw_step > 0.0 {
        raw_step
    } else {
        0.0
    };
    let quantized = (raw / grid).round() * grid;
    let wrapped = quantized.rem_euclid(f64::from(lane));
    let mut step = wrapped.floor() as u32;
    let mut offset = (wrapped - f64::from(step)) as f32;
    if offset < 1e-4 {
        offset = 0.0;
    } else if offset > 0.9999 {
        step = (step + 1) % lane;
        offset = 0.0;
    }
    (step.min(lane - 1), offset.clamp(0.0, 0.999))
}

/// Quantize `raw_step` to the grid and wrap it into the lane length (integer
/// step only; used by tests that do not need the sub-step offset).
pub fn quantize_step(raw_step: f64, quantize: f64, lane_steps: u32) -> u32 {
    quantize_start(raw_step, quantize, lane_steps).0
}

/// Quantize a note's start and end to the grid: both boundaries round to the
/// nearest grid line, the start wraps into the lane (integer step + sub-step
/// offset), and the span is at least one grid unit (clamped to the lane).
/// The returned duration is therefore always a grid multiple.
pub fn quantize_note(
    raw_start_step: f64,
    raw_end_step: f64,
    quantize: f64,
    lane_steps: u32,
) -> (u32, f32, f32) {
    let lane = f64::from(lane_steps.max(1));
    let grid = if quantize.is_finite() && quantize > 0.0 {
        quantize.min(lane)
    } else {
        1.0_f64.min(lane)
    };
    let start_raw = if raw_start_step.is_finite() && raw_start_step > 0.0 {
        raw_start_step
    } else {
        0.0
    };
    let end_raw = if raw_end_step.is_finite() && raw_end_step > start_raw {
        raw_end_step
    } else {
        start_raw
    };
    let start_units = (start_raw / grid).round();
    let mut end_units = (end_raw / grid).round();
    if end_units <= start_units {
        end_units = start_units + 1.0;
    }
    let start_q = start_units * grid;
    let wrapped = start_q.rem_euclid(lane);
    let mut step = wrapped.floor() as u32;
    let mut offset = (wrapped - f64::from(step)) as f32;
    if offset < 1e-4 {
        offset = 0.0;
    } else if offset > 0.9999 {
        step = (step + 1) % (lane as u32);
        offset = 0.0;
    }
    let unit = grid.min(lane);
    let span = ((end_units - start_units) * grid).min(lane).max(unit);
    (
        step.min(lane as u32 - 1),
        offset.clamp(0.0, 0.999),
        (span * 1e6).round() as f32 / 1e6,
    )
}

// ---------------------------------------------------------------------------
// Take model

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LaneShape {
    chan: u8,
    steps: u32,
    steps_per_beat: u32,
}

impl LaneShape {
    fn fallback(chan: u8) -> Self {
        Self {
            chan,
            steps: DEFAULT_STEPS,
            steps_per_beat: DEFAULT_STEPS_PER_BEAT,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct HeldNote {
    started_secs: f64,
    velocity: u8,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeNote {
    pub chan: u8,
    pub step: u32,
    pub note: u8,
    pub velocity: u8,
    pub duration: f32,
    /// Sub-step start offset (fraction of one engine step).
    pub offset: f32,
}

struct ActiveTake {
    phrase: u8,
    chan: Option<u8>,
    count_in: u8,
    quantize: f64,
    replace: bool,
    started_at: Instant,
    tempo: f64,
    bpb: u8,
    shapes: Vec<LaneShape>,
    channels: Vec<u8>,
    held: BTreeMap<(u8, u8), HeldNote>,
    notes: Vec<TakeNote>,
}

impl ActiveTake {
    fn elapsed_secs(&self, now: Instant) -> f64 {
        now.saturating_duration_since(self.started_at)
            .as_secs_f64()
    }

    fn tempo(&self) -> f64 {
        if self.tempo.is_finite() && self.tempo > 0.0 {
            self.tempo
        } else {
            120.0
        }
    }

    fn bpb(&self) -> f64 {
        if self.bpb > 0 {
            f64::from(self.bpb)
        } else {
            4.0
        }
    }

    fn count_in_secs(&self) -> f64 {
        f64::from(self.count_in) * self.bpb() * 60.0 / self.tempo()
    }

    fn shape_for(&self, chan: u8) -> LaneShape {
        self.shapes
            .iter()
            .find(|shape| shape.chan == chan)
            .copied()
            .map(|shape| {
                let mut shape = shape;
                if shape.steps == 0 {
                    shape.steps = DEFAULT_STEPS;
                }
                if shape.steps_per_beat == 0 {
                    shape.steps_per_beat = DEFAULT_STEPS_PER_BEAT;
                }
                shape
            })
            .unwrap_or_else(|| LaneShape::fallback(chan))
    }

    fn step_secs(&self, chan: u8) -> f64 {
        let shape = self.shape_for(chan);
        60.0 / self.tempo() / f64::from(shape.steps_per_beat.max(1))
    }

    fn accepts_chan(&self, chan: u8) -> bool {
        self.channels.contains(&chan) && self.chan.is_none_or(|only| only == chan)
    }

    fn complete_held(&mut self, chan: u8, note: u8, held: HeldNote, elapsed: f64) {
        let shape = self.shape_for(chan);
        let step_secs = self.step_secs(chan);
        // Timestamps are relative to transport start (which is the record
        // start); count-in only gates which events are accepted, so recorded
        // steps stay aligned with the audible playhead.
        let raw_start = held.started_secs / step_secs;
        let raw_end = elapsed.max(held.started_secs) / step_secs;
        let (step, offset, duration) =
            quantize_note(raw_start, raw_end, self.quantize, shape.steps);
        self.notes.push(TakeNote {
            chan,
            step,
            note,
            velocity: held.velocity,
            duration,
            offset,
        });
    }

    fn finish_held(&mut self, chan: Option<u8>, elapsed: f64) {
        let keys: Vec<(u8, u8)> = self
            .held
            .keys()
            .copied()
            .filter(|(held_chan, _)| chan.is_none_or(|only| only == *held_chan))
            .collect();
        for key in keys {
            if let Some(held) = self.held.remove(&key) {
                self.complete_held(key.0, key.1, held, elapsed);
            }
        }
    }

    fn finish_all(&mut self, now: Instant) {
        let elapsed = self.elapsed_secs(now);
        self.finish_held(None, elapsed);
    }

    /// Quantized preview of the take: completed notes plus currently held
    /// notes, using the same dedupe/sort key as finalization.
    fn preview_notes(&self, now: Instant) -> Vec<TakeNote> {
        let elapsed = self.elapsed_secs(now);
        let mut notes = self.notes.clone();
        for ((chan, note), held) in &self.held {
            if !self.accepts_chan(*chan) {
                continue;
            }
            let shape = self.shape_for(*chan);
            let step_secs = self.step_secs(*chan);
            let (step, offset, duration) = quantize_note(
                held.started_secs / step_secs,
                elapsed.max(held.started_secs) / step_secs,
                self.quantize,
                shape.steps,
            );
            notes.push(TakeNote {
                chan: *chan,
                step,
                note: *note,
                velocity: held.velocity,
                duration,
                offset,
            });
        }
        normalize_take_notes(&notes)
    }

    /// Apply one observed event.  Events before the count-in are ignored;
    /// held notes are completed on note-off, CC 120/123, or take stop.
    fn apply(&mut self, event: NoteEvent, now: Instant) {
        match event {
            NoteEvent::ClearChannel { chan } => {
                let elapsed = self.elapsed_secs(now);
                self.finish_held(Some(chan), elapsed);
            }
            NoteEvent::On {
                chan,
                note,
                velocity,
            } => {
                if !self.accepts_chan(chan) {
                    return;
                }
                let elapsed = self.elapsed_secs(now);
                if elapsed < self.count_in_secs() {
                    return;
                }
                self.held.insert(
                    (chan, note),
                    HeldNote {
                        started_secs: elapsed,
                        velocity: velocity.clamp(1, 127),
                    },
                );
            }
            NoteEvent::Off { chan, note } => {
                if !self.accepts_chan(chan) {
                    return;
                }
                let elapsed = self.elapsed_secs(now);
                if elapsed < self.count_in_secs() {
                    return;
                }
                let Some(held) = self.held.remove(&(chan, note)) else {
                    return;
                };
                self.complete_held(chan, note, held, elapsed);
            }
        }
    }
}

fn lane_shapes_from_view(view: &SeqStateView, channels: &[u8]) -> Vec<LaneShape> {
    channels
        .iter()
        .map(|&chan| {
            view.decks
                .iter()
                .find(|deck| deck.chan == chan)
                .map(|deck| LaneShape {
                    chan,
                    steps: if deck.steps > 0 {
                        deck.steps
                    } else {
                        DEFAULT_STEPS
                    },
                    steps_per_beat: if deck.steps_per_beat > 0 {
                        deck.steps_per_beat
                    } else {
                        DEFAULT_STEPS_PER_BEAT
                    },
                })
                .unwrap_or_else(|| LaneShape::fallback(chan))
        })
        .collect()
}

/// Deduplicate by `(chan, step, note)` (last take wins) and sort
/// deterministically by that key.
pub fn normalize_take_notes(notes: &[TakeNote]) -> Vec<TakeNote> {
    let mut map: BTreeMap<(u8, u32, u8), TakeNote> = BTreeMap::new();
    for note in notes {
        map.insert((note.chan, note.step, note.note), note.clone());
    }
    map.into_values().collect()
}

/// Merge browser-recorded client notes after server-captured notes so client
/// timing wins on the same `(chan, step, note)`, filtering to accepted
/// channels and clamping to each lane's shape.
fn merge_client_notes(take: &ActiveTake, client_notes: Vec<TakeNote>) -> Vec<TakeNote> {
    let mut combined = take.notes.clone();
    for mut note in client_notes {
        if !take.accepts_chan(note.chan) {
            continue;
        }
        let shape = take.shape_for(note.chan);
        let lane = shape.steps.max(1);
        note.step %= lane;
        note.duration = note.duration.clamp(0.001, lane as f32);
        note.offset = if note.offset.is_finite() {
            note.offset.clamp(0.0, 0.999)
        } else {
            0.0
        };
        combined.push(note);
    }
    normalize_take_notes(&combined)
}

pub fn channels_with_notes(notes: &[TakeNote]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    for note in notes {
        if !out.contains(&note.chan) {
            out.push(note.chan);
        }
    }
    out.sort_unstable();
    out
}

// ---------------------------------------------------------------------------
// Finalize request planning

/// Ordered bridge calls for one channel's take: select the target pattern,
/// optionally clear it, add every note, then snapshot for undo/redo.
pub fn batch_calls_for_channel(
    pattern: u32,
    replace: bool,
    notes: &[TakeNote],
) -> Vec<(&'static str, Value)> {
    let mut calls: Vec<(&'static str, Value)> = Vec::with_capacity(notes.len() + 3);
    calls.push(("selectPattern", json!([pattern])));
    if replace {
        calls.push(("clearPattern", json!([pattern])));
    }
    for note in notes {
        calls.push((
            "addNote",
            json!([note.step, note.note, note.velocity, note.duration, note.offset]),
        ));
    }
    calls.push(("savePatternSnapshot", json!([])));
    calls
}

/// Index of the first `addNote` reply within a channel batch.
pub fn first_add_reply_index(replace: bool) -> usize {
    1 + usize::from(replace)
}

/// Verify every `addNote` reply is `true`; engine rejections become a bridge
/// (502) error naming the offending note.
pub fn verify_add_replies(
    replies: &[SeqReply],
    replace: bool,
    notes: &[TakeNote],
    chan: u8,
) -> Result<(), SeqApiError> {
    let first = first_add_reply_index(replace);
    for (offset, note) in notes.iter().enumerate() {
        let reply = replies.get(first + offset).ok_or_else(|| {
            SeqApiError::Seq(SeqError::Rpc(format!(
                "addNote({}, {}, {}) on channel {chan}: missing bridge reply",
                note.step, note.note, note.velocity
            )))
        })?;
        let added = expect_bool(&reply.result, "addNote")?;
        if !added {
            return Err(SeqApiError::Seq(SeqError::Rpc(format!(
                "addNote rejected step {} note {} on channel {chan}",
                note.step, note.note
            ))));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Request parsing

#[derive(Clone, Copy, Debug, PartialEq)]
struct StartConfig {
    phrase: u8,
    chan: Option<u8>,
    count_in: u8,
    quantize: f64,
    replace: bool,
    /// Browser records its own keyboard notes client-side and submits them
    /// on stop; RT capture still records hardware/routed MIDI but skips
    /// browser-queued `tx_synth` notes to avoid duplicates.
    client_capture: bool,
}

#[derive(Clone, Debug, PartialEq)]
enum RecordRequest {
    Start(StartConfig),
    Stop { notes: Vec<TakeNote> },
    Cancel,
}

fn optional_u64(obj: &Value, field: &str) -> Result<Option<u64>, SeqApiError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| bad_request(format!("{field} must be a non-negative integer"))),
    }
}

fn parse_start_config(obj: &Value) -> Result<StartConfig, SeqApiError> {
    let phrase = match optional_u64(obj, "phrase")? {
        None => 0,
        Some(n) => u8::try_from(n)
            .map_err(|_| bad_request(format!("phrase {n} out of range 0..255")))?,
    };
    let chan = match optional_u64(obj, "chan")? {
        None => None,
        Some(n) => {
            let chan = u8::try_from(n)
                .map_err(|_| bad_request(format!("chan {n} out of range 0..15")))?;
            if chan > 15 {
                return Err(bad_request(format!("chan {chan} out of range 0..15")));
            }
            Some(chan)
        }
    };
    let count_in = match optional_u64(obj, "countIn")? {
        None => 0,
        Some(n) => {
            let value = u8::try_from(n)
                .map_err(|_| bad_request(format!("countIn {n} out of range 0..4")))?;
            if value > 4 {
                return Err(bad_request(format!("countIn {value} out of range 0..4")));
            }
            value
        }
    };
    let quantize = match obj.get("quantize") {
        None | Some(Value::Null) => 1.0,
        Some(Value::Number(n)) => {
            let value = n
                .as_f64()
                .ok_or_else(|| bad_request("quantize must be a number"))?;
            if !matches_quantize_choice(value) {
                return Err(bad_request(format!(
                    "quantize {value} must be one of 0.25, 0.5, 1, 2, 3, 4, 6, 8, 16"
                )));
            }
            value
        }
        Some(_) => return Err(bad_request("quantize must be a number")),
    };
    let replace = match obj.get("replace") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(bad_request("replace must be a boolean")),
    };
    let client_capture = match obj.get("clientCapture") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(bad_request("clientCapture must be a boolean")),
    };
    Ok(StartConfig {
        phrase,
        chan,
        count_in,
        quantize,
        replace,
        client_capture,
    })
}

/// Parse browser-recorded notes sent with `action:"stop"` (client-side
/// capture).  Entries are validated and clamped defensively; malformed entries
/// are a 400 so a buggy client cannot silently corrupt a take.
fn parse_client_notes(obj: &Value) -> Result<Vec<TakeNote>, SeqApiError> {
    let Some(value) = obj.get("notes") else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let entries = value
        .as_array()
        .ok_or_else(|| bad_request("notes must be an array"))?;
    if entries.len() > 4096 {
        return Err(bad_request("client notes batch too large (max 4096)"));
    }
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        if !entry.is_object() {
            return Err(bad_request("each note must be an object"));
        }
        let chan = optional_u64(entry, "chan")?
            .ok_or_else(|| bad_request("note chan is required"))?;
        let chan = u8::try_from(chan)
            .map_err(|_| bad_request(format!("note chan {chan} out of range 0..15")))?;
        if chan > 15 {
            return Err(bad_request(format!("note chan {chan} out of range 0..15")));
        }
        let step = optional_u64(entry, "step")?
            .ok_or_else(|| bad_request("note step is required"))?;
        let step = u32::try_from(step)
            .map_err(|_| bad_request(format!("note step {step} out of range")))?;
        if step > 4095 {
            return Err(bad_request(format!("note step {step} out of range 0..4095")));
        }
        let note = optional_u64(entry, "note")?
            .ok_or_else(|| bad_request("note pitch is required"))?;
        let note = u8::try_from(note)
            .map_err(|_| bad_request(format!("note pitch {note} out of range 0..127")))?;
        if note > 127 {
            return Err(bad_request(format!("note pitch {note} out of range 0..127")));
        }
        let velocity = optional_u64(entry, "velocity")?.unwrap_or(100);
        let velocity = u8::try_from(velocity)
            .map_err(|_| bad_request(format!("note velocity {velocity} out of range 0..127")))?
            .clamp(1, 127);
        let duration_raw = match entry.get("duration") {
            Some(Value::Number(n)) => n
                .as_f64()
                .ok_or_else(|| bad_request("note duration must be a number"))?,
            _ => return Err(bad_request("note duration is required")),
        };
        if !duration_raw.is_finite() || !(0.0 < duration_raw && duration_raw <= 1024.0) {
            return Err(bad_request(format!(
                "note duration {duration_raw} out of range (0, 1024]"
            )));
        }
        let offset_raw = match entry.get("offset") {
            None | Some(Value::Null) => 0.0,
            Some(Value::Number(n)) => n
                .as_f64()
                .ok_or_else(|| bad_request("note offset must be a number"))?,
            Some(_) => return Err(bad_request("note offset must be a number")),
        };
        if !offset_raw.is_finite() || !(0.0..1.0).contains(&offset_raw) {
            return Err(bad_request(format!(
                "note offset {offset_raw} out of range [0, 1)"
            )));
        }
        out.push(TakeNote {
            chan,
            step,
            note,
            velocity,
            duration: duration_raw as f32,
            offset: offset_raw as f32,
        });
    }
    Ok(out)
}

fn parse_record_request(raw: &str) -> Result<RecordRequest, SeqApiError> {
    let obj = parse_json_object(raw, "record")?;
    let action = match obj.get("action") {
        Some(Value::String(action)) if !action.trim().is_empty() => action.trim(),
        Some(Value::String(_)) => return Err(bad_request("action must not be empty")),
        Some(_) => return Err(bad_request("action must be a string")),
        None => return Err(bad_request("action is required")),
    };
    match action {
        "start" => Ok(RecordRequest::Start(parse_start_config(&obj)?)),
        "stop" => Ok(RecordRequest::Stop {
            notes: parse_client_notes(&obj)?,
        }),
        "cancel" => Ok(RecordRequest::Cancel),
        other => Err(bad_request(format!(
            "unknown action '{other}' (expected start|stop|cancel)"
        ))),
    }
}

// ---------------------------------------------------------------------------
// Handle + slot

struct RecordInner {
    status: RecordStatus,
    take: Option<ActiveTake>,
}

fn status_locked(inner: &RecordInner) -> RecordStatus {
    let mut status = inner.status.clone();
    if let Some(take) = &inner.take {
        status.recording = true;
        status.elapsed_secs = take.elapsed_secs(Instant::now()) as f32;
        status.recorded = take.notes.len().min(usize::from(u16::MAX)) as u16;
    }
    status
}

pub struct RecordHandle {
    bridge: Arc<JackBridge>,
    seq: Arc<SeqRpc>,
    inner: Mutex<RecordInner>,
    /// Last status pushed to browser subscribers (dedupe).
    published: Mutex<Option<Value>>,
    /// Serializes start/stop/cancel requests across engine awaits; the
    /// background task only ever takes `inner` for short sync sections.
    op_lock: tokio::sync::Mutex<()>,
    /// Wakes the drain task when recording arms/disarms so it switches
    /// between the 5 ms armed cadence and the 10 Hz idle cadence at once.
    wake: tokio::sync::Notify,
}

impl RecordHandle {
    pub fn new(bridge: Arc<JackBridge>, seq: Arc<SeqRpc>) -> Self {
        Self {
            bridge,
            seq,
            inner: Mutex::new(RecordInner {
                status: RecordStatus::default(),
                take: None,
            }),
            published: Mutex::new(None),
            op_lock: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RecordInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> RecordStatus {
        status_locked(&self.lock())
    }

    fn is_recording(&self) -> bool {
        let inner = self.lock();
        inner.status.recording && inner.take.is_some()
    }

    /// Push the current status when it changed (start/stop/cancel, captured
    /// note event) so browsers no longer poll `/api/seq/record`.
    fn publish_status(&self) {
        let Ok(view) = self.get() else {
            return;
        };
        let mut last = self
            .published
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if last.as_ref() == Some(&view) {
            return;
        }
        *last = Some(view.clone());
        drop(last);
        crate::events::publish(json!({"type": "record", "status": view}));
    }

    /// `GET /api/seq/record`.
    pub fn get(&self) -> Result<Value, SeqApiError> {
        let inner = self.lock();
        let status = status_locked(&inner);
        let notes = inner
            .take
            .as_ref()
            .map(|take| take.preview_notes(Instant::now()))
            .unwrap_or_default();
        to_value(&RecordStatusView::new(true, &status, notes)).map_err(SeqApiError::Seq)
    }

    /// `POST /api/seq/record` dispatch.
    pub async fn post(&self, body: &str) -> Result<Value, SeqApiError> {
        match parse_record_request(body)? {
            RecordRequest::Start(config) => self.start(config).await,
            RecordRequest::Stop { notes } => self.stop(notes).await,
            RecordRequest::Cancel => self.cancel().await,
        }
    }

    async fn start(&self, config: StartConfig) -> Result<Value, SeqApiError> {
        let _op = self.op_lock.lock().await;
        if self.is_recording() {
            return Err(bad_request("recording is already in progress"));
        }
        let channels = seq_api::deck_channels();
        if channels.is_empty() {
            return Err(bad_request("no live decks to record into"));
        }
        seq_api::validate_phrase(&self.seq, config.phrase).await?;
        // Use the instant captured right after the transport/play-state batch
        // so recorded timestamps align with the engine's playback start (not
        // with the later state-view round trip).
        let (view, started_at) = seq_scenes::play_phrase_started(&self.seq, config.phrase).await?;
        let tempo = if view.tempo.is_finite() && view.tempo > 0.0 {
            view.tempo
        } else {
            120.0
        };
        let bpb = if view.bpb > 0 { view.bpb } else { 4 };
        let shapes = lane_shapes_from_view(&view, &channels);
        let take = ActiveTake {
            phrase: config.phrase,
            chan: config.chan,
            count_in: config.count_in,
            quantize: config.quantize,
            replace: config.replace,
            started_at,
            tempo,
            bpb,
            shapes,
            channels,
            held: BTreeMap::new(),
            notes: Vec::new(),
        };
        {
            let mut inner = self.lock();
            inner.status = RecordStatus {
                recording: true,
                phrase: config.phrase,
                chan: config.chan,
                count_in: config.count_in,
                quantize: config.quantize,
                replace: config.replace,
                recorded: 0,
                elapsed_secs: 0.0,
            };
            inner.take = Some(take);
        }
        self.bridge
            .set_recording_mode(true, !config.client_capture);
        self.wake.notify_one();
        self.publish_status();
        self.get()
    }

    async fn stop(&self, client_notes: Vec<TakeNote>) -> Result<Value, SeqApiError> {
        let _op = self.op_lock.lock().await;
        let (take, status) = {
            let mut inner = self.lock();
            if !inner.status.recording || inner.take.is_none() {
                let status = status_locked(&inner);
                drop(inner);
                self.bridge.set_recording(false);
                self.wake.notify_one();
                self.publish_status();
                let mut reply = status_json(true, &status);
                if let Some(obj) = reply.as_object_mut() {
                    obj.insert("recorded".into(), json!(0));
                    obj.insert("channels".into(), json!([]));
                    obj.insert("view".into(), Value::Null);
                }
                return Ok(reply);
            }
            let mut take = inner.take.take();
            let stop_now = Instant::now();
            if let Some(active) = take.as_mut() {
                // Held notes end at the stop instant (quantized duration)
                // instead of disappearing from the take.
                active.finish_all(stop_now);
            }
            inner.status.recording = false;
            let status = if let Some(take) = take.as_ref() {
                inner.status.phrase = take.phrase;
                inner.status.chan = take.chan;
                inner.status.count_in = take.count_in;
                inner.status.quantize = take.quantize;
                inner.status.replace = take.replace;
                inner.status.elapsed_secs = take.elapsed_secs(stop_now) as f32;
                inner.status.recorded = take.notes.len().min(usize::from(u16::MAX)) as u16;
                status_locked(&inner)
            } else {
                status_locked(&inner)
            };
            (take, status)
        };
        // Never leave the RT capture armed, even if finalization fails.
        self.bridge.set_recording(false);
        self.wake.notify_one();
        let Some(take) = take else {
            return Ok(status_json(true, &status));
        };

        let phrase = take.phrase;
        let notes = merge_client_notes(&take, client_notes);
        let recorded = notes.len().min(usize::from(u16::MAX)) as u16;
        let channels = channels_with_notes(&notes);

        if let Err(err) = self.finalize(&take, &notes).await {
            {
                let mut inner = self.lock();
                inner.status.recorded = 0;
                inner.status.elapsed_secs = 0.0;
            }
            self.publish_status();
            return Err(err);
        }
        {
            let mut inner = self.lock();
            inner.status.recorded = recorded;
        }
        self.publish_status();
        let view = seq_api::state_view_for_phrase(&self.seq, phrase)
            .await
            .map_err(SeqApiError::Seq)?;
        let mut reply = status_json(true, &status);
        if let Some(obj) = reply.as_object_mut() {
            obj.insert("recorded".into(), json!(recorded));
            obj.insert("phrase".into(), json!(phrase));
            obj.insert("channels".into(), json!(channels));
            obj.insert("view".into(), to_value(&view).map_err(SeqApiError::Seq)?);
        }
        Ok(reply)
    }

    async fn cancel(&self) -> Result<Value, SeqApiError> {
        let _op = self.op_lock.lock().await;
        self.bridge.set_recording(false);
        self.wake.notify_one();
        let status = {
            let mut inner = self.lock();
            inner.take = None;
            inner.status.recording = false;
            inner.status.recorded = 0;
            inner.status.elapsed_secs = 0.0;
            status_locked(&inner)
        };
        self.publish_status();
        Ok(status_json(true, &status))
    }

    /// Cancel an active take (used by scene/transport routes so changing
    /// scenes cannot leave a stale capture armed); no-op when idle.
    pub async fn cancel_if_recording(&self) {
        if !self.is_recording() {
            return;
        }
        let _ = self.cancel().await;
    }

    async fn finalize(&self, take: &ActiveTake, notes: &[TakeNote]) -> Result<(), SeqApiError> {
        let mut by_channel: BTreeMap<u8, Vec<TakeNote>> = BTreeMap::new();
        for note in notes {
            by_channel.entry(note.chan).or_default().push(note.clone());
        }
        for (chan, notes) in by_channel {
            let pattern = seq_api::ensure_pattern(&self.seq, take.phrase, chan).await?;
            let calls = batch_calls_for_channel(pattern, take.replace, &notes);
            let replies = self.seq.call_batch(&calls).await?;
            verify_add_replies(&replies, take.replace, &notes, chan)?;
        }
        Ok(())
    }

    /// Observe a parsed event (called from the background task only while a
    /// take is active).
    fn observe(&self, event: NoteEvent, now: Instant) {
        {
            let mut inner = self.lock();
            if !inner.status.recording {
                return;
            }
            if let Some(take) = inner.take.as_mut() {
                take.apply(event, now);
            }
        }
        self.publish_status();
    }
}

// ---------------------------------------------------------------------------
// Background capture task

/// True when a persisted route rule with a real deck channel owns `capture`
/// in the RT callback (its transformed output is captured from `midi_out`).
fn capture_has_rt_rule(rules: &[crate::RouteRule], capture: u8) -> bool {
    rules
        .iter()
        .any(|rule| rule.dev == capture && (0..=15).contains(&rule.chan))
}

/// Raw tap events are only parsed for non-Launchpad, non-MPK captures without
/// an RT route rule.
fn raw_tap_eligible(kind: DeviceKind, has_rt_rule: bool, is_mpk: bool) -> bool {
    kind == DeviceKind::None && !has_rt_rule && !is_mpk
}

fn drain_record_queue(handle: &RecordHandle, bridge: &Arc<JackBridge>) {
    let mut changed = false;
    {
        let mut inner = handle.lock();
        let recording = inner.status.recording && inner.take.is_some();
        if !recording {
            drop(inner);
            while bridge.poll_record().is_some() {}
            return;
        }
        while let Some(pkt) = bridge.poll_record() {
            let now = Instant::now();
            if let Some(event) = parse_midi_event(pkt.as_slice()) {
                if let Some(take) = inner.take.as_mut() {
                    take.apply(event, now);
                    changed = true;
                }
            }
        }
    }
    if changed {
        handle.publish_status();
    }
}

fn process_tap(state: &crate::AppState, ev: TapEvent, now: Instant) {
    if !state.record.is_recording() {
        return;
    }
    let kind = state.bridge.device_kind(ev.dev);
    let is_mpk = state.bridge.mpk_kind(ev.dev) != crate::jack::MpkKind::None;
    let has_rule = {
        let rules = state
            .routes
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        capture_has_rt_rule(&rules, ev.dev)
    };
    if !raw_tap_eligible(kind, has_rule, is_mpk) {
        return;
    }
    if let Some(event) = parse_midi_event(ev.pkt.as_slice()) {
        state.record.observe(event, now);
    }
}

/// Spawn the recorder queue/tap drain task.  Runs for the process lifetime;
/// taps wake it immediately, while the idle poll backs off to 10 Hz so an
/// unarmed recorder does not burn 200 timer wakeups/s on the box.
pub fn spawn(state: Arc<crate::AppState>) {
    let mut taps = state.tap_tx.subscribe();
    tokio::spawn(async move {
        loop {
            let armed = state.record.is_recording();
            if !armed {
                tokio::select! {
                    _ = state.record.wake.notified() => {}
                    msg = taps.recv() => match msg {
                        Ok(ev) => process_tap(&state, ev, Instant::now()),
                        Err(RecvError::Lagged(_)) => {}
                        Err(RecvError::Closed) => {}
                    },
                }
                continue;
            }
            tokio::select! {
                _ = state.record.wake.notified() => {}
                _ = tokio::time::sleep(DRAIN_INTERVAL) => {
                    drain_record_queue(&state.record, &state.bridge);
                }
                msg = taps.recv() => match msg {
                    Ok(ev) => process_tap(&state, ev, Instant::now()),
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => {}
                },
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(start: Instant, secs: f64) -> Instant {
        start + Duration::from_secs_f64(secs)
    }

    fn take(start: Instant, count_in: u8, quantize: f64) -> ActiveTake {
        ActiveTake {
            phrase: 1,
            chan: None,
            count_in,
            quantize,
            replace: false,
            started_at: start,
            tempo: 120.0,
            bpb: 4,
            shapes: vec![
                LaneShape {
                    chan: 0,
                    steps: 16,
                    steps_per_beat: 4,
                },
                LaneShape {
                    chan: 1,
                    steps: 32,
                    steps_per_beat: 4,
                },
            ],
            channels: vec![0, 1],
            held: BTreeMap::new(),
            notes: Vec::new(),
        }
    }

    fn seq_reply(result: Value) -> SeqReply {
        SeqReply {
            result,
            blobs: Vec::new(),
        }
    }

    #[test]
    fn parses_note_on_off_zero_velocity_and_panic_ccs() {
        assert_eq!(
            parse_midi_event(&[0x90, 60, 100]),
            Some(NoteEvent::On {
                chan: 0,
                note: 60,
                velocity: 100
            })
        );
        assert_eq!(
            parse_midi_event(&[0x91, 61, 0]),
            Some(NoteEvent::Off {
                chan: 1,
                note: 61
            })
        );
        assert_eq!(
            parse_midi_event(&[0x82, 62, 64]),
            Some(NoteEvent::Off {
                chan: 2,
                note: 62
            })
        );
        assert_eq!(
            parse_midi_event(&[0xB3, 123, 0]),
            Some(NoteEvent::ClearChannel { chan: 3 })
        );
        assert_eq!(
            parse_midi_event(&[0xB4, 120, 0]),
            Some(NoteEvent::ClearChannel { chan: 4 })
        );
        // Other CCs, SysEx, program change and short messages are ignored.
        assert_eq!(parse_midi_event(&[0xB0, 7, 100]), None);
        assert_eq!(parse_midi_event(&[0xF0, 0x7D, 0x01, 0xF7]), None);
        assert_eq!(parse_midi_event(&[0xC0, 5]), None);
        assert_eq!(parse_midi_event(&[0x90, 60]), None);
        assert_eq!(parse_midi_event(&[]), None);
    }

    #[test]
    fn quantization_wraps_into_the_lane_and_rounds_to_the_grid() {
        assert_eq!(quantize_step(0.0, 1.0, 16), 0);
        assert_eq!(quantize_step(0.4, 1.0, 16), 0);
        assert_eq!(quantize_step(0.6, 1.0, 16), 1);
        assert_eq!(quantize_step(2.4, 4.0, 16), 4);
        assert_eq!(quantize_step(2.6, 4.0, 16), 4);
        assert_eq!(quantize_step(5.0, 4.0, 16), 4);
        assert_eq!(quantize_step(6.0, 4.0, 16), 8);
        assert_eq!(quantize_step(15.0, 4.0, 16), 0);
        assert_eq!(quantize_step(17.0, 4.0, 16), 0);
        assert_eq!(quantize_step(19.0, 2.0, 16), 4);
        // Lane length 32 (channel 1 shape): step 31 stays 31, step 33 wraps.
        assert_eq!(quantize_step(31.0, 1.0, 32), 31);
        assert_eq!(quantize_step(33.0, 1.0, 32), 1);
        assert_eq!(quantize_step(f64::NAN, 1.0, 16), 0);
        assert_eq!(quantize_step(-5.0, 2.0, 16), 0);
        // Sub-step grid: 1/2-step and 1/4-step starts keep fractional offsets.
        assert_eq!(quantize_start(0.4, 0.5, 16), (0, 0.5));
        assert_eq!(quantize_start(1.3, 0.25, 16), (1, 0.25));
        assert_eq!(quantize_start(15.8, 0.5, 16), (0, 0.0));
    }

    #[test]
    fn note_quantization_aligns_start_and_duration_to_the_grid() {
        assert_eq!(quantize_note(0.4, 1.8, 1.0, 16), (0, 0.0, 2.0));
        assert_eq!(quantize_note(0.6, 1.1, 1.0, 16), (1, 0.0, 1.0));
        assert_eq!(quantize_note(2.4, 6.2, 4.0, 16), (4, 0.0, 4.0));
        assert_eq!(quantize_note(1.0, 7.0, 4.0, 16), (0, 0.0, 8.0));
        // A staccato tap still occupies at least one full grid unit.
        assert_eq!(quantize_note(2.0, 2.1, 4.0, 16), (4, 0.0, 4.0));
        // Start wraps into the lane; duration clamps to the lane length.
        assert_eq!(quantize_note(15.5, 16.2, 1.0, 16), (0, 0.0, 1.0));
        assert_eq!(quantize_note(0.0, 100.0, 4.0, 16), (0, 0.0, 16.0));
        assert_eq!(quantize_note(31.0, 34.0, 4.0, 32), (0, 0.0, 4.0));
        assert_eq!(quantize_note(f64::NAN, f64::NAN, 1.0, 16), (0, 0.0, 1.0));
        // Finer grids encode sub-step starts via offsets and fractional spans.
        assert_eq!(quantize_note(0.3, 1.8, 0.5, 16), (0, 0.5, 1.5));
        assert_eq!(quantize_note(1.1, 1.3, 0.25, 16), (1, 0.0, 0.25));
    }

    #[test]
    fn take_tracks_held_notes_across_count_in_and_clears_on_cc() {
        let start = Instant::now();
        let mut active = take(start, 1, 1.0);
        // count-in = 1 bar at 120 bpm 4/4 = 2.0 s
        assert!((active.count_in_secs() - 2.0).abs() < 1e-9);

        // Note before count-in is ignored entirely.
        active.apply(
            NoteEvent::On {
                chan: 0,
                note: 60,
                velocity: 90,
            },
            at(start, 1.0),
        );
        active.apply(NoteEvent::Off { chan: 0, note: 60 }, at(start, 2.5));
        assert!(active.notes.is_empty());

        // Note-on after count-in, note-off 2 steps later (0.25 s).
        active.apply(
            NoteEvent::On {
                chan: 0,
                note: 64,
                velocity: 100,
            },
            at(start, 2.125),
        );
        active.apply(NoteEvent::Off { chan: 0, note: 64 }, at(start, 2.375));
        assert_eq!(active.notes.len(), 1);
        assert_eq!(
            active.notes[0],
            TakeNote {
                chan: 0,
                step: 1,
                note: 64,
                velocity: 100,
                duration: 2.0,
                offset: 0.0,
            }
        );

        // A note held across CC 123 is finalized at the CC instant.
        active.apply(
            NoteEvent::On {
                chan: 1,
                note: 70,
                velocity: 80,
            },
            at(start, 2.125),
        );
        active.apply(NoteEvent::ClearChannel { chan: 1 }, at(start, 2.25));
        active.apply(NoteEvent::Off { chan: 1, note: 70 }, at(start, 2.5));
        assert_eq!(active.notes.len(), 2);
        assert_eq!(
            active.notes[1],
            TakeNote {
                chan: 1,
                step: 17,
                note: 70,
                velocity: 80,
                duration: 1.0,
                offset: 0.0,
            }
        );

        // Filtered channel (not a live deck channel) is ignored.
        active.apply(
            NoteEvent::On {
                chan: 9,
                note: 60,
                velocity: 100,
            },
            at(start, 2.125),
        );
        active.apply(NoteEvent::Off { chan: 9, note: 60 }, at(start, 2.5));
        assert_eq!(active.notes.len(), 2);
    }

    #[test]
    fn count_in_gates_input_without_shifting_transport_alignment() {
        let start = Instant::now();
        let mut active = take(start, 1, 1.0);
        // Channel 1 lane is 32 steps (2 bars); count-in is 1 bar (16 steps).
        // A note played at transport step 17 must stay on step 17, aligned
        // with the audible playhead, rather than shifting to step 1.
        active.apply(
            NoteEvent::On {
                chan: 1,
                note: 67,
                velocity: 100,
            },
            at(start, 2.125),
        );
        active.apply(NoteEvent::Off { chan: 1, note: 67 }, at(start, 2.375));
        assert_eq!(active.notes.len(), 1);
        assert_eq!(active.notes[0].step, 17);
        assert_eq!(active.notes[0].duration, 2.0);
    }

    #[test]
    fn held_notes_have_a_quantized_preview_and_finalize_at_stop() {
        let start = Instant::now();
        let mut active = take(start, 0, 4.0);
        active.apply(
            NoteEvent::On {
                chan: 0,
                note: 60,
                velocity: 99,
            },
            at(start, 0.05),
        );
        let preview = active.preview_notes(at(start, 0.2));
        assert_eq!(
            preview,
            vec![TakeNote {
                chan: 0,
                step: 0,
                note: 60,
                velocity: 99,
                duration: 4.0,
                offset: 0.0,
            }]
        );
        assert!(active.notes.is_empty());
        active.finish_all(at(start, 1.3));
        assert_eq!(
            active.notes,
            vec![TakeNote {
                chan: 0,
                step: 0,
                note: 60,
                velocity: 99,
                duration: 12.0,
                offset: 0.0,
            }]
        );
        assert!(active.preview_notes(at(start, 2.0)) == active.notes);
    }

    #[test]
    fn take_uses_per_channel_lane_length_and_optional_channel_filter() {
        let start = Instant::now();
        let mut active = take(start, 0, 1.0);
        active.chan = Some(1);
        active.apply(
            NoteEvent::On {
                chan: 0,
                note: 60,
                velocity: 100,
            },
            at(start, 0.0),
        );
        active.apply(NoteEvent::Off { chan: 0, note: 60 }, at(start, 0.5));
        assert!(active.notes.is_empty());

        // channel 1 lane has 32 steps; raw step 33 wraps to 1.
        active.apply(
            NoteEvent::On {
                chan: 1,
                note: 67,
                velocity: 110,
            },
            at(start, 33.0 * 0.125),
        );
        active.apply(NoteEvent::Off { chan: 1, note: 67 }, at(start, 34.0 * 0.125));
        assert_eq!(active.notes.len(), 1);
        assert_eq!(active.notes[0].chan, 1);
        assert_eq!(active.notes[0].step, 1);
        assert_eq!(active.notes[0].duration, 1.0);
    }

    #[test]
    fn client_notes_merge_after_hardware_and_clamp_to_lane() {
        let start = Instant::now();
        let mut active = take(start, 0, 1.0);
        active.notes.push(TakeNote {
            chan: 0,
            step: 2,
            note: 60,
            velocity: 80,
            duration: 1.0,
            offset: 0.0,
        });
        let merged = merge_client_notes(
            &active,
            vec![
                TakeNote {
                    chan: 0,
                    step: 2,
                    note: 60,
                    velocity: 100,
                    duration: 4.0,
                    offset: 0.0,
                },
                TakeNote {
                    chan: 0,
                    step: 31,
                    note: 62,
                    velocity: 90,
                    duration: 99.0,
                    offset: 0.0,
                },
                TakeNote {
                    chan: 9,
                    step: 1,
                    note: 60,
                    velocity: 90,
                    duration: 1.0,
                    offset: 0.0,
                },
            ],
        );
        assert_eq!(
            merged,
            vec![
                TakeNote {
                    chan: 0,
                    step: 2,
                    note: 60,
                    velocity: 100,
                    duration: 4.0,
                    offset: 0.0,
                },
                TakeNote {
                    chan: 0,
                    step: 15,
                    note: 62,
                    velocity: 90,
                    duration: 16.0,
                    offset: 0.0,
                },
            ]
        );
    }

    #[test]
    fn notes_are_deduped_and_sorted_by_channel_step_note() {
        let notes = vec![
            TakeNote {
                chan: 1,
                step: 4,
                note: 60,
                velocity: 100,
                duration: 1.0,
                offset: 0.0,
            },
            TakeNote {
                chan: 0,
                step: 2,
                note: 62,
                velocity: 80,
                duration: 2.0,
                offset: 0.0,
            },
            TakeNote {
                chan: 0,
                step: 2,
                note: 60,
                velocity: 90,
                duration: 1.0,
                offset: 0.0,
            },
            TakeNote {
                chan: 0,
                step: 2,
                note: 62,
                velocity: 99,
                duration: 4.0,
                offset: 0.0,
            },
        ];
        let normalized = normalize_take_notes(&notes);
        assert_eq!(
            normalized
                .iter()
                .map(|n| (n.chan, n.step, n.note, n.velocity, n.duration))
                .collect::<Vec<_>>(),
            vec![
                (0, 2, 60, 90, 1.0),
                (0, 2, 62, 99, 4.0),
                (1, 4, 60, 100, 1.0),
            ]
        );
        assert_eq!(channels_with_notes(&normalized), vec![0, 1]);
    }

    #[test]
    fn channel_batch_plans_select_optional_clear_adds_and_snapshot() {
        let notes = vec![TakeNote {
            chan: 0,
            step: 2,
            note: 60,
            velocity: 100,
            duration: 1.5,
            offset: 0.0,
        }];
        let overdub = batch_calls_for_channel(7, false, &notes);
        assert_eq!(
            overdub,
            vec![
                ("selectPattern", json!([7])),
                ("addNote", json!([2, 60, 100, 1.5, 0.0])),
                ("savePatternSnapshot", json!([])),
            ]
        );
        assert_eq!(first_add_reply_index(false), 1);

        let replace = batch_calls_for_channel(7, true, &notes);
        assert_eq!(
            replace,
            vec![
                ("selectPattern", json!([7])),
                ("clearPattern", json!([7])),
                ("addNote", json!([2, 60, 100, 1.5, 0.0])),
                ("savePatternSnapshot", json!([])),
            ]
        );
        assert_eq!(first_add_reply_index(true), 2);
        // Fractional note starts carry the engine offset and fractional duration.
        let fine = vec![TakeNote {
            chan: 0,
            step: 2,
            note: 60,
            velocity: 100,
            duration: 0.5,
            offset: 0.5,
        }];
        assert_eq!(
            batch_calls_for_channel(7, false, &fine),
            vec![
                ("selectPattern", json!([7])),
                ("addNote", json!([2, 60, 100, 0.5, 0.5])),
                ("savePatternSnapshot", json!([])),
            ]
        );
    }

    #[test]
    fn add_note_replies_are_verified_as_bools() {
        let notes = vec![TakeNote {
            chan: 0,
            step: 2,
            note: 60,
            velocity: 100,
            duration: 1.0,
            offset: 0.0,
        }];
        let ok = vec![
            seq_reply(json!(null)),
            seq_reply(json!(true)),
            seq_reply(json!(null)),
        ];
        assert!(verify_add_replies(&ok, false, &notes, 0).is_ok());

        let rejected = vec![
            seq_reply(json!(null)),
            seq_reply(json!(false)),
            seq_reply(json!(null)),
        ];
        match verify_add_replies(&rejected, false, &notes, 0) {
            Err(SeqApiError::Seq(SeqError::Rpc(msg))) => {
                assert!(msg.contains("rejected step 2 note 60"), "{msg}");
                assert!(msg.contains("channel 0"), "{msg}");
            }
            other => panic!("expected Rpc error, got {other:?}"),
        }
        let missing = vec![seq_reply(json!(null))];
        assert!(matches!(
            verify_add_replies(&missing, false, &notes, 0),
            Err(SeqApiError::Seq(SeqError::Rpc(_)))
        ));
        let wrong_type = vec![seq_reply(json!(null)), seq_reply(json!(1))];
        assert!(matches!(
            verify_add_replies(&wrong_type, false, &notes, 0),
            Err(SeqApiError::Seq(SeqError::Rpc(_)))
        ));
    }

    #[test]
    fn request_parsing_applies_defaults_and_validates_ranges() {
        assert_eq!(
            parse_record_request("{\"action\":\"start\"}").unwrap(),
            RecordRequest::Start(StartConfig {
                phrase: 0,
                chan: None,
                count_in: 0,
                quantize: 1.0,
                replace: false,
                client_capture: false,
            })
        );
        assert_eq!(
            parse_record_request(
                "{\"action\":\"start\",\"phrase\":3,\"chan\":2,\"countIn\":4,\"quantize\":16,\"replace\":true}"
            )
            .unwrap(),
            RecordRequest::Start(StartConfig {
                phrase: 3,
                chan: Some(2),
                count_in: 4,
                quantize: 16.0,
                replace: true,
                client_capture: false,
            })
        );
        assert_eq!(
            parse_record_request("{\"action\":\"start\",\"quantize\":0.5}").unwrap(),
            RecordRequest::Start(StartConfig {
                phrase: 0,
                chan: None,
                count_in: 0,
                quantize: 0.5,
                replace: false,
                client_capture: false,
            })
        );
        assert_eq!(
            parse_record_request("{\"action\":\"stop\"}").unwrap(),
            RecordRequest::Stop { notes: vec![] }
        );
        assert_eq!(
            parse_record_request("{\"action\":\"cancel\"}").unwrap(),
            RecordRequest::Cancel
        );
        // null optional fields behave as absent
        assert_eq!(
            parse_record_request(
                "{\"action\":\"start\",\"phrase\":null,\"chan\":null,\"countIn\":null,\"quantize\":null,\"replace\":null}"
            )
            .unwrap(),
            RecordRequest::Start(StartConfig {
                phrase: 0,
                chan: None,
                count_in: 0,
                quantize: 1.0,
                replace: false,
                client_capture: false,
            })
        );

        assert!(matches!(
            parse_record_request("{\"action\":\"start\",\"clientCapture\":true}").unwrap(),
            RecordRequest::Start(StartConfig {
                client_capture: true,
                ..
            })
        ));
        let client_notes = parse_record_request(
            "{\"action\":\"stop\",\"notes\":[{\"chan\":2,\"step\":4,\"note\":60,\"velocity\":90,\"duration\":4}]}",
        )
        .unwrap();
        assert_eq!(
            client_notes,
            RecordRequest::Stop {
                notes: vec![TakeNote {
                    chan: 2,
                    step: 4,
                    note: 60,
                    velocity: 90,
                    duration: 4.0,
                    offset: 0.0,
                }]
            }
        );
        let offset_notes = parse_record_request(
            "{\"action\":\"stop\",\"notes\":[{\"chan\":0,\"step\":2,\"note\":60,\"velocity\":100,\"duration\":0.5,\"offset\":0.5}]}",
        )
        .unwrap();
        assert_eq!(
            offset_notes,
            RecordRequest::Stop {
                notes: vec![TakeNote {
                    chan: 0,
                    step: 2,
                    note: 60,
                    velocity: 100,
                    duration: 0.5,
                    offset: 0.5,
                }]
            }
        );

        for bad in [
            "",
            "not json",
            "[]",
            "{}",
            "{\"action\":7}",
            "{\"action\":\"\"}",
            "{\"action\":\"pause\"}",
            "{\"action\":\"start\",\"phrase\":256}",
            "{\"action\":\"start\",\"phrase\":-1}",
            "{\"action\":\"start\",\"phrase\":1.5}",
            "{\"action\":\"start\",\"chan\":16}",
            "{\"action\":\"start\",\"chan\":\"1\"}",
            "{\"action\":\"start\",\"countIn\":5}",
            "{\"action\":\"start\",\"quantize\":0}",
            "{\"action\":\"start\",\"quantize\":5}",
            "{\"action\":\"start\",\"quantize\":17}",
            "{\"action\":\"start\",\"quantize\":2.5}",
            "{\"action\":\"start\",\"replace\":\"yes\"}",
            "{\"action\":\"start\",\"clientCapture\":\"yes\"}",
            "{\"action\":\"stop\",\"notes\":{}}",
            "{\"action\":\"stop\",\"notes\":[{\"chan\":16,\"step\":0,\"note\":60,\"duration\":1}]}",
            "{\"action\":\"stop\",\"notes\":[{\"chan\":0,\"step\":0,\"note\":60,\"duration\":0}]}",
            "{\"action\":\"stop\",\"notes\":[{\"chan\":0,\"step\":0,\"note\":60,\"duration\":1,\"offset\":1.0}]}",
        ] {
            assert!(
                matches!(parse_record_request(bad), Err(SeqApiError::BadRequest(_))),
                "expected 400 for {bad}"
            );
        }
        for good in [0.25_f64, 0.5, 1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 16.0] {
            let body = format!("{{\"action\":\"start\",\"quantize\":{good}}}");
            assert!(parse_record_request(&body).is_ok(), "{body}");
        }
    }

    #[test]
    fn status_view_uses_the_documented_camel_case_shape() {
        let status = RecordStatus {
            recording: true,
            phrase: 2,
            chan: Some(3),
            count_in: 1,
            quantize: 4.0,
            replace: true,
            recorded: 5,
            elapsed_secs: 1.5,
        };
        assert_eq!(
            status_json(true, &status),
            json!({
                "ok": true,
                "recording": true,
                "phrase": 2,
                "chan": 3,
                "countIn": 1,
                "quantize": 4.0,
                "replace": true,
                "recorded": 5,
                "elapsedSecs": 1.5,
                "notes": []
            })
        );
        let idle = RecordStatus::default();
        assert_eq!(
            status_json(true, &idle),
            json!({
                "ok": true,
                "recording": false,
                "phrase": 0,
                "chan": null,
                "countIn": 0,
                "quantize": 1.0,
                "replace": false,
                "recorded": 0,
                "elapsedSecs": 0.0,
                "notes": []
            })
        );
    }

    #[test]
    fn raw_tap_filter_skips_routed_launchpad_and_mpk_captures() {
        assert!(raw_tap_eligible(DeviceKind::None, false, false));
        assert!(!raw_tap_eligible(DeviceKind::None, true, false));
        assert!(!raw_tap_eligible(DeviceKind::LaunchpadX, false, false));
        assert!(!raw_tap_eligible(DeviceKind::LaunchpadMk1, false, false));
        assert!(!raw_tap_eligible(DeviceKind::None, false, true));
        assert!(!raw_tap_eligible(DeviceKind::None, true, true));

        let rules = vec![
            crate::RouteRule {
                dev: 1,
                lo: 0,
                hi: 127,
                chan: 2,
                device: None,
            },
            crate::RouteRule {
                dev: 2,
                lo: 0,
                hi: 127,
                chan: -1,
                device: None,
            },
        ];
        assert!(capture_has_rt_rule(&rules, 1));
        // pass-through rules are not transformed in the RT callback, so raw
        // taps still need the recorder fallback
        assert!(!capture_has_rt_rule(&rules, 2));
        assert!(!capture_has_rt_rule(&rules, 3));
    }

    #[test]
    fn finalization_errors_map_to_engine_status_codes() {
        let rejected = SeqApiError::Seq(SeqError::Rpc("addNote rejected".into()));
        let (status, body) = seq_api::reply(Err(rejected));
        assert_eq!(status, topcoat::router::StatusCode::BAD_GATEWAY);
        assert_eq!(body.0["ok"], json!(false));
        assert!(body.0["error"].as_str().unwrap().contains("addNote rejected"));
        let unavailable = SeqApiError::Seq(SeqError::Unavailable("down".into()));
        assert_eq!(
            seq_api::reply(Err(unavailable)).0,
            topcoat::router::StatusCode::SERVICE_UNAVAILABLE
        );
        let bad = SeqApiError::BadRequest("chan 16 out of range 0..15".into());
        let (status, body) = seq_api::reply(Err(bad));
        assert_eq!(status, topcoat::router::StatusCode::BAD_REQUEST);
        assert_eq!(body.0, json!({"ok": false, "error": "chan 16 out of range 0..15"}));
    }

}
