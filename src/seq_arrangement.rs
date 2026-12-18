//! Song arrangement: a persisted chain of scenes/phrases with repeats,
//! played hands-free by a bounded runner task that advances scenes on cycle
//! boundaries.
//!
//! Persistence lives in the shared scene metadata document
//! (`webui-seq.json`, see `seq_scenes.rs`): `arrangement` is an optional list
//! of `{"phrase": u8, "repeats": u8}` items (max 32, repeats `1..=32`) and
//! `arrangementLoop` an optional bool.  Scene metadata writes and arrangement
//! writes both go through the same read-modify-write helper so neither can
//! clobber the other's fields.
//!
//! Runtime status (`playing` / `currentIndex` / `currentRepeat`) is in-memory
//! only.  `currentRepeat` is the 1-based cycle within the current item;
//! `currentIndex` is `None` when stopped.  Editing the arrangement (or
//! pressing play/stop) aborts the old runner; the runner also exits when the
//! engine transport is stopped externally.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tokio::task::AbortHandle;

use crate::seq_api::{
    SeqApiError, SeqStateView, bad_request, parse_json_object, phrase_count, to_value,
};
use crate::seq_rpc::SeqRpc;
use crate::seq_scenes::{
    self, ArrangementItem, MAX_ARRANGEMENT_ITEMS, MAX_ARRANGEMENT_REPEATS, SeqMetadata,
};

/// Interval for the cheap external-transport-stop probe inside a cycle wait.
const STOP_PROBE_INTERVAL: Duration = Duration::from_millis(200);
/// Grace period before an apparently stopped engine is trusted as an
/// external stop (covers the engine's bar-sync startup lag).
const STARTUP_GRACE: Duration = Duration::from_millis(500);

static NEXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------
// Views

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrangementView {
    pub ok: bool,
    pub items: Vec<ArrangementItem>,
    #[serde(rename = "loop")]
    pub loop_play: bool,
    pub playing: bool,
    pub current_index: Option<u8>,
    pub current_repeat: u8,
}

pub fn view_from_meta(
    meta: &SeqMetadata,
    playing: bool,
    current_index: Option<u8>,
    current_repeat: u8,
) -> ArrangementView {
    ArrangementView {
        ok: true,
        items: meta.arrangement.clone(),
        loop_play: meta.arrangement_loop,
        playing,
        current_index,
        current_repeat,
    }
}

// ---------------------------------------------------------------------------
// Pure validation / timing / advance helpers

pub(crate) fn parse_arrangement_items(value: &Value) -> Result<Vec<ArrangementItem>, SeqApiError> {
    let Some(array) = value.as_array() else {
        return Err(bad_request("items must be an array"));
    };
    if array.len() > MAX_ARRANGEMENT_ITEMS {
        return Err(bad_request(format!(
            "arrangement supports at most {MAX_ARRANGEMENT_ITEMS} items (got {})",
            array.len()
        )));
    }
    let mut items = Vec::with_capacity(array.len());
    for (index, entry) in array.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            return Err(bad_request(format!(
                "arrangement item {index} must be an object"
            )));
        };
        let phrase = obj
            .get("phrase")
            .and_then(Value::as_u64)
            .and_then(|n| u8::try_from(n).ok())
            .ok_or_else(|| {
                bad_request(format!(
                    "arrangement item {index} phrase must be an integer 0..255"
                ))
            })?;
        let repeats = obj
            .get("repeats")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                bad_request(format!(
                    "arrangement item {index} repeats is required and must be an integer 1..={MAX_ARRANGEMENT_REPEATS}"
                ))
            })?;
        if !(1..=u64::from(MAX_ARRANGEMENT_REPEATS)).contains(&repeats) {
            return Err(bad_request(format!(
                "arrangement item {index} repeats {repeats} out of range 1..={MAX_ARRANGEMENT_REPEATS}"
            )));
        }
        items.push(ArrangementItem {
            phrase,
            repeats: repeats as u8,
        });
    }
    Ok(items)
}

pub fn validate_item_phrases(
    items: &[ArrangementItem],
    phrase_count: usize,
) -> Result<(), SeqApiError> {
    for (index, item) in items.iter().enumerate() {
        if usize::from(item.phrase) >= phrase_count {
            return Err(bad_request(format!(
                "arrangement item {index} phrase {} out of range (0..{phrase_count})",
                item.phrase
            )));
        }
    }
    Ok(())
}

/// Duration of one item cycle in seconds: `steps / steps_per_beat * 60 / bpm`,
/// falling back to 4 beats when the lane shape is unknown; invalid tempi use
/// 120 bpm.  Clamped to a small positive floor so a runner never busy-spins.
pub fn cycle_seconds(tempo: f64, steps: u32, steps_per_beat: u32) -> f64 {
    let bpm = if tempo.is_finite() && tempo > 0.0 {
        tempo
    } else {
        120.0
    };
    let beats = if steps > 0 && steps_per_beat > 0 {
        f64::from(steps) / f64::from(steps_per_beat)
    } else {
        4.0
    };
    (beats * 60.0 / bpm).max(0.05)
}

/// `(steps, steps_per_beat)` of the phrase's first deck lane, or `(0, 0)`
/// when the view has no usable lane shape (fallback 4 beats).
pub fn first_lane_shape(view: &SeqStateView) -> (u32, u32) {
    view.decks
        .first()
        .map(|deck| (deck.steps, deck.steps_per_beat))
        .unwrap_or((0, 0))
}

pub fn cycle_duration_from_view(view: &SeqStateView) -> f64 {
    let (steps, steps_per_beat) = first_lane_shape(view);
    cycle_seconds(view.tempo, steps, steps_per_beat)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Advance {
    Repeat { index: usize, repeat: u8 },
    Item { index: usize },
    Restart,
    Done,
}

/// Pure arrangement advance: stay on the item while repeats remain, else move
/// to the next item, else loop back to item 0 when `loop_play`, else finish.
pub fn next_advance(
    items: &[ArrangementItem],
    index: usize,
    repeat: u8,
    loop_play: bool,
) -> Advance {
    let Some(item) = items.get(index) else {
        return Advance::Done;
    };
    if repeat < item.repeats {
        return Advance::Repeat {
            index,
            repeat: repeat.saturating_add(1),
        };
    }
    if index + 1 < items.len() {
        return Advance::Item { index: index + 1 };
    }
    if loop_play {
        return Advance::Restart;
    }
    Advance::Done
}

// ---------------------------------------------------------------------------
// Runtime handle

#[derive(Default)]
struct Runtime {
    generation: u64,
    runner: Option<AbortHandle>,
    playing: bool,
    current_index: Option<u8>,
    current_repeat: u8,
}

pub struct ArrangementHandle {
    id: u64,
    rpc: Arc<SeqRpc>,
    runtime: Mutex<Runtime>,
    /// Serializes arrangement play/stop/save operations across awaits (never
    /// held while reading status).
    op_lock: tokio::sync::Mutex<()>,
}

impl ArrangementHandle {
    pub fn new(rpc: Arc<SeqRpc>) -> Self {
        Self {
            id: NEXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed),
            rpc,
            runtime: Mutex::new(Runtime::default()),
            op_lock: tokio::sync::Mutex::new(()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.runtime.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> (bool, Option<u8>, u8) {
        let rt = self.lock();
        (rt.playing, rt.current_index, rt.current_repeat)
    }

    /// Current persisted items/loop plus in-memory playback status.
    pub fn view(&self) -> ArrangementView {
        let meta = seq_scenes::read_metadata();
        let (playing, current_index, current_repeat) = self.status();
        view_from_meta(&meta, playing, current_index, current_repeat)
    }

    /// Abort the runner and clear runtime status, returning the new generation.
    fn abort_locked(rt: &mut Runtime) -> u64 {
        if let Some(handle) = rt.runner.take() {
            handle.abort();
        }
        rt.generation = rt.generation.wrapping_add(1);
        rt.playing = false;
        rt.current_index = None;
        rt.current_repeat = 0;
        rt.generation
    }

    fn abort_runtime(&self) -> u64 {
        let mut rt = self.lock();
        Self::abort_locked(&mut rt)
    }

    fn is_current(&self, generation: u64) -> bool {
        let rt = self.lock();
        rt.generation == generation
    }

    fn set_current(&self, generation: u64, index: usize, repeat: u8) -> bool {
        {
            let mut rt = self.lock();
            if rt.generation != generation || !rt.playing {
                return false;
            }
            rt.current_index = Some(index.min(usize::from(u8::MAX)) as u8);
            rt.current_repeat = repeat;
        }
        self.publish_view();
        true
    }

    fn finish(&self, generation: u64) {
        let was_playing = {
            let mut rt = self.lock();
            if rt.generation != generation {
                return;
            }
            rt.runner = None;
            let was = rt.playing;
            rt.playing = false;
            rt.current_index = None;
            rt.current_repeat = 0;
            was
        };
        if was_playing {
            self.publish_view();
        }
    }

    /// Broadcast the current arrangement view to push clients.
    pub(crate) fn publish_view(&self) {
        if let Ok(view) = serde_json::to_value(self.view()) {
            crate::events::publish(serde_json::json!({"type": "arrangement", "view": view}));
        }
    }

    fn remember_runner(&self, generation: u64, task: &tokio::task::JoinHandle<()>) {
        let mut rt = self.lock();
        if rt.generation == generation && rt.playing {
            rt.runner = Some(task.abort_handle());
        } else {
            task.abort();
        }
    }

    fn log_id(&self) -> u64 {
        self.id
    }
}

// ---------------------------------------------------------------------------
// Runner

enum WaitOutcome {
    Completed,
    Cancelled,
    TransportStopped,
}

/// Probe whether the arrangement's phrase has been stopped externally.
/// `Some(true)` = stopped, `Some(false)` = at least one live deck lane is
/// playing, `None` = not yet trusted (still inside the startup grace).
///
/// The cheap `getPlayState` batch is authoritative for the live deck lanes:
/// the engine's global `getPlayingSequences()` count only advances on bar-sync
/// ticks and can lag right after a launch, so it is only the fallback when
/// there are no live decks.
async fn probe_transport(
    handle: &ArrangementHandle,
    phrase: u8,
    seen_playing: bool,
    elapsed: Duration,
) -> Option<bool> {
    let trusted = seen_playing || elapsed >= STARTUP_GRACE;
    let channels = crate::seq_api::deck_channels();
    if channels.is_empty() {
        return match handle.rpc.get_playing_sequences().await {
            Ok(n) if n > 0 => Some(false),
            Ok(_) => trusted.then_some(true),
            Err(err) => {
                eprintln!("arrangement: transport probe failed: {err}");
                Some(true)
            }
        };
    }
    let calls: Vec<(&str, serde_json::Value)> = channels
        .iter()
        .map(|&chan| {
            (
                "getPlayState",
                serde_json::json!([crate::seq_api::SEQ_SCENE, phrase, chan]),
            )
        })
        .collect();
    match handle.rpc.call_batch(&calls).await {
        Ok(replies) => {
            let mut any_playing = false;
            for reply in &replies {
                match crate::seq_rpc::expect_u8(&reply.result, "getPlayState") {
                    Ok(state) if crate::seq_api::play_state_is_playing(state) => {
                        any_playing = true;
                    }
                    Ok(_) => {}
                    Err(err) => {
                        eprintln!("arrangement: play-state probe failed: {err}");
                        return Some(true);
                    }
                }
            }
            if any_playing {
                Some(false)
            } else {
                trusted.then_some(true)
            }
        }
        Err(err) => {
            eprintln!("arrangement: play-state probe failed: {err}");
            Some(true)
        }
    }
}

async fn wait_cycle(
    handle: &ArrangementHandle,
    generation: u64,
    phrase: u8,
    anchor: Instant,
    seconds: f64,
) -> WaitOutcome {
    let total = Duration::from_secs_f64(seconds.max(0.05));
    let mut seen_playing = false;
    loop {
        if !handle.is_current(generation) {
            return WaitOutcome::Cancelled;
        }
        let elapsed = anchor.elapsed();
        if elapsed >= total {
            return WaitOutcome::Completed;
        }
        let remaining = total.saturating_sub(elapsed);
        tokio::time::sleep(remaining.min(STOP_PROBE_INTERVAL)).await;
        if !handle.is_current(generation) {
            return WaitOutcome::Cancelled;
        }
        match probe_transport(handle, phrase, seen_playing, anchor.elapsed()).await {
            Some(true) => return WaitOutcome::TransportStopped,
            Some(false) => seen_playing = true,
            None => {}
        }
        if !handle.is_current(generation) {
            return WaitOutcome::Cancelled;
        }
    }
}

async fn run_runner(
    handle: Arc<ArrangementHandle>,
    generation: u64,
    items: Vec<ArrangementItem>,
    loop_play: bool,
    first_view: SeqStateView,
    first_started_at: Instant,
) {
    let mut index: usize = 0;
    let mut repeat: u8 = 1;
    let mut shape = first_lane_shape(&first_view);
    let mut tempo = first_view.tempo;
    let mut pending_duration = Some(cycle_duration_from_view(&first_view));
    let mut anchor = first_started_at;

    loop {
        if !handle.is_current(generation) {
            return;
        }
        let seconds = match pending_duration.take() {
            Some(seconds) => seconds,
            None => {
                if let Ok(current) = handle.rpc.get_tempo().await {
                    if current.is_finite() && current > 0.0 {
                        tempo = current;
                    }
                }
                cycle_seconds(tempo, shape.0, shape.1)
            }
        };
        let phrase = items.get(index).map(|item| item.phrase).unwrap_or(0);
        match wait_cycle(&handle, generation, phrase, anchor, seconds).await {
            WaitOutcome::Completed => {}
            WaitOutcome::Cancelled => return,
            WaitOutcome::TransportStopped => {
                handle.finish(generation);
                return;
            }
        }
        if !handle.is_current(generation) {
            return;
        }
        match next_advance(&items, index, repeat, loop_play) {
            Advance::Repeat {
                index: next_index,
                repeat: next_repeat,
            } => {
                index = next_index;
                repeat = next_repeat;
                anchor = Instant::now();
                if !handle.set_current(generation, index, repeat) {
                    return;
                }
            }
            Advance::Item { index: next_index } => {
                let Some(item) = items.get(next_index) else {
                    handle.finish(generation);
                    return;
                };
                match seq_scenes::play_phrase_started(&handle.rpc, item.phrase).await {
                    Ok((view, started_at)) => {
                        index = next_index;
                        repeat = 1;
                        shape = first_lane_shape(&view);
                        tempo = view.tempo;
                        anchor = started_at;
                        pending_duration = Some(cycle_duration_from_view(&view));
                        if !handle.set_current(generation, index, repeat) {
                            return;
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "arrangement {}: scene {} play failed: {err:?}",
                            handle.log_id(),
                            item.phrase
                        );
                        handle.finish(generation);
                        return;
                    }
                }
            }
            Advance::Restart => {
                let Some(item) = items.first() else {
                    handle.finish(generation);
                    return;
                };
                match seq_scenes::play_phrase_started(&handle.rpc, item.phrase).await {
                    Ok((view, started_at)) => {
                        index = 0;
                        repeat = 1;
                        shape = first_lane_shape(&view);
                        tempo = view.tempo;
                        anchor = started_at;
                        pending_duration = Some(cycle_duration_from_view(&view));
                        if !handle.set_current(generation, index, repeat) {
                            return;
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "arrangement {}: loop restart scene {} failed: {err:?}",
                            handle.log_id(),
                            item.phrase
                        );
                        handle.finish(generation);
                        return;
                    }
                }
            }
            Advance::Done => {
                if let Err(err) = seq_scenes::stop_playback(&handle.rpc).await {
                    eprintln!(
                        "arrangement {}: final scene stop failed: {err:?}",
                        handle.log_id()
                    );
                }
                handle.finish(generation);
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Route operations

pub fn get(handle: &ArrangementHandle) -> Result<Value, SeqApiError> {
    to_value(&handle.view()).map_err(SeqApiError::Seq)
}

/// `POST /api/seq/arrangement {"items":[...],"loop"?:bool}`.
pub async fn save(handle: &Arc<ArrangementHandle>, body: &str) -> Result<Value, SeqApiError> {
    let _op = handle.op_lock.lock().await;
    let obj = parse_json_object(body, "arrangement")?;
    let items_value = obj
        .get("items")
        .ok_or_else(|| bad_request("items is required"))?;
    let items = parse_arrangement_items(items_value)?;
    let loop_play = match obj.get("loop") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(bad_request("loop must be a boolean")),
    };
    let engine_state = handle.rpc.get_state().await?;
    let count = phrase_count(&engine_state);
    validate_item_phrases(&items, count)?;

    handle.abort_runtime();
    seq_scenes::update_metadata(|meta| {
        meta.arrangement = items.clone();
        meta.arrangement_loop = loop_play;
        Ok(())
    })?;
    handle.publish_view();
    to_value(&handle.view()).map_err(SeqApiError::Seq)
}

/// `POST /api/seq/arrangement/play`: start item 0 from the beginning and
/// spawn the bounded runner; reply immediately with `playing: true`.
pub async fn play(handle: &Arc<ArrangementHandle>, body: &str) -> Result<Value, SeqApiError> {
    let _op = handle.op_lock.lock().await;
    let _ = parse_json_object(body, "arrangement play")?;
    let meta = seq_scenes::read_metadata();
    let items = meta.arrangement.clone();
    if items.is_empty() {
        return Err(bad_request("arrangement is empty"));
    }
    let engine_state = handle.rpc.get_state().await?;
    let count = phrase_count(&engine_state);
    validate_item_phrases(&items, count)?;

    let generation = handle.abort_runtime();
    let first_phrase = items[0].phrase;
    let (first_view, first_started_at) =
        seq_scenes::play_phrase_started(&handle.rpc, first_phrase).await?;

    let generation = {
        let mut rt = handle.lock();
        rt.generation = generation;
        rt.playing = true;
        rt.current_index = Some(0);
        rt.current_repeat = 1;
        rt.generation
    };
    let task = tokio::spawn(run_runner(
        Arc::clone(handle),
        generation,
        items,
        meta.arrangement_loop,
        first_view,
        first_started_at,
    ));
    handle.remember_runner(generation, &task);
    handle.publish_view();
    to_value(&handle.view()).map_err(SeqApiError::Seq)
}

/// `POST /api/seq/arrangement/stop`: abort the runner, stop playback and
/// report the idle view.
pub async fn stop(handle: &Arc<ArrangementHandle>) -> Result<Value, SeqApiError> {
    let _op = handle.op_lock.lock().await;
    handle.abort_runtime();
    seq_scenes::stop_playback(&handle.rpc).await?;
    handle.publish_view();
    to_value(&handle.view()).map_err(SeqApiError::Seq)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seq_api::{SeqDeckView, SeqStateView};
    use serde_json::json;

    fn item(phrase: u8, repeats: u8) -> ArrangementItem {
        ArrangementItem { phrase, repeats }
    }

    fn state_view(tempo: f64, steps: u32, steps_per_beat: u32) -> SeqStateView {
        SeqStateView {
            ok: true,
            rev: 0,
            scene: 0,
            phrase: 0,
            tempo,
            bpb: 4,
            beat: 1,
            playing: true,
            playing_sequences: 1,
            step: 0,
            decks: vec![SeqDeckView {
                chan: 0,
                scene: 0,
                phrase: 0,
                sequence: 0,
                track: 0,
                pattern: Some(1),
                beats: 4,
                steps,
                steps_per_beat,
                clocks_per_step: 480,
                play_state: 1,
                play_step: 0,
                notes: Vec::new(),
            }],
        }
    }

    #[test]
    fn cycle_seconds_uses_lane_shape_and_falls_back_to_four_beats() {
        assert!((cycle_seconds(120.0, 16, 4) - 2.0).abs() < 1e-9);
        assert!((cycle_seconds(60.0, 8, 4) - 2.0).abs() < 1e-9);
        assert!((cycle_seconds(120.0, 0, 4) - 2.0).abs() < 1e-9);
        assert!((cycle_seconds(120.0, 16, 0) - 2.0).abs() < 1e-9);
        assert!((cycle_seconds(0.0, 16, 4) - 2.0).abs() < 1e-9);
        assert!((cycle_seconds(f64::NAN, 16, 4) - 2.0).abs() < 1e-9);
        assert!(cycle_seconds(100_000.0, 1, 1000) >= 0.05);
    }

    #[test]
    fn cycle_duration_reads_the_first_deck_lane() {
        let view = state_view(120.0, 32, 4);
        assert!((cycle_duration_from_view(&view) - 4.0).abs() < 1e-9);
        assert_eq!(first_lane_shape(&view), (32, 4));
        let empty = SeqStateView {
            decks: Vec::new(),
            ..state_view(120.0, 16, 4)
        };
        assert_eq!(first_lane_shape(&empty), (0, 0));
        assert!((cycle_duration_from_view(&empty) - 2.0).abs() < 1e-9);
    }

    #[test]
    fn advance_handles_repeats_items_loops_and_the_end() {
        let items = [item(0, 2), item(1, 1)];
        assert_eq!(
            next_advance(&items, 0, 1, false),
            Advance::Repeat { index: 0, repeat: 2 }
        );
        assert_eq!(next_advance(&items, 0, 2, false), Advance::Item { index: 1 });
        assert_eq!(next_advance(&items, 1, 1, false), Advance::Done);
        assert_eq!(next_advance(&items, 1, 1, true), Advance::Restart);
        assert_eq!(next_advance(&[], 0, 1, true), Advance::Done);
        assert_eq!(next_advance(&items, 9, 1, true), Advance::Done);
    }

    #[test]
    fn arrangement_item_validation_rejects_malformed_and_out_of_range() {
        let parsed = parse_arrangement_items(&json!([
            {"phrase": 0, "repeats": 1},
            {"phrase": 3, "repeats": 32}
        ]))
        .expect("valid items");
        assert_eq!(parsed, vec![item(0, 1), item(3, 32)]);
        assert!(parse_arrangement_items(&json!([])).unwrap().is_empty());

        for bad in [
            json!({}),
            json!("items"),
            json!([1]),
            json!([{"phrase": 0}]),
            json!([{"phrase": 0, "repeats": 0}]),
            json!([{"phrase": 0, "repeats": 33}]),
            json!([{"phrase": 256, "repeats": 1}]),
            json!([{"phrase": -1, "repeats": 1}]),
            json!([{"phrase": 1.5, "repeats": 1}]),
        ] {
            assert!(
                matches!(parse_arrangement_items(&bad), Err(SeqApiError::BadRequest(_))),
                "expected 400 for {bad}"
            );
        }
        let too_many: Vec<Value> = (0..33)
            .map(|_| json!({"phrase": 0, "repeats": 1}))
            .collect();
        assert!(matches!(
            parse_arrangement_items(&Value::Array(too_many)),
            Err(SeqApiError::BadRequest(_))
        ));
    }

    #[test]
    fn arrangement_phrases_are_validated_against_the_engine_count() {
        let items = [item(0, 1), item(2, 1)];
        assert!(validate_item_phrases(&items, 3).is_ok());
        assert!(matches!(
            validate_item_phrases(&items, 2),
            Err(SeqApiError::BadRequest(_))
        ));
        assert!(validate_item_phrases(&[], 0).is_ok());
    }

    #[test]
    fn view_serializes_the_documented_camel_case_shape() {
        let meta = SeqMetadata {
            names: vec!["Scene 1".to_string()],
            active: 0,
            arrangement: vec![item(0, 2), item(1, 1)],
            arrangement_loop: true,
        };
        let view = view_from_meta(&meta, true, Some(1), 2);
        assert_eq!(
            serde_json::to_value(&view).unwrap(),
            json!({
                "ok": true,
                "items": [{"phrase": 0, "repeats": 2}, {"phrase": 1, "repeats": 1}],
                "loop": true,
                "playing": true,
                "currentIndex": 1,
                "currentRepeat": 2
            })
        );
        let idle = view_from_meta(&meta, false, None, 0);
        assert_eq!(
            serde_json::to_value(&idle).unwrap(),
            json!({
                "ok": true,
                "items": [{"phrase": 0, "repeats": 2}, {"phrase": 1, "repeats": 1}],
                "loop": true,
                "playing": false,
                "currentIndex": null,
                "currentRepeat": 0
            })
        );
    }

    #[test]
    fn arrangement_handle_abort_clears_runtime_status() {
        let handle = ArrangementHandle::new(Arc::new(SeqRpc::with_socket("/tmp/nonexistent-arr.sock")));
        {
            let mut rt = handle.lock();
            rt.playing = true;
            rt.current_index = Some(2);
            rt.current_repeat = 3;
        }
        let generation = handle.abort_runtime();
        assert_eq!(handle.status(), (false, None, 0));
        assert_eq!(handle.lock().generation, generation);
        assert!(!handle.set_current(generation, 0, 1) || handle.status().0 == false);
        assert!(!handle.is_current(generation.wrapping_sub(1)));
    }
}
