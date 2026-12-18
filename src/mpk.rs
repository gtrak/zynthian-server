//! Hardware-first Akai MPK mini play profile (MIT).
//!
//! The MPK mini play / mk3 works with no browser open: ctrldev `mpk_own`
//! unloads any built-in MPK driver and unroutes the raw device from
//! Zynthian's router, the bridge taps its JACK capture port, and the realtime
//! callback (`jack::MpkTransformTable`) splits keys/controls (channel 1) and
//! pads (any other channel) onto the configured deck channels.  Mapped Q-Link
//! knob CCs are consumed by this task and mapped to server-side actions
//! (preset/sound selector, focus stepper, focused synth parameters, mixer
//! level and balance); `none` knobs and every other channel message pass
//! through to the keys target.
//!
//! Verified hardware facts live in `docs/mpk-mini-play.md`.  Persisted
//! settings: `/zynthian/zynthian-my-data/webui-mpk.json` (override with
//! `WEBUI_MPK_SETTINGS` for tests).  The browser mirror/remote is
//! `GET /api/mpk/state` + `POST /api/mpk/action`; request shapes, validation
//! and error mapping are documented in `docs/API.md`.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::jack::{
    JackBridge, MAX_TAPS, MpkKind as JackMpkKind, MpkTransformTable, TapEvent,
};
use crate::midi::{self, MpkKind};

/// Persisted MPK profile settings file.
pub const SETTINGS_FILE: &str = "/zynthian/zynthian-my-data/webui-mpk.json";
/// Q-Link knobs exposed by the profile (two banks × four knobs).
pub const KNOB_COUNT: usize = 8;
/// Relative knobs emit one ±1 step every this many CC units.
pub const REL_STEP: i32 = 4;
/// Hardware-pending relative steps are clamped to this many per action.
pub const MAX_PENDING_STEPS: i32 = 8;

const DEFAULT_ACTIONS: [&str; KNOB_COUNT] = [
    "presets", "focusDeck", "rack1", "rack2", "rack3", "rack4", "level", "balance",
];

/// Every action a knob may be mapped to.
pub const ALLOWED_ACTIONS: [&str; 13] = [
    "none",
    "presets",
    "focusDeck",
    "rack1",
    "rack2",
    "rack3",
    "rack4",
    "rack5",
    "rack6",
    "rack7",
    "rack8",
    "level",
    "balance",
];

fn default_actions() -> Vec<String> {
    DEFAULT_ACTIONS.iter().map(|a| a.to_string()).collect()
}

fn valid_knob_actions(actions: &[String]) -> bool {
    actions.len() == KNOB_COUNT
        && actions.iter().all(|a| ALLOWED_ACTIONS.contains(&a.as_str()))
}

/// Default Q-Link knob CCs: gen1 uses 48–55, mk3 uses 70–77.
pub fn default_ccs(kind: MpkKind) -> [u8; KNOB_COUNT] {
    let base: u8 = match kind {
        MpkKind::Gen1 => 48,
        MpkKind::Mk3 => 70,
    };
    std::array::from_fn(|i| base + i as u8)
}

// ---------------------------------------------------------------------------
// Knob actions

/// Parsed knob action (`rack1`..`rack8` carry the 0-based controller index).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KnobAction {
    None,
    Presets,
    FocusDeck,
    Rack(usize),
    Level,
    Balance,
}

impl KnobAction {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "none" => Some(Self::None),
            "presets" => Some(Self::Presets),
            "focusDeck" => Some(Self::FocusDeck),
            "level" => Some(Self::Level),
            "balance" => Some(Self::Balance),
            other => {
                let index = other.strip_prefix("rack")?.parse::<usize>().ok()?;
                (1..=8).contains(&index).then_some(Self::Rack(index - 1))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Settings (`webui-mpk.json`)

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MpkSettings {
    /// Saved keys target channel: `None` follows the focused deck, `Some(0..=15)`
    /// is a fixed output channel.
    pub keys_chan: Option<u8>,
    /// Saved pads target channel: `None` follows the keys target, `Some(0..=15)`
    /// is a fixed output channel.
    pub pads_chan: Option<u8>,
    pub knob_actions: Vec<String>,
    /// Legacy `keysDeck`/`padsDeck` chain ids read from an old file; resolved
    /// to channels and cleared once a live snapshot is available.
    #[serde(skip)]
    pub legacy_keys_deck: Option<u32>,
    #[serde(skip)]
    pub legacy_pads_deck: Option<u32>,
    /// True when the file used old `keysDeck`/`padsDeck` fields (even null)
    /// and should be rewritten in the channel format once decks are known.
    #[serde(skip)]
    pub legacy_present: bool,
}

impl Default for MpkSettings {
    fn default() -> Self {
        Self {
            keys_chan: None,
            pads_chan: None,
            knob_actions: default_actions(),
            legacy_keys_deck: None,
            legacy_pads_deck: None,
            legacy_present: false,
        }
    }
}

impl MpkSettings {
    fn sanitize(&mut self) {
        if self.keys_chan.is_some_and(|chan| chan > 15) {
            self.keys_chan = None;
        }
        if self.pads_chan.is_some_and(|chan| chan > 15) {
            self.pads_chan = None;
        }
        if !valid_knob_actions(&self.knob_actions) {
            self.knob_actions = default_actions();
        }
    }

    /// Parse a persisted document leniently: missing or invalid fields fall
    /// back to defaults without discarding the valid ones.  Returns `None`
    /// only when the document is not a JSON object.  Legacy `keysDeck` /
    /// `padsDeck` numbers are read only when the new channel fields are absent.
    fn from_persisted(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let chan = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok())
                .filter(|v| *v <= 15)
        };
        let deck_id = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
        };
        let has_legacy_keys = !object.contains_key("keysChan") && object.contains_key("keysDeck");
        let has_legacy_pads = !object.contains_key("padsChan") && object.contains_key("padsDeck");
        let keys_chan = chan("keysChan");
        let pads_chan = chan("padsChan");
        let legacy_keys_deck = if object.contains_key("keysChan") {
            None
        } else {
            deck_id("keysDeck")
        };
        let legacy_pads_deck = if object.contains_key("padsChan") {
            None
        } else {
            deck_id("padsDeck")
        };
        let knob_actions = object
            .get("knobActions")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .map(|v| v.as_str().map(str::to_string))
                    .collect::<Option<Vec<_>>>()
            })
            .filter(|actions| valid_knob_actions(actions))
            .unwrap_or_else(default_actions);
        let mut settings = Self {
            keys_chan,
            pads_chan,
            knob_actions,
            legacy_keys_deck,
            legacy_pads_deck,
            legacy_present: has_legacy_keys || has_legacy_pads,
        };
        settings.sanitize();
        Some(settings)
    }

    /// Resolve legacy deck ids to stable channel settings against live decks
    /// once a snapshot is available.  Clears the legacy fields and returns true
    /// when a migration ran; keeps them untouched while no snapshot is ready.
    pub fn migrate_legacy(&mut self, decks: &[MpkDeck], snapshot_available: bool) -> bool {
        if !snapshot_available
            || (!self.legacy_present
                && self.legacy_keys_deck.is_none()
                && self.legacy_pads_deck.is_none())
        {
            return false;
        }
        let resolve = |id: u32| {
            decks
                .iter()
                .find(|deck| deck.id == id)
                .and_then(|deck| deck.chan)
        };
        if let Some(id) = self.legacy_keys_deck.take() {
            if self.keys_chan.is_none() {
                self.keys_chan = resolve(id);
            }
        }
        if let Some(id) = self.legacy_pads_deck.take() {
            if self.pads_chan.is_none() {
                self.pads_chan = resolve(id);
            }
        }
        self.legacy_present = false;
        true
    }
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "webui-mpk.json".into());
    name.push(suffix);
    path.with_file_name(name)
}

/// Settings path (`WEBUI_MPK_SETTINGS` overrides the box default for tests).
pub fn settings_path() -> PathBuf {
    match std::env::var("WEBUI_MPK_SETTINGS") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path.trim()),
        _ => PathBuf::from(SETTINGS_FILE),
    }
}

fn parse_settings_text(text: &str) -> Option<MpkSettings> {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|value| MpkSettings::from_persisted(&value))
}

fn load_settings_at(path: &Path) -> MpkSettings {
    let mut settings = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| parse_settings_text(&text))
        .or_else(|| {
            std::fs::read_to_string(sibling(path, ".bak"))
                .ok()
                .and_then(|text| parse_settings_text(&text))
        })
        .unwrap_or_default();
    settings.sanitize();
    settings
}

/// Serialize + atomically replace `path` (`.tmp` + rename), keeping the
/// previous valid document as `<name>.bak` (best effort).
fn save_settings_at(path: &Path, settings: &MpkSettings) -> Result<(), String> {
    let mut sanitized = settings.clone();
    sanitized.sanitize();
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        }
    }
    if let Ok(previous) = std::fs::read_to_string(path) {
        // Only back up a document that still parses; a corrupt file must not
        // overwrite a good backup.
        if parse_settings_text(&previous).is_some() {
            let _ = std::fs::write(sibling(path, ".bak"), previous.as_bytes());
        }
    }
    let text = serde_json::to_string_pretty(&sanitized)
        .map_err(|e| format!("could not serialize MPK settings: {e}"))?;
    let tmp = sibling(path, ".tmp");
    std::fs::write(&tmp, text.as_bytes())
        .map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .map_err(|e| format!("could not replace {}: {e}", path.display()))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Pure knob / controller value mapping (unit-tested)

/// Relative-knob state: last raw CC value (baseline) and sub-step accumulator.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RelState {
    pub last: Option<u8>,
    pub accum: i32,
}

impl RelState {
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Feed one raw CC value (0..=127).  The first value only sets the
    /// baseline; after that every full ±4 CC units emits one ±1 step and any
    /// remainder stays accumulated for the next value.
    pub fn feed(&mut self, value: u8) -> i32 {
        let Some(last) = self.last else {
            self.last = Some(value);
            return 0;
        };
        self.last = Some(value);
        self.accum += value as i32 - last as i32;
        let steps = self.accum / REL_STEP;
        self.accum -= steps * REL_STEP;
        steps
    }
}

/// Add pending relative steps and clamp to ±[`MAX_PENDING_STEPS`].
pub fn add_pending_steps(pending: i32, steps: i32) -> i32 {
    pending
        .saturating_add(steps)
        .clamp(-MAX_PENDING_STEPS, MAX_PENDING_STEPS)
}

fn take_step(pending: &mut i32) -> Option<i32> {
    if *pending == 0 {
        return None;
    }
    let step = pending.signum();
    *pending -= step;
    Some(step)
}

/// Map a raw CC value (0..=127) onto a controller's range.  Toggles switch at
/// the midpoint (`cc >= 64` -> max, else min); continuous controllers use
/// `min + round(cc / 127 * (max - min))`.
pub fn rack_value(cc: u8, min: f64, max: f64, toggle: bool) -> f64 {
    let cc = cc.min(127);
    if toggle {
        if cc >= 64 { max } else { min }
    } else {
        min + (((cc as f64) / 127.0) * (max - min)).round()
    }
}

/// Raw CC value (0..=127) -> mixer level (0.0..=1.0).
pub fn level_value(cc: u8) -> f64 {
    cc.min(127) as f64 / 127.0
}

/// Raw CC value (0..=127) -> mixer balance (-1.0..=+1.0).
pub fn balance_value(cc: u8) -> f64 {
    (cc.min(127) as f64 / 127.0) * 2.0 - 1.0
}

fn json_value_number(value: f64) -> Value {
    if value.fract() == 0.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn format_value(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn knob_index_for_cc(cc: u8, ccs: Option<&[u8; KNOB_COUNT]>) -> Result<usize, String> {
    if let Some(ccs) = ccs {
        if let Some(index) = ccs.iter().position(|c| *c == cc) {
            return Ok(index);
        }
    } else {
        for kind in [MpkKind::Gen1, MpkKind::Mk3] {
            if let Some(index) = default_ccs(kind).iter().position(|c| *c == cc) {
                return Ok(index);
            }
        }
    }
    Err("CC is not mapped to an MPK knob".to_string())
}

/// Reset per-knob state for knobs whose action changed in a `set` request.
/// Unchanged knobs keep their baseline/remainder and pending absolute value.
fn reset_changed_knobs(
    old_actions: &[String],
    new_actions: &[String],
    rel: &mut [RelState; KNOB_COUNT],
    pending_abs: &mut [Option<u8>; KNOB_COUNT],
) {
    for index in 0..KNOB_COUNT {
        if old_actions.get(index) != new_actions.get(index) {
            rel[index].reset();
            pending_abs[index] = None;
        }
    }
}

// ---------------------------------------------------------------------------
// Zynthian state snapshot

#[derive(Clone, Debug, PartialEq)]
pub struct ControllerInfo {
    pub symbol: String,
    pub name: String,
    pub min: f64,
    pub max: f64,
    pub value: f64,
    pub toggle: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MpkDeck {
    pub id: u32,
    pub title: String,
    pub chan: Option<u8>,
    pub engine: Option<String>,
    pub bank: Option<String>,
    pub preset: Option<String>,
    /// Synth processor id + controllers (first `kind == "synth"` processor).
    pub proc_id: Option<i64>,
    pub controllers: Vec<ControllerInfo>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub decks: Vec<MpkDeck>,
    pub focused: Option<u32>,
}

fn parse_controllers(proc: &Value) -> Vec<ControllerInfo> {
    let Some(raw) = proc.get("controllers").and_then(Value::as_array) else {
        return Vec::new();
    };
    raw.iter()
        .filter_map(|c| {
            let symbol = c.get("symbol").and_then(Value::as_str)?;
            if symbol.is_empty() {
                return None;
            }
            let name = c
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.is_empty())
                .unwrap_or(symbol);
            Some(ControllerInfo {
                symbol: symbol.to_string(),
                name: name.to_string(),
                min: c.get("min").and_then(Value::as_f64).unwrap_or(0.0),
                max: c.get("max").and_then(Value::as_f64).unwrap_or(127.0),
                value: c.get("value").and_then(Value::as_f64).unwrap_or(0.0),
                toggle: c.get("toggle").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect()
}

fn resolve_focused(
    decks: &[MpkDeck],
    chain_ids: &[Option<u32>],
    active_chain_id: Option<u32>,
    active_chain: Option<usize>,
) -> Option<u32> {
    let exists = |id: u32| decks.iter().any(|d| d.id == id);
    if let Some(id) = active_chain_id {
        if exists(id) {
            return Some(id);
        }
    }
    if let Some(index) = active_chain {
        if let Some(Some(id)) = chain_ids.get(index) {
            if *id != 0 && exists(*id) {
                return Some(*id);
            }
        }
        if let Some(deck) = decks.get(index) {
            return Some(deck.id);
        }
        if let Ok(id) = u32::try_from(index) {
            if id != 0 && exists(id) {
                return Some(id);
            }
        }
    }
    decks.first().map(|d| d.id)
}

/// Engine labels come from Python `str()` in a few places, yielding the
/// literal `"None"`; treat blank/`none`/`null` labels as absent.
fn opt_label(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && !s.eq_ignore_ascii_case("none")
                && !s.eq_ignore_ascii_case("null")
        })
        .map(str::to_string)
}

/// Parse the ctrldev `state.json` snapshot into decks + focused deck.  Null,
/// missing or malformed fields parse as empty/None (never panics).
pub fn parse_snapshot(z: &Value) -> Snapshot {
    let chains = z
        .get("chains")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut decks = Vec::new();
    let mut chain_ids: Vec<Option<u32>> = Vec::with_capacity(chains.len());
    for chain in &chains {
        let id = chain
            .get("id")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        chain_ids.push(id);
        let Some(id) = id else { continue };
        if id == 0 {
            continue; // chain 0 is the Main bus, not a deck
        }
        let title = chain
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let chan = chain
            .get("midi_chan")
            .and_then(Value::as_u64)
            .and_then(|v| u8::try_from(v).ok())
            .filter(|v| *v <= 15);
        let synth = chain
            .get("processors")
            .and_then(Value::as_array)
            .and_then(|procs| {
                procs
                    .iter()
                    .find(|p| p.get("kind").and_then(Value::as_str) == Some("synth"))
            });
        let engine = opt_label(synth.and_then(|p| p.get("name")));
        let bank = opt_label(synth.and_then(|p| p.get("bank")));
        let preset = opt_label(synth.and_then(|p| p.get("preset")));
        let proc_id = synth.and_then(|p| p.get("id")).and_then(Value::as_i64);
        let controllers = synth.map(parse_controllers).unwrap_or_default();
        decks.push(MpkDeck {
            id,
            title,
            chan,
            engine,
            bank,
            preset,
            proc_id,
            controllers,
        });
    }
    let active_chain_id = z
        .get("active_chain_id")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    let active_chain = z
        .get("active_chain")
        .and_then(Value::as_u64)
        .map(|v| v as usize);
    let focused = resolve_focused(&decks, &chain_ids, active_chain_id, active_chain);
    Snapshot { decks, focused }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TargetResolution {
    /// First live deck using the keys target channel (may be `None` when a
    /// fixed channel currently has no deck).
    pub keys_deck: Option<u32>,
    /// First live deck using the pads target channel (may be `None`).
    pub pads_deck: Option<u32>,
    /// Resolved keys/pads output channels (0..=15).
    pub keys_chan: u8,
    pub pads_chan: u8,
}

/// Resolve the keys/pads targets from stable channel settings:
///
/// * keys: fixed `keysChan` when set (even if no deck uses that channel),
///   otherwise the focused/first deck (falling back to channel 0);
/// * pads: fixed `padsChan` when set, otherwise the keys target.
///
/// Resolved deck ids are the first live deck on the target channel (or the
/// focused/first deck for the follow-focus path), used for titles.
pub fn resolve_targets(
    decks: &[MpkDeck],
    focused: Option<u32>,
    settings: &MpkSettings,
) -> TargetResolution {
    let focused_deck = focused
        .and_then(|id| decks.iter().find(|deck| deck.id == id))
        .or_else(|| decks.first());
    let fixed_keys = settings.keys_chan.filter(|chan| *chan <= 15);
    let (keys_chan, keys_deck) = match fixed_keys {
        Some(chan) => (
            chan,
            decks
                .iter()
                .find(|deck| deck.chan == Some(chan))
                .map(|deck| deck.id),
        ),
        None => (
            focused_deck.and_then(|deck| deck.chan).unwrap_or(0),
            focused_deck.map(|deck| deck.id),
        ),
    };
    let fixed_pads = settings.pads_chan.filter(|chan| *chan <= 15);
    let (pads_chan, pads_deck) = match fixed_pads {
        Some(chan) => (
            chan,
            decks
                .iter()
                .find(|deck| deck.chan == Some(chan))
                .map(|deck| deck.id),
        ),
        None => (keys_chan, keys_deck),
    };
    TargetResolution {
        keys_deck,
        pads_deck,
        keys_chan,
        pads_chan,
    }
}

fn deck_label(deck: &MpkDeck) -> String {
    deck.preset
        .clone()
        .or_else(|| deck.engine.clone())
        .or_else(|| (!deck.title.is_empty()).then(|| deck.title.clone()))
        .unwrap_or_else(|| "?".to_string())
}

// ---------------------------------------------------------------------------
// Device detection

#[derive(Clone, Debug, PartialEq)]
struct DetectedMpk {
    name: String,
    capture: u8,
    tap: u8,
    zmip: Option<u8>,
    kind: MpkKind,
    ccs: [u8; KNOB_COUNT],
}

impl DetectedMpk {
    fn kind_name(&self) -> &'static str {
        match self.kind {
            MpkKind::Gen1 => "gen1",
            MpkKind::Mk3 => "mk3",
        }
    }

    fn view_json(&self) -> Value {
        json!({
            "name": self.name,
            "capture": self.capture,
            "zmip": self.zmip,
            "kind": self.kind_name(),
            "ccs": self.ccs.to_vec(),
        })
    }
}

fn match_zmip(z: &Value, device: &midi::MidiDevice) -> Option<u8> {
    let zdevs = z.get("devices").and_then(Value::as_array)?;
    for zd in zdevs {
        let uid = zd.get("uid").and_then(Value::as_str).unwrap_or("");
        let name = zd.get("name").and_then(Value::as_str).unwrap_or("");
        let uid_match = !uid.is_empty()
            && (device.name == uid || device.aliases.iter().any(|a| a == uid));
        let name_match = !name.is_empty()
            && (name.eq_ignore_ascii_case(&device.name)
                || device.aliases.iter().any(|a| a.eq_ignore_ascii_case(name)));
        if uid_match || name_match {
            if let Some(zmip) = zd
                .get("zmip")
                .and_then(Value::as_u64)
                .and_then(|v| u8::try_from(v).ok())
            {
                return Some(zmip);
            }
        }
    }
    None
}

fn detect_mpk_devices(all: &[midi::MidiDevice], z: &Value) -> Vec<DetectedMpk> {
    let mut out = Vec::new();
    for (tap, device) in midi::tap_slots(all) {
        let Some(kind) = midi::mpk_kind(&device.name) else {
            continue;
        };
        if device.index == 0 || device.index > u8::MAX as u32 {
            continue;
        }
        out.push(DetectedMpk {
            name: device.name.clone(),
            capture: device.index as u8,
            tap,
            zmip: match_zmip(z, device),
            kind,
            ccs: default_ccs(kind),
        });
    }
    out.sort_by_key(|d| d.capture);
    out
}

// ---------------------------------------------------------------------------
// View builder (pure; unit-tested against synthetic snapshots)

/// Bump the view revision.  Every render stamps the next revision into the
/// view JSON, so a snapshot polled from `/api/mpk/state` before an action
/// always carries a strictly smaller `rev` than the action's reply; the UI
/// uses that to discard out-of-order polls.
fn next_rev(rev: &mut u64) -> u64 {
    *rev = rev.saturating_add(1);
    *rev
}

fn build_view(
    devices: &[DetectedMpk],
    settings: &MpkSettings,
    decks: &[MpkDeck],
    focused: Option<u32>,
    knob_values: &[Option<u8>; KNOB_COUNT],
    last_action: Option<&str>,
    rev: u64,
) -> Value {
    let resolved = resolve_targets(decks, focused, settings);
    let deck_for = |id: Option<u32>| id.and_then(|id| decks.iter().find(|d| d.id == id));
    let focused_deck = focused
        .filter(|id| decks.iter().any(|d| d.id == *id))
        .and_then(|id| deck_for(Some(id)));
    let keys_deck = deck_for(resolved.keys_deck);
    let pads_deck = deck_for(resolved.pads_deck);
    let ccs = devices
        .first()
        .map(|d| d.ccs)
        .unwrap_or_else(|| default_ccs(MpkKind::Gen1));
    json!({
        "ok": true,
        "rev": rev,
        "devices": devices.iter().map(DetectedMpk::view_json).collect::<Vec<_>>(),
        "owned": !devices.is_empty(),
        "keysChan": settings.keys_chan,
        "padsChan": settings.pads_chan,
        "keysTarget": resolved.keys_chan,
        "padsTarget": resolved.pads_chan,
        "keysTitle": keys_deck.map(|d| d.title.clone()),
        "padsTitle": pads_deck.map(|d| d.title.clone()),
        "focusedDeck": focused_deck.map(|d| d.id),
        "focusedTitle": focused_deck.map(|d| d.title.clone()),
        "focusedChan": focused_deck.and_then(|d| d.chan),
        "focusedEngine": focused_deck.and_then(|d| d.engine.clone()),
        "focusedBank": focused_deck.and_then(|d| d.bank.clone()),
        "focusedPreset": focused_deck.and_then(|d| d.preset.clone()),
        "knobActions": settings.knob_actions,
        "knobCcs": ccs.to_vec(),
        "knobValues": knob_values
            .iter()
            .map(|v| match v {
                Some(v) => json!(*v),
                None => Value::Null,
            })
            .collect::<Vec<_>>(),
        "lastAction": last_action,
        "decks": decks.iter().map(|d| json!({
            "id": d.id,
            "title": d.title,
            "chan": d.chan,
            "engine": d.engine,
            "bank": d.bank,
            "preset": d.preset,
            "focused": Some(d.id) == focused,
        })).collect::<Vec<_>>(),
    })
}

// ---------------------------------------------------------------------------
// Request validation (`POST /api/mpk/action`)

#[derive(Clone, Debug, PartialEq)]
pub enum MpkAction {
    Set {
        keys_chan: Option<Option<u8>>,
        pads_chan: Option<Option<u8>>,
        knob_actions: Option<Vec<String>>,
    },
    Preset {
        step: i32,
    },
    Focus {
        step: i32,
    },
    Cc {
        cc: u8,
        value: u8,
    },
}

fn parse_action(action: &Value) -> Result<MpkAction, String> {
    let object = action
        .as_object()
        .ok_or_else(|| "action body must be a JSON object".to_string())?;
    let kind = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "action must be a string".to_string())?;
    let allowed: &[&str] = match kind {
        "set" => &["action", "keysChan", "padsChan", "knobActions"],
        "preset" | "focus" => &["action", "step"],
        "cc" => &["action", "cc", "value"],
        other => return Err(format!("unknown action '{other}'")),
    };
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unexpected field '{key}'"));
        }
    }
    match kind {
        "set" => parse_set_action(object),
        "preset" | "focus" => {
            let step = parse_step(object)?;
            if kind == "preset" {
                Ok(MpkAction::Preset { step })
            } else {
                Ok(MpkAction::Focus { step })
            }
        }
        _ => parse_cc_action(object),
    }
}

fn parse_chan_field(value: Option<&Value>, name: &str) -> Result<Option<Option<u8>>, String> {
    match value {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(v) => {
            let raw = v
                .as_u64()
                .ok_or_else(|| format!("{name} must be null or an integer 0..=15"))?;
            if raw > 15 {
                return Err(format!("{name} must be null or an integer 0..=15"));
            }
            Ok(Some(Some(raw as u8)))
        }
    }
}

fn parse_set_action(object: &serde_json::Map<String, Value>) -> Result<MpkAction, String> {
    let keys_chan = parse_chan_field(object.get("keysChan"), "keysChan")?;
    let pads_chan = parse_chan_field(object.get("padsChan"), "padsChan")?;
    let knob_actions = match object.get("knobActions") {
        None => None,
        Some(v) => {
            let arr = v
                .as_array()
                .ok_or_else(|| "knobActions must be an array of 8 actions".to_string())?;
            if arr.len() != KNOB_COUNT {
                return Err(format!(
                    "knobActions must have exactly {KNOB_COUNT} entries"
                ));
            }
            let mut actions = Vec::with_capacity(KNOB_COUNT);
            for item in arr {
                let name = item
                    .as_str()
                    .ok_or_else(|| "knobActions entries must be strings".to_string())?;
                if !ALLOWED_ACTIONS.contains(&name) {
                    return Err(format!("unknown knob action '{name}'"));
                }
                actions.push(name.to_string());
            }
            Some(actions)
        }
    };
    if keys_chan.is_none() && pads_chan.is_none() && knob_actions.is_none() {
        return Err(
            "at least one of keysChan, padsChan, knobActions is required".to_string(),
        );
    }
    Ok(MpkAction::Set {
        keys_chan,
        pads_chan,
        knob_actions,
    })
}

fn parse_step(object: &serde_json::Map<String, Value>) -> Result<i32, String> {
    let raw = object
        .get("step")
        .ok_or_else(|| "step is required".to_string())?;
    let step = raw
        .as_i64()
        .ok_or_else(|| "step must be an integer".to_string())?;
    if step == 0 || !(-16..=16).contains(&step) {
        return Err("step must be a non-zero integer between -16 and 16".to_string());
    }
    Ok(step as i32)
}

fn parse_cc_action(object: &serde_json::Map<String, Value>) -> Result<MpkAction, String> {
    let field = |key: &str| -> Result<u8, String> {
        let raw = object
            .get(key)
            .ok_or_else(|| format!("{key} is required"))?;
        let value = raw
            .as_u64()
            .ok_or_else(|| format!("{key} must be an integer"))?;
        if value > 127 {
            return Err(format!("{key} must be between 0 and 127"));
        }
        Ok(value as u8)
    };
    Ok(MpkAction::Cc {
        cc: field("cc")?,
        value: field("value")?,
    })
}

// ---------------------------------------------------------------------------
// Task state

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct PendingSteps {
    presets: i32,
    focus: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Effect {
    PresetStep(i32),
    FocusStep(i32),
    Rack { index: usize, cc: u8 },
    Level { cc: u8 },
    Balance { cc: u8 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum EffectOutcome {
    /// Nothing to control (no focused deck / controller out of range).
    Ignored,
    /// Action completed; payload is the human `lastAction` string.
    Done(String),
}

struct MpkInner {
    bridge: Arc<JackBridge>,
    cmd_seq: Arc<AtomicUsize>,
    view: Arc<Mutex<Value>>,
    settings_path: PathBuf,
    settings: MpkSettings,
    devices: Vec<DetectedMpk>,
    decks: Vec<MpkDeck>,
    focused: Option<u32>,
    published: Option<MpkTransformTable>,
    knob_values: [Option<u8>; KNOB_COUNT],
    rel: [RelState; KNOB_COUNT],
    pending_steps: PendingSteps,
    pending_abs: [Option<u8>; KNOB_COUNT],
    last_action: Option<String>,
    /// Monotonic revision of the rendered view (see `next_rev`).
    rev: u64,
}

impl MpkInner {
    fn knob_ccs(&self) -> [u8; KNOB_COUNT] {
        self.devices
            .first()
            .map(|d| d.ccs)
            .unwrap_or_else(|| default_ccs(MpkKind::Gen1))
    }

    fn focused_deck(&self) -> Option<&MpkDeck> {
        self.focused
            .and_then(|id| self.decks.iter().find(|d| d.id == id))
            .or_else(|| self.decks.first())
    }

    fn build_transform(&self) -> MpkTransformTable {
        let resolved = resolve_targets(&self.decks, self.focused, &self.settings);
        let mut table = MpkTransformTable {
            keys_chan: resolved.keys_chan,
            pads_chan: resolved.pads_chan,
            ..MpkTransformTable::default()
        };
        for (index, cc) in self.knob_ccs().iter().enumerate() {
            let action = self
                .settings
                .knob_actions
                .get(index)
                .map(String::as_str)
                .unwrap_or("none");
            if KnobAction::parse(action).is_some_and(|a| a != KnobAction::None) {
                table.consume_cc[*cc as usize & 0x7F] = true;
            }
        }
        for device in &self.devices {
            let Some(slot) = (device.tap as usize)
                .checked_sub(1)
                .filter(|slot| *slot < MAX_TAPS)
            else {
                continue;
            };
            table.capture[slot] = device.capture;
            table.kind[slot] = match device.kind {
                MpkKind::Gen1 => JackMpkKind::Gen1,
                MpkKind::Mk3 => JackMpkKind::Mk3,
            };
        }
        table
    }

    fn publish_transform(&mut self) {
        let next = self.build_transform();
        if self.published.as_ref() != Some(&next) {
            self.bridge.set_mpk_transform(next.clone());
            self.published = Some(next);
        }
    }

    fn view_json(&mut self) -> Value {
        let rev = next_rev(&mut self.rev);
        build_view(
            &self.devices,
            &self.settings,
            &self.decks,
            self.focused,
            &self.knob_values,
            self.last_action.as_deref(),
            rev,
        )
    }

    /// Render the view with the next revision and publish it as the
    /// `/api/mpk/state` snapshot.  Hardware taps, API actions/CC injection and
    /// the periodic tick all render here, so an action reply always carries a
    /// strictly greater `rev` than any snapshot taken before it.
    fn render_view(&mut self) -> Value {
        let view = self.view_json();
        if let Ok(mut slot) = self.view.lock() {
            *slot = view.clone();
        }
        crate::events::publish(json!({"type": "mpk", "state": view.clone()}));
        view
    }

    fn apply_state(&mut self, z: &Value) {
        let snapshot = parse_snapshot(z);
        self.decks = snapshot.decks;
        self.focused = snapshot.focused;
        let snapshot_available = !self.decks.is_empty();
        if self.settings.migrate_legacy(&self.decks, snapshot_available) {
            if let Err(e) = save_settings_at(&self.settings_path, &self.settings) {
                eprintln!("mpk: could not save migrated settings: {e}");
            }
        }
        self.publish_transform();
    }

    fn refresh_state(&mut self) {
        let z = crate::read_zynthian_state_arc();
        self.apply_state(&z);
    }

    fn refresh_devices(&mut self) -> bool {
        let all = midi::devices(&self.bridge);
        midi::ensure_device_wiring(&self.bridge, &all);
        let z = crate::read_zynthian_state_arc();
        let detected = detect_mpk_devices(&all, &z);
        let changed = detected != self.devices;
        self.devices = detected;
        changed
    }

    fn send_mpk_own(&self) {
        let id = crate::next_cmd_id(&self.cmd_seq);
        let text =
            serde_json::to_string(&json!({"cmd": "mpk_own", "id": id})).unwrap_or_default();
        self.bridge.send_ctrl(&text);
    }

    // ---- knob handling ----------------------------------------------------

    fn apply_knob_cc(&mut self, index: usize, value: u8) {
        if index >= KNOB_COUNT {
            return;
        }
        let value = value & 0x7F;
        self.knob_values[index] = Some(value);
        let action = self
            .settings
            .knob_actions
            .get(index)
            .map(String::as_str)
            .unwrap_or("none");
        match KnobAction::parse(action) {
            Some(KnobAction::Presets) => {
                let steps = self.rel[index].feed(value);
                if steps != 0 {
                    self.pending_steps.presets =
                        add_pending_steps(self.pending_steps.presets, steps);
                }
            }
            Some(KnobAction::FocusDeck) => {
                let steps = self.rel[index].feed(value);
                if steps != 0 {
                    self.pending_steps.focus = add_pending_steps(self.pending_steps.focus, steps);
                }
            }
            Some(KnobAction::Rack(_)) | Some(KnobAction::Level) | Some(KnobAction::Balance) => {
                self.pending_abs[index] = Some(value);
            }
            _ => {}
        }
    }

    fn knob_index(&self, cc: u8) -> Result<usize, String> {
        knob_index_for_cc(cc, self.devices.first().map(|d| &d.ccs))
    }

    /// Pop the next queued hardware effect: relative steps first (presets then
    /// focus, one ±1 step per pop), then the lowest-index pending absolute
    /// knob (latest CC value wins).
    fn take_pending_effect(&mut self) -> Option<Effect> {
        if let Some(step) = take_step(&mut self.pending_steps.presets) {
            return Some(Effect::PresetStep(step));
        }
        if let Some(step) = take_step(&mut self.pending_steps.focus) {
            return Some(Effect::FocusStep(step));
        }
        for index in 0..KNOB_COUNT {
            let Some(cc) = self.pending_abs[index].take() else {
                continue;
            };
            let action = self
                .settings
                .knob_actions
                .get(index)
                .map(String::as_str)
                .unwrap_or("none");
            match KnobAction::parse(action) {
                Some(KnobAction::Rack(n)) => return Some(Effect::Rack { index: n, cc }),
                Some(KnobAction::Level) => return Some(Effect::Level { cc }),
                Some(KnobAction::Balance) => return Some(Effect::Balance { cc }),
                _ => continue,
            }
        }
        None
    }

    // ---- effect execution -------------------------------------------------

    async fn execute_effect(&mut self, effect: Effect) -> Result<EffectOutcome, String> {
        match effect {
            Effect::PresetStep(step) => self.effect_preset_step(step).await,
            Effect::FocusStep(step) => self.effect_focus_step(step).await,
            Effect::Rack { index, cc } => self.effect_rack(index, cc).await,
            Effect::Level { cc } => self.effect_level(cc).await,
            Effect::Balance { cc } => self.effect_balance(cc).await,
        }
    }

    async fn effect_preset_step(&mut self, step: i32) -> Result<EffectOutcome, String> {
        self.refresh_state();
        let Some(deck) = self.focused_deck().cloned() else {
            return Err("no focused deck".to_string());
        };
        let z = crate::send_ctrl_wait(
            &self.bridge,
            &self.cmd_seq,
            json!({"cmd": "preset_step", "chain_id": deck.id, "step": step}),
        )
        .await;
        if z.is_null() {
            return Err("command failed".to_string());
        }
        self.apply_state(&z);
        let label = self
            .focused_deck()
            .map(deck_label)
            .unwrap_or_else(|| deck_label(&deck));
        Ok(EffectOutcome::Done(format!("preset {:+} -> {}", step, label)))
    }

    async fn effect_focus_step(&mut self, step: i32) -> Result<EffectOutcome, String> {
        self.refresh_state();
        let len = self.decks.len();
        if len == 0 {
            return Err("no decks".to_string());
        }
        let current = self.focused_deck().map(|d| d.id);
        let index = current
            .and_then(|id| self.decks.iter().position(|d| d.id == id))
            .unwrap_or(0) as i64;
        let next_index = (index + i64::from(step)).rem_euclid(len as i64) as usize;
        let next = self.decks[next_index].clone();
        let z = crate::send_ctrl_wait(
            &self.bridge,
            &self.cmd_seq,
            json!({"cmd": "focus", "chain_id": next.id}),
        )
        .await;
        if z.is_null() {
            return Err("command failed".to_string());
        }
        self.apply_state(&z);
        let title = self
            .focused_deck()
            .map(|d| d.title.clone())
            .unwrap_or_else(|| next.title.clone());
        Ok(EffectOutcome::Done(format!("focus -> {title}")))
    }

    async fn effect_rack(&mut self, index: usize, cc: u8) -> Result<EffectOutcome, String> {
        self.refresh_state();
        let Some(deck) = self.focused_deck().cloned() else {
            return Ok(EffectOutcome::Ignored);
        };
        let Some(proc_id) = deck.proc_id else {
            return Ok(EffectOutcome::Ignored);
        };
        let Some(controller) = deck.controllers.get(index).cloned() else {
            return Ok(EffectOutcome::Ignored);
        };
        let value = rack_value(cc, controller.min, controller.max, controller.toggle);
        let z = crate::send_ctrl_wait(
            &self.bridge,
            &self.cmd_seq,
            json!({
                "cmd": "set_param",
                "chain_id": deck.id,
                "proc_id": proc_id,
                "symbol": controller.symbol,
                "value": json_value_number(value),
            }),
        )
        .await;
        if z.is_null() {
            return Err("command failed".to_string());
        }
        self.apply_state(&z);
        Ok(EffectOutcome::Done(format!(
            "{} {}",
            controller.name,
            format_value(value)
        )))
    }

    async fn effect_level(&mut self, cc: u8) -> Result<EffectOutcome, String> {
        self.refresh_state();
        let Some(deck) = self.focused_deck().cloned() else {
            return Ok(EffectOutcome::Ignored);
        };
        let level = level_value(cc);
        let z = crate::send_ctrl_wait(
            &self.bridge,
            &self.cmd_seq,
            json!({"cmd": "mixer", "chain_id": deck.id, "level": level}),
        )
        .await;
        if z.is_null() {
            return Err("command failed".to_string());
        }
        self.apply_state(&z);
        Ok(EffectOutcome::Done(format!("level {:.2}", level)))
    }

    async fn effect_balance(&mut self, cc: u8) -> Result<EffectOutcome, String> {
        self.refresh_state();
        let Some(deck) = self.focused_deck().cloned() else {
            return Ok(EffectOutcome::Ignored);
        };
        let balance = balance_value(cc);
        let z = crate::send_ctrl_wait(
            &self.bridge,
            &self.cmd_seq,
            json!({"cmd": "mixer", "chain_id": deck.id, "balance": balance}),
        )
        .await;
        if z.is_null() {
            return Err("command failed".to_string());
        }
        self.apply_state(&z);
        Ok(EffectOutcome::Done(format!("balance {:.2}", balance)))
    }

    async fn process_pending_effect(&mut self) -> bool {
        let Some(effect) = self.take_pending_effect() else {
            return false;
        };
        match self.execute_effect(effect).await {
            Ok(EffectOutcome::Done(message)) => self.last_action = Some(message),
            Ok(EffectOutcome::Ignored) => {}
            Err(_) => self.last_action = Some("command failed".to_string()),
        }
        true
    }

    async fn run_api_effect(&mut self, effect: Effect) -> Result<(), String> {
        match self.execute_effect(effect).await? {
            EffectOutcome::Done(message) => {
                self.last_action = Some(message);
                Ok(())
            }
            EffectOutcome::Ignored => Ok(()),
        }
    }

    // ---- input / actions --------------------------------------------------

    fn handle_tap(&mut self, ev: TapEvent) {
        let Some(device) = self.devices.iter().find(|d| d.capture == ev.dev) else {
            return;
        };
        let bytes = ev.pkt.as_slice();
        if bytes.len() < 3 {
            return;
        }
        let status = bytes[0];
        if status & 0xF0 != 0xB0 || status & 0x0F != 0 {
            return;
        }
        let cc = bytes[1] & 0x7F;
        let value = bytes[2] & 0x7F;
        let Some(index) = device.ccs.iter().position(|c| *c == cc) else {
            return;
        };
        self.apply_knob_cc(index, value);
        self.render_view();
    }

    async fn handle_action(&mut self, action: Value) -> Result<Value, String> {
        match parse_action(&action)? {
            MpkAction::Set {
                keys_chan,
                pads_chan,
                knob_actions,
            } => {
                let old_actions = self.settings.knob_actions.clone();
                if let Some(chan) = keys_chan {
                    self.settings.keys_chan = chan;
                    self.settings.legacy_keys_deck = None;
                }
                if let Some(chan) = pads_chan {
                    self.settings.pads_chan = chan;
                    self.settings.legacy_pads_deck = None;
                }
                if let Some(actions) = knob_actions {
                    self.settings.knob_actions = actions;
                }
                self.settings.sanitize();
                // A changed action starts a fresh baseline and drops any
                // absolute CC queued for the old action.
                reset_changed_knobs(
                    &old_actions,
                    &self.settings.knob_actions,
                    &mut self.rel,
                    &mut self.pending_abs,
                );
                save_settings_at(&self.settings_path, &self.settings)?;
                self.publish_transform();
                Ok(self.render_view())
            }
            MpkAction::Preset { step } => {
                self.run_api_effect(Effect::PresetStep(step)).await?;
                Ok(self.render_view())
            }
            MpkAction::Focus { step } => {
                self.run_api_effect(Effect::FocusStep(step)).await?;
                Ok(self.render_view())
            }
            MpkAction::Cc { cc, value } => {
                let index = self.knob_index(cc)?;
                self.apply_knob_cc(index, value);
                while let Some(effect) = self.take_pending_effect() {
                    self.run_api_effect(effect).await?;
                }
                Ok(self.render_view())
            }
        }
    }

    // ---- periodic loop ----------------------------------------------------

    async fn startup(&mut self) {
        if !self.devices.is_empty() {
            self.send_mpk_own();
        }
        self.render_view();
    }

    async fn shutdown(&mut self) {
        let id = crate::next_cmd_id(&self.cmd_seq);
        let text =
            serde_json::to_string(&json!({"cmd": "mpk_release", "id": id})).unwrap_or_default();
        self.bridge.send_ctrl(&text);
        tokio::time::sleep(Duration::from_millis(40)).await;
        eprintln!("mpk: released MPK mini play");
    }

    fn has_pending_effect(&self) -> bool {
        self.pending_steps.presets != 0
            || self.pending_steps.focus != 0
            || self.pending_abs.iter().any(|v| v.is_some())
    }

    fn handle_event(&mut self, value: &Value) {
        match value.get("type").and_then(Value::as_str) {
            Some("state") => {
                let Some(z) = value.get("state").and_then(|state| state.get("zynthian")) else {
                    return;
                };
                let before = Snapshot {
                    decks: self.decks.clone(),
                    focused: self.focused,
                };
                let after = parse_snapshot(z);
                if before == after {
                    return;
                }
                self.apply_state(z);
                self.publish_transform();
                self.render_view();
            }
            Some("graph") => {
                if self.refresh_devices() {
                    self.publish_transform();
                }
                if !self.devices.is_empty() {
                    self.send_mpk_own();
                }
                self.render_view();
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Public handle / service entry point

enum MpkMsg {
    Tap(TapEvent),
    Action {
        action: Value,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

/// Handle to the MPK profile task (state snapshot + action channel).
pub struct MpkHandle {
    tx: mpsc::UnboundedSender<MpkMsg>,
    view: Arc<Mutex<Value>>,
}

impl MpkHandle {
    /// Current `/api/mpk/state` snapshot.
    pub fn view(&self) -> Value {
        self.view
            .lock()
            .map(|v| v.clone())
            .unwrap_or_else(|_| json!({"ok": false, "rev": 0}))
    }

    /// Hand one tapped hardware event to the MPK task (non-blocking).
    pub fn on_tap(&self, ev: TapEvent) {
        let _ = self.tx.send(MpkMsg::Tap(ev));
    }

    /// Run one `/api/mpk/action` and return the resulting state snapshot.
    pub async fn action(&self, action: Value) -> Result<Value, String> {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(MpkMsg::Action { action, reply }).is_err() {
            return Err("mpk task unavailable".to_string());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("mpk task unavailable".to_string()),
        }
    }

    /// Return the raw MPK port to Zynthian's router and stop the task.
    pub async fn shutdown(&self) {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(MpkMsg::Shutdown { reply }).is_ok() {
            let _ = tokio::time::timeout(Duration::from_millis(200), rx).await;
        }
    }
}

/// Spawn the MPK profile task and return its handle.
pub fn spawn(bridge: Arc<JackBridge>, cmd_seq: Arc<AtomicUsize>) -> Arc<MpkHandle> {
    let path = settings_path();
    let settings = load_settings_at(&path);
    let view = Arc::new(Mutex::new(json!({"ok": false, "rev": 0})));
    let mut inner = MpkInner {
        bridge,
        cmd_seq,
        view: view.clone(),
        settings_path: path,
        settings,
        devices: Vec::new(),
        decks: Vec::new(),
        focused: None,
        published: None,
        knob_values: [None; KNOB_COUNT],
        rel: [RelState::default(); KNOB_COUNT],
        pending_steps: PendingSteps::default(),
        pending_abs: [None; KNOB_COUNT],
        last_action: None,
        rev: 0,
    };
    inner.refresh_devices();
    inner.refresh_state();
    inner.publish_transform();
    inner.render_view();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let handle = Arc::new(MpkHandle {
        tx,
        view: view.clone(),
    });

    tokio::spawn(async move {
        inner.startup().await;
        let mut bus = crate::events::subscribe();
        loop {
            let pending = inner.has_pending_effect();
            tokio::select! {
                msg = rx.recv() => {
                    let Some(msg) = msg else { break };
                    match msg {
                        MpkMsg::Tap(ev) => inner.handle_tap(ev),
                        MpkMsg::Action { action, reply } => {
                            let result = inner.handle_action(action).await;
                            let _ = reply.send(result);
                        }
                        MpkMsg::Shutdown { reply } => {
                            inner.shutdown().await;
                            let _ = reply.send(());
                            break;
                        }
                    }
                }
                ev = bus.recv() => match ev {
                    Ok(value) => inner.handle_event(&value),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                },
                _ = tokio::time::sleep(Duration::from_millis(100)), if pending => {
                    if inner.process_pending_effect().await {
                        inner.render_view();
                    }
                }
            }
        }
    });

    handle
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEMP_DIRS: AtomicUsize = AtomicUsize::new(0);

    fn temp_settings_path(tag: &str) -> PathBuf {
        let n = TEMP_DIRS.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "webui-mpk-test-{}-{n}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir.join("webui-mpk.json")
    }

    fn midi_dev(index: u32, name: &str) -> midi::MidiDevice {
        midi::MidiDevice {
            index,
            name: name.to_string(),
            aliases: vec![format!("USB:1.1.4/{name} IN 1"), name.to_string()],
            capture_port: format!("system:midi_capture_{index}"),
            playback_port: format!("system:midi_playback_{index}"),
            connected_to: Vec::new(),
        }
    }

    fn sample_state() -> Value {
        json!({
            "devices": [
                {"zmip": 2, "uid": "USB:1.1.4/MPK mini play MIDI 1 IN 1", "name": "MPK mini play MIDI 1"},
            ],
            "chains": [
                {"id": 0, "title": "Main", "midi_chan": null, "processors": []},
                {
                    "id": 1,
                    "title": "ZynAddSubFX",
                    "midi_chan": 0,
                    "processors": [
                        {"id": 10, "kind": "fx", "name": "Reverb", "controllers": []},
                        {
                            "id": 11,
                            "kind": "synth",
                            "name": "ZynAddSubFX",
                            "bank": null,
                            "preset": "Brass",
                            "controllers": [
                                {"symbol": "volume", "name": "volume", "value": 96, "min": 0, "max": 127, "toggle": false},
                                {"symbol": "filter cutoff", "name": "filter cutoff", "value": 80, "min": 0, "max": 127, "toggle": false},
                                {"symbol": "bypass", "name": "bypass", "value": 0, "min": 0, "max": 1, "toggle": true},
                            ],
                        },
                    ],
                },
                {
                    "id": 2,
                    "title": "JC303",
                    "midi_chan": 1,
                    "processors": [
                        {"id": 20, "kind": "synth", "name": "JC303", "bank": "Bass", "preset": "Acid", "controllers": []},
                    ],
                },
            ],
            "active_chain": 1,
            "active_chain_id": 1,
        })
    }

    fn gen1_device() -> DetectedMpk {
        DetectedMpk {
            name: "MPK mini play MIDI 1".to_string(),
            capture: 3,
            tap: 1,
            zmip: Some(2),
            kind: MpkKind::Gen1,
            ccs: default_ccs(MpkKind::Gen1),
        }
    }

    #[test]
    fn mpk_detection_and_default_ccs() {
        assert_eq!(midi::mpk_kind("MPK mini play MIDI 1"), Some(MpkKind::Gen1));
        assert_eq!(midi::mpk_kind("MPK mini play mk3"), Some(MpkKind::Mk3));
        assert_eq!(midi::mpk_kind("MPK mini mk3"), None);
        assert_eq!(midi::mpk_kind("LPK25 MIDI 1"), None);
        assert_eq!(midi::mpk_kind("Launchpad X LPX DAW"), None);
        assert_eq!(midi::mpk_kind("generic MIDI"), None);
        assert_eq!(default_ccs(MpkKind::Gen1), [48, 49, 50, 51, 52, 53, 54, 55]);
        assert_eq!(default_ccs(MpkKind::Mk3), [70, 71, 72, 73, 74, 75, 76, 77]);
        assert_eq!(KnobAction::parse("rack1"), Some(KnobAction::Rack(0)));
        assert_eq!(KnobAction::parse("rack8"), Some(KnobAction::Rack(7)));
        assert_eq!(KnobAction::parse("rack9"), None);
        assert_eq!(KnobAction::parse("bogus"), None);
    }

    #[test]
    fn detects_mpk_devices_with_tap_slot_zmip_and_default_ccs() {
        let all = vec![
            midi_dev(1, "LPK25"),
            midi_dev(3, "MPK mini play MIDI 1"),
            midi_dev(5, "MPK mini play mk3"),
        ];
        let z = json!({"devices": [
            {"zmip": 2, "uid": "USB:1.1.4/MPK mini play MIDI 1 IN 1", "name": "MPK mini play MIDI 1"},
        ]});
        let found = detect_mpk_devices(&all, &z);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].name, "MPK mini play MIDI 1");
        assert_eq!(found[0].capture, 3);
        assert_eq!(found[0].tap, 2);
        assert_eq!(found[0].zmip, Some(2));
        assert_eq!(found[0].kind, MpkKind::Gen1);
        assert_eq!(found[0].ccs, default_ccs(MpkKind::Gen1));
        assert_eq!(found[1].capture, 5);
        assert_eq!(found[1].tap, 3);
        assert_eq!(found[1].zmip, None);
        assert_eq!(found[1].kind, MpkKind::Mk3);
        assert_eq!(found[1].ccs, default_ccs(MpkKind::Mk3));
    }

    #[test]
    fn settings_defaults_and_sanitize_invalid_values() {
        let s = MpkSettings::default();
        assert_eq!(s.keys_chan, None);
        assert_eq!(s.pads_chan, None);
        assert_eq!(s.legacy_keys_deck, None);
        assert_eq!(s.legacy_pads_deck, None);
        assert_eq!(s.knob_actions, default_actions());

        let parsed = MpkSettings::from_persisted(&json!({
            "keysChan": 2,
            "padsChan": "nope",
            "knobActions": ["presets", "focusDeck"],
        }))
        .expect("object");
        assert_eq!(parsed.keys_chan, Some(2));
        assert_eq!(parsed.pads_chan, None);
        assert_eq!(parsed.legacy_keys_deck, None);
        assert_eq!(parsed.legacy_pads_deck, None);
        // Wrong length -> whole array falls back to defaults.
        assert_eq!(parsed.knob_actions, default_actions());

        let mut bad = default_actions();
        bad[2] = "rack9".into();
        let parsed = MpkSettings::from_persisted(&json!({"knobActions": bad})).expect("object");
        assert_eq!(parsed.knob_actions, default_actions());

        let parsed = MpkSettings::from_persisted(&json!({})).expect("object");
        assert_eq!(parsed, MpkSettings::default());

        // Old files carrying keysDeck/padsDeck (even null) need one rewrite.
        let parsed = MpkSettings::from_persisted(&json!({
            "keysDeck": null,
            "padsDeck": null,
            "knobActions": default_actions(),
        }))
        .expect("legacy null object");
        assert_eq!(parsed.keys_chan, None);
        assert_eq!(parsed.pads_chan, None);
        assert!(parsed.legacy_present);

        // Out-of-range and wrong-typed channel values are ignored.
        let parsed = MpkSettings::from_persisted(&json!({
            "keysChan": 16,
            "padsChan": -1,
        }))
        .expect("object");
        assert_eq!(parsed.keys_chan, None);
        assert_eq!(parsed.pads_chan, None);
        assert_eq!(parsed.legacy_keys_deck, None);
        assert_eq!(parsed.legacy_pads_deck, None);
        for value in [json!("2"), json!(1.5), json!(true)] {
            let parsed =
                MpkSettings::from_persisted(&json!({"keysChan": value})).expect("object");
            assert_eq!(parsed.keys_chan, None, "keysChan={value}");
        }

        // Old deck ids parse as legacy when the new channel field is absent.
        let parsed = MpkSettings::from_persisted(&json!({
            "keysDeck": 2,
            "padsDeck": 5,
            "knobActions": default_actions(),
        }))
        .expect("object");
        assert_eq!(parsed.keys_chan, None);
        assert_eq!(parsed.pads_chan, None);
        assert_eq!(parsed.legacy_keys_deck, Some(2));
        assert_eq!(parsed.legacy_pads_deck, Some(5));
        assert!(parsed.legacy_present);

        // Invalid legacy deck ids are still flagged for a format rewrite.
        let parsed =
            MpkSettings::from_persisted(&json!({"keysDeck": -1, "padsDeck": 2.5})).expect("object");
        assert_eq!(parsed.legacy_keys_deck, None);
        assert_eq!(parsed.legacy_pads_deck, None);

        // New fields (even explicit null) take precedence over legacy ids.
        let parsed = MpkSettings::from_persisted(&json!({
            "keysChan": null,
            "keysDeck": 2,
            "padsChan": 4,
            "padsDeck": 5,
        }))
        .expect("object");
        assert_eq!(parsed.keys_chan, None);
        assert_eq!(parsed.pads_chan, Some(4));
        assert_eq!(parsed.legacy_keys_deck, None);
        assert_eq!(parsed.legacy_pads_deck, None);
        assert!(!parsed.legacy_present);

        // Non-object documents are rejected outright.
        assert!(MpkSettings::from_persisted(&json!([])).is_none());
        assert!(MpkSettings::from_persisted(&Value::Null).is_none());
    }

    #[test]
    fn legacy_deck_ids_migrate_once_to_stable_channels() {
        let snap = parse_snapshot(&sample_state());
        let mut settings = MpkSettings::from_persisted(&json!({
            "keysDeck": 2,
            "padsDeck": 1,
        }))
        .expect("legacy object");
        assert_eq!(settings.legacy_keys_deck, Some(2));
        assert_eq!(settings.legacy_pads_deck, Some(1));
        assert!(settings.legacy_present);

        // No live snapshot yet: keep legacy values.
        assert!(!settings.migrate_legacy(&[], false));
        assert_eq!(settings.legacy_keys_deck, Some(2));
        assert_eq!(settings.legacy_pads_deck, Some(1));
        assert_eq!(settings.keys_chan, None);
        assert_eq!(settings.pads_chan, None);

        // Live snapshot available: deck ids resolve to their MIDI channels.
        assert!(settings.migrate_legacy(&snap.decks, true));
        assert_eq!(settings.keys_chan, Some(1)); // deck 2 -> chan 1
        assert_eq!(settings.pads_chan, Some(0)); // deck 1 -> chan 0
        assert_eq!(settings.legacy_keys_deck, None);
        assert_eq!(settings.legacy_pads_deck, None);
        assert!(!settings.legacy_present);

        // Migration runs once; later calls are no-ops.
        assert!(!settings.migrate_legacy(&snap.decks, true));

        // A legacy null file rewrites once even though no id needs resolving.
        let mut legacy_null = MpkSettings::from_persisted(&json!({
            "keysDeck": null,
            "padsDeck": null,
        }))
        .expect("legacy null object");
        assert!(legacy_null.migrate_legacy(&snap.decks, true));
        assert_eq!(legacy_null.keys_chan, None);
        assert_eq!(legacy_null.pads_chan, None);
        assert!(!legacy_null.legacy_present);
        assert!(!legacy_null.migrate_legacy(&snap.decks, true));

        // A legacy deck id that no longer exists migrates to follow (null).
        let mut missing = MpkSettings::from_persisted(&json!({
            "keysDeck": 99,
            "padsDeck": 99,
        }))
        .expect("legacy object");
        assert!(missing.migrate_legacy(&snap.decks, true));
        assert_eq!(missing.keys_chan, None);
        assert_eq!(missing.pads_chan, None);
        assert_eq!(missing.legacy_keys_deck, None);
        assert_eq!(missing.legacy_pads_deck, None);

        // New channel fields are never migrated from legacy ids.
        let mut mixed = MpkSettings::from_persisted(&json!({
            "keysChan": 3,
            "keysDeck": 2,
        }))
        .expect("mixed object");
        assert!(!mixed.migrate_legacy(&snap.decks, true));
        assert_eq!(mixed.keys_chan, Some(3));
        assert_eq!(mixed.legacy_keys_deck, None);
    }

    #[test]
    fn settings_save_roundtrips_atomically_and_keeps_backup() {
        let path = temp_settings_path("roundtrip");
        assert_eq!(load_settings_at(&path), MpkSettings::default());

        let mut first = MpkSettings::default();
        first.keys_chan = Some(2);
        first.legacy_keys_deck = Some(9);
        first.knob_actions[0] = "none".into();
        save_settings_at(&path, &first).expect("save first");
        assert!(!sibling(&path, ".tmp").exists());
        assert!(!sibling(&path, ".bak").exists());
        let mut expected = first.clone();
        expected.legacy_keys_deck = None; // transient legacy fields are skipped
        assert_eq!(load_settings_at(&path), expected);
        let first_text = std::fs::read_to_string(&path).expect("first text");
        assert!(first_text.contains("\"keysChan\": 2"));
        assert!(!first_text.contains("keysDeck"));
        assert!(!first_text.contains("legacy"));

        let second = MpkSettings {
            keys_chan: None,
            pads_chan: Some(4),
            knob_actions: default_actions(),
            legacy_keys_deck: None,
            legacy_pads_deck: None,
            legacy_present: false,
        };
        save_settings_at(&path, &second).expect("save second");
        assert_eq!(load_settings_at(&path), second);
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"),
            first_text
        );

        // A corrupt main document falls back to the last valid backup.
        std::fs::write(&path, b"{not json").expect("corrupt main");
        assert_eq!(load_settings_at(&path), expected);

        // A corrupt file must not clobber a good backup.
        save_settings_at(&path, &second).expect("save over corrupt");
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak kept"),
            first_text
        );

        // Out-of-range channels sanitize to null on save.
        let mut invalid_chan = MpkSettings::default();
        invalid_chan.keys_chan = Some(16);
        invalid_chan.pads_chan = Some(200);
        save_settings_at(&path, &invalid_chan).expect("save sanitized channels");
        assert_eq!(load_settings_at(&path), MpkSettings::default());

        // Invalid knob actions are sanitized on save.
        let mut invalid = MpkSettings::default();
        invalid.knob_actions = vec!["presets".into()];
        save_settings_at(&path, &invalid).expect("save sanitized");
        assert_eq!(load_settings_at(&path), MpkSettings::default());

        let _ = std::fs::remove_dir_all(path.parent().expect("parent dir"));
    }

    #[test]
    fn relative_knob_accumulates_four_cc_units_per_step() {
        let mut rel = RelState::default();
        // First CC only sets the baseline.
        assert_eq!(rel.feed(64), 0);
        assert_eq!(rel.feed(66), 0);
        assert_eq!(rel.feed(68), 1); // +4 -> one up step
        assert_eq!(rel.accum, 0);
        // Remainder carries over: +1 then +3 completes the next step.
        assert_eq!(rel.feed(69), 0);
        assert_eq!(rel.feed(72), 1);
        // Counter-clockwise steps.
        assert_eq!(rel.feed(70), 0);
        assert_eq!(rel.feed(68), -1);
        // A large jump emits multiple steps and keeps the remainder.
        assert_eq!(rel.feed(80), 3);
        assert_eq!(rel.accum, 0);
        // Reset clears the baseline and accumulator.
        rel.reset();
        assert_eq!(rel.feed(80), 0);
        assert_eq!(rel.accum, 0);
        // Pending steps clamp at ±8 per action.
        assert_eq!(add_pending_steps(0, 3), 3);
        assert_eq!(add_pending_steps(6, 5), 8);
        assert_eq!(add_pending_steps(-6, -5), -8);
    }

    #[test]
    fn changing_a_knob_action_resets_its_relative_accumulator() {
        let old = default_actions();
        let mut new = default_actions();
        new[0] = "rack1".into();
        let mut rel = [RelState::default(); KNOB_COUNT];
        let mut pending_abs = [None; KNOB_COUNT];
        // Knob 0 (presets) accumulates +2, knob 1 (focusDeck) accumulates +1.
        assert_eq!(rel[0].feed(64), 0);
        assert_eq!(rel[0].feed(66), 0);
        assert_eq!(rel[1].feed(100), 0);
        assert_eq!(rel[1].feed(101), 0);
        pending_abs[0] = Some(50);
        pending_abs[1] = Some(51);

        reset_changed_knobs(&old, &new, &mut rel, &mut pending_abs);

        // Changed knob: baseline and remainder gone, pending absolute dropped.
        assert_eq!(rel[0], RelState::default());
        assert_eq!(pending_abs[0], None);
        // Unchanged knob keeps its baseline/remainder and pending absolute.
        assert_eq!(rel[1].accum, 1);
        assert_eq!(rel[1].last, Some(101));
        assert_eq!(pending_abs[1], Some(51));
        // The changed knob needs a fresh baseline before it can accumulate.
        assert_eq!(rel[0].feed(70), 0);
        assert_eq!(rel[0].feed(72), 0);
        assert_eq!(rel[0].feed(74), 1);
    }

    #[test]
    fn pending_steps_pop_one_unit_per_tick() {
        let mut pending = 3;
        assert_eq!(take_step(&mut pending), Some(1));
        assert_eq!(take_step(&mut pending), Some(1));
        assert_eq!(take_step(&mut pending), Some(1));
        assert_eq!(take_step(&mut pending), None);
        let mut negative = -2;
        assert_eq!(take_step(&mut negative), Some(-1));
        assert_eq!(take_step(&mut negative), Some(-1));
        assert_eq!(take_step(&mut negative), None);
        assert_eq!(take_step(&mut 0), None);
    }

    #[test]
    fn absolute_cc_mapping_matches_controller_ranges() {
        assert_eq!(rack_value(0, 0.0, 127.0, false), 0.0);
        assert_eq!(rack_value(127, 0.0, 127.0, false), 127.0);
        assert_eq!(rack_value(64, 0.0, 127.0, false), 64.0);
        assert_eq!(rack_value(63, 0.0, 127.0, false), 63.0);
        assert_eq!(rack_value(0, 1.0, 10.0, false), 1.0);
        assert_eq!(rack_value(64, 1.0, 10.0, false), 6.0); // 1 + round(4.535)
        assert_eq!(rack_value(127, 1.0, 10.0, false), 10.0);
        // Toggles switch at the midpoint.
        assert_eq!(rack_value(63, 0.0, 1.0, true), 0.0);
        assert_eq!(rack_value(64, 0.0, 1.0, true), 1.0);
        assert_eq!(rack_value(127, 2.0, 5.0, true), 5.0);
        // Level maps 0..1, balance maps -1..+1.
        assert_eq!(level_value(0), 0.0);
        assert_eq!(level_value(127), 1.0);
        assert_eq!(level_value(102), 102.0 / 127.0);
        assert_eq!(balance_value(0), -1.0);
        assert_eq!(balance_value(127), 1.0);
        assert!((balance_value(64) - (64.0 / 127.0 * 2.0 - 1.0)).abs() < 1e-12);
    }

    #[test]
    fn cc_maps_to_knob_index_from_device_or_defaults() {
        let gen1 = default_ccs(MpkKind::Gen1);
        assert_eq!(knob_index_for_cc(48, Some(&gen1)), Ok(0));
        assert_eq!(knob_index_for_cc(55, Some(&gen1)), Ok(7));
        assert_eq!(
            knob_index_for_cc(70, Some(&gen1)),
            Err("CC is not mapped to an MPK knob".to_string())
        );
        // No device: both generation CC maps are accepted.
        assert_eq!(knob_index_for_cc(48, None), Ok(0));
        assert_eq!(knob_index_for_cc(70, None), Ok(0));
        assert_eq!(knob_index_for_cc(77, None), Ok(7));
        assert_eq!(
            knob_index_for_cc(60, None),
            Err("CC is not mapped to an MPK knob".to_string())
        );
    }

    #[test]
    fn snapshot_parses_decks_focus_and_synth_controllers() {
        let snap = parse_snapshot(&sample_state());
        assert_eq!(snap.decks.len(), 2);
        assert_eq!(snap.decks[0].id, 1);
        assert_eq!(snap.decks[0].title, "ZynAddSubFX");
        assert_eq!(snap.decks[0].chan, Some(0));
        assert_eq!(snap.decks[0].engine.as_deref(), Some("ZynAddSubFX"));
        assert_eq!(snap.decks[0].bank, None);
        assert_eq!(snap.decks[0].preset.as_deref(), Some("Brass"));
        assert_eq!(snap.decks[0].proc_id, Some(11));
        assert_eq!(snap.decks[0].controllers.len(), 3);
        assert_eq!(snap.decks[0].controllers[1].symbol, "filter cutoff");
        assert_eq!(snap.decks[0].controllers[1].value, 80.0);
        assert!(snap.decks[0].controllers[2].toggle);
        assert_eq!(snap.decks[1].id, 2);
        assert_eq!(snap.decks[1].chan, Some(1));
        assert_eq!(snap.decks[1].bank.as_deref(), Some("Bass"));
        assert_eq!(snap.decks[1].preset.as_deref(), Some("Acid"));
        assert_eq!(snap.focused, Some(1));

        // Null/missing state parses empty.
        let empty = parse_snapshot(&Value::Null);
        assert!(empty.decks.is_empty());
        assert_eq!(empty.focused, None);
    }

    #[test]
    fn python_none_string_labels_parse_as_absent() {
        let snap = parse_snapshot(&json!({
            "chains": [{
                "id": 2, "title": "R", "midi_chan": 1,
                "processors": [{"kind": "synth", "name": "RipplerX", "bank": "None", "preset": "None"}]
            }]
        }));
        assert_eq!(snap.decks[0].bank, None);
        assert_eq!(snap.decks[0].preset, None);
    }

    #[test]
    fn active_chain_fallback_maps_a_chains_index_to_its_chain_id() {
        let state = json!({
            "chains": [
                {"id": 0, "title": "Main", "processors": []},
                {"id": 5, "title": "A", "midi_chan": 0, "processors": []},
                {"id": 9, "title": "B", "midi_chan": 1, "processors": []},
            ],
            "active_chain": 2,
        });
        assert_eq!(parse_snapshot(&state).focused, Some(9));

        // Missing active_chain_id and active_chain -> first non-main deck.
        let state = json!({
            "chains": [
                {"id": 0, "title": "Main", "processors": []},
                {"id": 5, "title": "A", "midi_chan": 0, "processors": []},
            ],
            "active_chain_id": null,
        });
        assert_eq!(parse_snapshot(&state).focused, Some(5));
    }

    #[test]
    fn targets_resolve_focus_and_stable_channels() {
        let snap = parse_snapshot(&sample_state());
        let mut settings = MpkSettings::default();
        let targets = resolve_targets(&snap.decks, snap.focused, &settings);
        assert_eq!(targets.keys_chan, 0);
        assert_eq!(targets.pads_chan, 0);
        assert_eq!(targets.keys_deck, Some(1));
        assert_eq!(targets.pads_deck, Some(1));

        // Keys and pads follow a different focused deck.
        let targets = resolve_targets(&snap.decks, Some(2), &settings);
        assert_eq!(targets.keys_chan, 1);
        assert_eq!(targets.pads_chan, 1);
        assert_eq!(targets.keys_deck, Some(2));
        assert_eq!(targets.pads_deck, Some(2));

        // Fixed keys channel overrides focus; pads follow the keys target.
        settings.keys_chan = Some(0);
        let targets = resolve_targets(&snap.decks, Some(2), &settings);
        assert_eq!(targets.keys_chan, 0);
        assert_eq!(targets.keys_deck, Some(1));
        assert_eq!(targets.pads_chan, 0);
        assert_eq!(targets.pads_deck, Some(1));

        // Fixed pads channel overrides the keys target independently.
        settings.pads_chan = Some(1);
        let targets = resolve_targets(&snap.decks, Some(1), &settings);
        assert_eq!(targets.keys_chan, 0);
        assert_eq!(targets.keys_deck, Some(1));
        assert_eq!(targets.pads_chan, 1);
        assert_eq!(targets.pads_deck, Some(2));

        // A fixed channel with no live deck still resolves that channel;
        // matching deck/title stays None.
        settings.keys_chan = Some(9);
        settings.pads_chan = Some(10);
        let targets = resolve_targets(&snap.decks, Some(2), &settings);
        assert_eq!(targets.keys_chan, 9);
        assert_eq!(targets.pads_chan, 10);
        assert_eq!(targets.keys_deck, None);
        assert_eq!(targets.pads_deck, None);

        // Pads follow a fixed keys channel when padsChan is null.
        settings.keys_chan = Some(9);
        settings.pads_chan = None;
        let targets = resolve_targets(&snap.decks, Some(2), &settings);
        assert_eq!(targets.keys_chan, 9);
        assert_eq!(targets.pads_chan, 9);
        assert_eq!(targets.keys_deck, None);
        assert_eq!(targets.pads_deck, None);

        // Missing focused id falls back to the first deck under follow mode.
        settings.keys_chan = None;
        settings.pads_chan = None;
        let targets = resolve_targets(&snap.decks, Some(99), &settings);
        assert_eq!(targets.keys_deck, Some(1));
        assert_eq!(targets.keys_chan, 0);
        assert_eq!(targets.pads_deck, Some(1));

        // No decks -> channel 0 fallbacks.
        let targets = resolve_targets(&[], None, &settings);
        assert_eq!(targets.keys_deck, None);
        assert_eq!(targets.pads_deck, None);
        assert_eq!(targets.keys_chan, 0);
        assert_eq!(targets.pads_chan, 0);
    }

    #[test]
    fn view_reports_devices_targets_focus_and_decks() {
        let snap = parse_snapshot(&sample_state());
        let settings = MpkSettings::default();
        let devices = vec![gen1_device()];
        let mut knob_values = [None; KNOB_COUNT];
        knob_values[0] = Some(64);
        let view = build_view(
            &devices,
            &settings,
            &snap.decks,
            snap.focused,
            &knob_values,
            Some("preset +1 -> Bells"),
            7,
        );
        assert_eq!(view["ok"], true);
        assert_eq!(view["rev"], 7);
        assert_eq!(view["owned"], true);
        assert_eq!(view["devices"][0]["name"], "MPK mini play MIDI 1");
        assert_eq!(view["devices"][0]["capture"], 3);
        assert_eq!(view["devices"][0]["zmip"], 2);
        assert_eq!(view["devices"][0]["kind"], "gen1");
        assert_eq!(
            view["devices"][0]["ccs"],
            json!([48, 49, 50, 51, 52, 53, 54, 55])
        );
        assert_eq!(view["keysChan"], Value::Null);
        assert_eq!(view["padsChan"], Value::Null);
        assert_eq!(view["keysTarget"], 0);
        assert_eq!(view["padsTarget"], 0);
        assert!(view.get("keysDeck").is_none());
        assert!(view.get("padsDeck").is_none());
        assert_eq!(view["keysTitle"], "ZynAddSubFX");
        assert_eq!(view["padsTitle"], "ZynAddSubFX");
        assert_eq!(view["focusedDeck"], 1);
        assert_eq!(view["focusedTitle"], "ZynAddSubFX");
        assert_eq!(view["focusedChan"], 0);
        assert_eq!(view["focusedEngine"], "ZynAddSubFX");
        assert_eq!(view["focusedBank"], Value::Null);
        assert_eq!(view["focusedPreset"], "Brass");
        assert_eq!(view["knobActions"], json!(default_actions()));
        assert_eq!(view["knobCcs"], json!([48, 49, 50, 51, 52, 53, 54, 55]));
        assert_eq!(
            view["knobValues"],
            json!([64, null, null, null, null, null, null, null])
        );
        assert_eq!(view["lastAction"], "preset +1 -> Bells");
        assert_eq!(view["decks"].as_array().map(Vec::len), Some(2));
        assert_eq!(view["decks"][0]["id"], 1);
        assert_eq!(view["decks"][0]["focused"], true);
        assert_eq!(view["decks"][0]["preset"], "Brass");
        assert_eq!(view["decks"][1]["id"], 2);
        assert_eq!(view["decks"][1]["focused"], false);
        assert_eq!(view["decks"][1]["engine"], "JC303");
        assert_eq!(view["decks"][1]["chan"], 1);

        // Saved channels are echoed even when no deck uses them; resolved
        // targets/titles come from the deck on that channel.
        let mut fixed = MpkSettings::default();
        fixed.keys_chan = Some(9);
        fixed.pads_chan = Some(1);
        let view = build_view(
            &[],
            &fixed,
            &snap.decks,
            snap.focused,
            &[None; KNOB_COUNT],
            None,
            8,
        );
        assert_eq!(view["rev"], 8);
        assert_eq!(view["owned"], false);
        assert_eq!(view["keysChan"], 9);
        assert_eq!(view["padsChan"], 1);
        assert_eq!(view["keysTarget"], 9);
        assert_eq!(view["padsTarget"], 1);
        assert_eq!(view["keysTitle"], Value::Null);
        assert_eq!(view["padsTitle"], "JC303");
        assert_eq!(view["lastAction"], Value::Null);

        // A fixed keys channel with a live deck resolves title by channel;
        // pads with null padsChan follow the fixed keys channel.
        fixed.keys_chan = Some(0);
        fixed.pads_chan = None;
        let view = build_view(
            &[],
            &fixed,
            &snap.decks,
            snap.focused,
            &[None; KNOB_COUNT],
            None,
            9,
        );
        assert_eq!(view["keysChan"], 0);
        assert_eq!(view["padsChan"], Value::Null);
        assert_eq!(view["keysTarget"], 0);
        assert_eq!(view["padsTarget"], 0);
        assert_eq!(view["keysTitle"], "ZynAddSubFX");
        assert_eq!(view["padsTitle"], "ZynAddSubFX");

        // No decks -> every focused field is null and channels echo saved
        // settings (resolved fallback 0 when null).
        let empty = build_view(
            &[],
            &MpkSettings::default(),
            &[],
            None,
            &[None; KNOB_COUNT],
            None,
            10,
        );
        assert_eq!(empty["rev"], 10);
        assert_eq!(empty["keysChan"], Value::Null);
        assert_eq!(empty["padsChan"], Value::Null);
        assert_eq!(empty["keysTarget"], 0);
        assert_eq!(empty["padsTarget"], 0);
        assert_eq!(empty["focusedDeck"], Value::Null);
        assert_eq!(empty["focusedTitle"], Value::Null);
        assert_eq!(empty["focusedChan"], Value::Null);
        assert_eq!(empty["focusedEngine"], Value::Null);
        assert_eq!(empty["focusedBank"], Value::Null);
        assert_eq!(empty["focusedPreset"], Value::Null);
        assert_eq!(empty["keysTitle"], Value::Null);
        assert_eq!(empty["padsTitle"], Value::Null);
    }

    #[test]
    fn view_rev_increases_across_renders_and_actions() {
        let snap = parse_snapshot(&sample_state());
        let settings = MpkSettings::default();
        let mut rev = 0u64;
        let render = |rev: &mut u64, last_action: Option<&str>| {
            build_view(
                &[],
                &settings,
                &snap.decks,
                snap.focused,
                &[None; KNOB_COUNT],
                last_action,
                next_rev(rev),
            )
        };

        // A state snapshot rendered before an action keeps its older revision.
        let polled = render(&mut rev, None);
        let acted = render(&mut rev, Some("focus -> RipplerX"));
        assert_eq!(polled["rev"], 1);
        assert_eq!(acted["rev"], 2);
        assert_eq!(acted["lastAction"], "focus -> RipplerX");
        assert!(
            acted["rev"].as_u64() > polled["rev"].as_u64(),
            "an action render must be newer than the snapshot taken before it"
        );

        // Every further render (CC injection, periodic tick, another poll)
        // keeps increasing the revision, so no later snapshot aliases an older one.
        let mut previous = acted["rev"].as_u64().expect("rev is a number");
        for last_action in [Some("volume 0.50"), None, Some("preset +1 -> Bells")] {
            let next = render(&mut rev, last_action);
            let value = next["rev"].as_u64().expect("rev is a number");
            assert!(value > previous, "rev must increase: {value} <= {previous}");
            previous = value;
        }

        // Re-stamping the snapshot with the revision it was rendered at
        // reproduces the poll payload exactly: rev is the only difference
        // between two renders of an unchanged state.
        let replay = build_view(
            &[],
            &settings,
            &snap.decks,
            snap.focused,
            &[None; KNOB_COUNT],
            None,
            1,
        );
        assert_eq!(replay, polled);
        assert_ne!(replay, acted);
    }

    #[test]
    fn action_validation_accepts_valid_and_rejects_bad_bodies() {
        assert_eq!(
            parse_action(&json!({"action": "set"})),
            Err("at least one of keysChan, padsChan, knobActions is required".to_string())
        );
        assert_eq!(
            parse_action(&json!({"action": "set", "keysChan": null})).unwrap(),
            MpkAction::Set {
                keys_chan: Some(None),
                pads_chan: None,
                knob_actions: None,
            }
        );
        assert_eq!(
            parse_action(&json!({"action": "set", "keysChan": 2, "padsChan": 15})).unwrap(),
            MpkAction::Set {
                keys_chan: Some(Some(2)),
                pads_chan: Some(Some(15)),
                knob_actions: None,
            }
        );
        assert_eq!(
            parse_action(&json!({"action": "set", "padsChan": 0})).unwrap(),
            MpkAction::Set {
                keys_chan: None,
                pads_chan: Some(Some(0)),
                knob_actions: None,
            }
        );
        assert_eq!(
            parse_action(&json!({"action": "set", "knobActions": default_actions()})).unwrap(),
            MpkAction::Set {
                keys_chan: None,
                pads_chan: None,
                knob_actions: Some(default_actions()),
            }
        );
        assert_eq!(
            parse_action(&json!({"action": "preset", "step": 1})).unwrap(),
            MpkAction::Preset { step: 1 }
        );
        assert_eq!(
            parse_action(&json!({"action": "focus", "step": -16})).unwrap(),
            MpkAction::Focus { step: -16 }
        );
        assert_eq!(
            parse_action(&json!({"action": "cc", "cc": 48, "value": 127})).unwrap(),
            MpkAction::Cc {
                cc: 48,
                value: 127
            }
        );

        let bad = [
            json!([]),
            json!({}),
            json!({"action": 1}),
            json!({"action": "bogus"}),
            json!({"action": "set", "unknown": 1}),
            json!({"action": "set", "keysDeck": 2}),
            json!({"action": "set", "padsDeck": 2}),
            json!({"action": "set", "keysChan": 1, "keysDeck": 2}),
            json!({"action": "set", "keysChan": "2"}),
            json!({"action": "set", "keysChan": -1}),
            json!({"action": "set", "keysChan": true}),
            json!({"action": "set", "keysChan": 16}),
            json!({"action": "set", "padsChan": 1.5}),
            json!({"action": "set", "padsChan": 16}),
            json!({"action": "set", "knobActions": ["presets"]}),
            json!({"action": "set", "knobActions": [
                "presets", "focusDeck", "rack1", "rack2", "rack3", "rack4", "level", "rack9"
            ]}),
            json!({"action": "set", "knobActions": [1, 2, 3, 4, 5, 6, 7, 8]}),
            json!({"action": "set", "knobActions": "presets"}),
            json!({"action": "preset"}),
            json!({"action": "preset", "step": 0}),
            json!({"action": "preset", "step": 17}),
            json!({"action": "focus", "step": -17}),
            json!({"action": "focus", "step": 1.5}),
            json!({"action": "focus", "step": "1"}),
            json!({"action": "focus", "step": 1, "extra": true}),
            json!({"action": "cc", "cc": 48}),
            json!({"action": "cc", "cc": 128, "value": 0}),
            json!({"action": "cc", "cc": 48, "value": -1}),
            json!({"action": "cc", "cc": "48", "value": 0}),
            json!({"action": "cc", "cc": 48, "value": 0, "extra": 1}),
        ];
        for body in bad {
            assert!(parse_action(&body).is_err(), "should reject {body}");
        }
    }
}
