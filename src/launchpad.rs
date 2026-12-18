//! Hardware-first Launchpad surface (MIT).
//!
//! The Launchpad works with no browser open: the bridge taps the physical
//! Launchpad capture ports, this module owns the surface state machine
//! (props from the approved browser implementation in `web/app.ts` and
//! `docs/launchpad.md`), drives the LEDs over `dev_out`, edits zynseq through
//! the same `seq_api` mapping as `/api/seq/*`, talks to Zynthian's mixer /
//! driver through the existing ctrldev SysEx channel, and recalls setlist
//! items through the shared `setlist_api` path (`snapshot_api`, no duplicated
//! load logic).  Pad notes are played by the RT transform in `jack.rs` (armed
//! deck, zero added period); the browser pads view is only a mirror/remote of
//! `/api/lp/state` + `/api/lp/action`.
//!
//! Setlist recall needs the shared [`crate::AppState`], which is constructed
//! after [`spawn`].  Instead of storing a strong `Arc<AppState>` inside the
//! task (an ownership cycle: `AppState` owns [`LpHandle`]), `main` calls
//! [`LpHandle::attach`] once after building the state; the task reads the
//! attached `Arc` through a `OnceLock<Weak<AppState>>` only while an operation
//! runs.
//!
//! Persisted settings (survive restarts, independent of browser localStorage):
//! `/zynthian/zynthian-my-data/webui-launchpad.json` (override with
//! `WEBUI_LP_SETTINGS` for tests).

use std::collections::BTreeMap;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::jack::{DeviceKind, JackBridge, MAX_TAPS, TapEvent, TransformTable, UNMAPPED};
use crate::midi;
use crate::seq_api::{self, SeqStateView};
use crate::seq_rpc::SeqRpc;
use crate::setlist_api::{self, SetlistStatus};

/// Persisted Launchpad settings file.
pub const SETTINGS_FILE: &str = "/zynthian/zynthian-my-data/webui-launchpad.json";
const DEFAULT_SCALE: &str = "minor pentatonic";
const DEFAULT_OCTAVE: i32 = 48;
const DEFAULT_ROLL_BASE: i32 = 48;

/// Right column bottom -> top (hardware printed labels top->bottom: Volume,
/// Pan, Send A, Send B, Stop Clip, Mute, Solo, Record Arm).
const RIGHT_FN: [&str; 8] = ["arm", "solo", "mute", "stop", "sendB", "sendA", "pan", "volume"];
/// Track colours (same palette as the Session clip columns).
const DECK_COLOURS: [u8; 8] = [13, 5, 45, 53, 37, 21, 9, 49];
/// Default stepper pitch per deck column (`web/seq.ts` defaults).
const DEFAULT_NOTES: [u8; 8] = [60, 48, 55, 64, 43, 67, 52, 57];

// Launchpad X palette indices (docs/reference/Launchpad-X-...pdf, §1.4).
const PAL_OFF: u8 = 0;
const PAL_DIM: u8 = 1;
const PAL_WHITE: u8 = 3;
const PAL_RED: u8 = 5;
const PAL_ORANGE: u8 = 9;
const PAL_YELLOW: u8 = 13;
const PAL_GREEN_BRIGHT: u8 = 21;
/// Dim teal for setlist items that exist on the current page.
const PAL_TEAL: u8 = 39;

/// Hardware Session hold threshold: 5 × 100 ms task ticks.
pub const SESSION_HOLD_MS: u64 = 500;
/// Setlist grid slots per page (8×8) and pages (0..=1, 128 items max).
pub const SETLIST_PAGE_SIZE: usize = 64;
pub const SETLIST_PAGE_MAX: i32 = 1;

const SCALE_ORDER: [&str; 6] = [
    "minor pentatonic",
    "major pentatonic",
    "minor",
    "major",
    "dorian",
    "chromatic",
];

fn default_pad_mode() -> String {
    "stepper".to_string()
}
fn default_mix_fn() -> String {
    "none".to_string()
}
fn default_scale() -> String {
    DEFAULT_SCALE.to_string()
}
fn default_octave() -> i32 {
    DEFAULT_OCTAVE
}
fn default_roll_base() -> i32 {
    DEFAULT_ROLL_BASE
}

/// Persisted Launchpad surface settings (`webui-launchpad.json`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LpSettings {
    #[serde(default = "default_pad_mode")]
    pub pad_mode: String,
    #[serde(default = "default_mix_fn")]
    pub mix_fn: String,
    /// Armed deck's MIDI channel (what the RT transform + notes/roll target).
    #[serde(default)]
    pub armed_chan: Option<u8>,
    #[serde(default)]
    pub root: i32,
    #[serde(default = "default_scale")]
    pub scale: String,
    #[serde(default = "default_octave")]
    pub octave: i32,
    #[serde(default)]
    pub pad_page: i32,
    #[serde(default = "default_roll_base")]
    pub roll_base: i32,
    /// Setlist grid page (0..=1; 64 slots per page, 128 items max).
    #[serde(default)]
    pub setlist_page: i32,
}

impl Default for LpSettings {
    fn default() -> Self {
        Self {
            pad_mode: default_pad_mode(),
            mix_fn: default_mix_fn(),
            armed_chan: None,
            root: 0,
            scale: default_scale(),
            octave: default_octave(),
            pad_page: 0,
            roll_base: default_roll_base(),
            setlist_page: 0,
        }
    }
}

impl LpSettings {
    fn sanitize(&mut self) {
        if !matches!(self.pad_mode.as_str(), "stepper" | "notes" | "roll" | "setlist") {
            self.pad_mode = default_pad_mode();
        }
        if !matches!(
            self.mix_fn.as_str(),
            "none" | "volume" | "pan" | "stop" | "mute" | "solo" | "arm" | "sendA" | "sendB"
        ) {
            self.mix_fn = default_mix_fn();
        }
        if self.mix_fn == "sendA" || self.mix_fn == "sendB" {
            // unavailable in Zynthian's per-chain mixer
            self.mix_fn = default_mix_fn();
        }
        if self.pad_mode == "setlist" {
            // Right-column mixer functions are ignored in setlist mode.
            self.mix_fn = default_mix_fn();
        }
        if let Some(chan) = self.armed_chan {
            if chan > 15 {
                self.armed_chan = None;
            }
        }
        self.root = self.root.rem_euclid(12);
        if !SCALE_ORDER.contains(&self.scale.as_str()) {
            self.scale = default_scale();
        }
        self.octave = self.octave.clamp(12, 96);
        self.pad_page = self.pad_page.clamp(0, 7);
        self.roll_base = self.roll_base.clamp(0, 120);
        self.setlist_page = clamp_setlist_page(self.setlist_page);
    }
}

fn settings_path() -> String {
    std::env::var("WEBUI_LP_SETTINGS").unwrap_or_else(|_| SETTINGS_FILE.to_string())
}

fn load_settings() -> LpSettings {
    let mut s = std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|text| serde_json::from_str::<LpSettings>(&text).ok())
        .unwrap_or_default();
    s.sanitize();
    s
}

fn save_settings(settings: &LpSettings) {
    let path = settings_path();
    let Ok(text) = serde_json::to_string_pretty(settings) else {
        return;
    };
    let tmp = format!("{path}.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

// ---------------------------------------------------------------------------
// Pure Launchpad mapping (unit-tested; shared with the RT transform builder)

fn scale_intervals(name: &str) -> &'static [i32] {
    match name {
        "major pentatonic" => &[0, 2, 4, 7, 9],
        "minor" => &[0, 2, 3, 5, 7, 8, 10],
        "major" => &[0, 2, 4, 5, 7, 9, 11],
        "dorian" => &[0, 2, 3, 5, 7, 9, 10],
        "chromatic" => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        _ => &[0, 3, 5, 7, 10], // minor pentatonic
    }
}

/// Scale-mapped pitch of pad `i` (0 = bottom-left), matching `web/app.ts`.
fn pad_note(i: usize, scale: &str, root: i32, octave: i32) -> u8 {
    let sc = scale_intervals(scale);
    let base = octave + root + 12;
    let note = base + 12 * (i as i32 / sc.len() as i32) + sc[i % sc.len()];
    note.clamp(0, 127) as u8
}

/// Launchpad X Programmer-mode grid note (`11..88`) -> pad index.
fn lpx_pad_index(note: u8) -> Option<usize> {
    if !(11..=88).contains(&note) {
        return None;
    }
    let row = (note / 10) as usize - 1;
    let col = (note % 10) as usize;
    if col == 0 || col > 8 || row > 7 {
        return None;
    }
    Some(row * 8 + (col - 1))
}

/// Original Launchpad X-Y layout key (`16*row + col`) -> pad index.
fn mk1_pad_index(note: u8) -> Option<usize> {
    let row_from_top = (note / 16) as usize;
    let col = (note % 16) as usize;
    if note > 119 || col > 7 || row_from_top > 7 {
        return None;
    }
    Some((7 - row_from_top) * 8 + col)
}

fn hw_pad_index(note: u8, kind: DeviceKind) -> Option<usize> {
    match kind {
        DeviceKind::LaunchpadX => lpx_pad_index(note),
        DeviceKind::LaunchpadMk1 => mk1_pad_index(note),
        DeviceKind::None => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Border {
    Top(usize),
    Right(usize),
}

/// Border button from its note/CC number, matching `web/app.ts`:
/// LPX top row CC 91..98, right column CC 19..89 (steps of 10);
/// original: top row CC 104..111, right column keys 8, 24, ..., 120.
fn hw_border(num: u8, status: u8, kind: DeviceKind) -> Option<Border> {
    match kind {
        DeviceKind::LaunchpadX => {
            if (91..=98).contains(&num) {
                Some(Border::Top((num - 91) as usize))
            } else if (19..=89).contains(&num) && (num - 19) % 10 == 0 {
                Some(Border::Right(((num - 19) / 10) as usize))
            } else {
                None
            }
        }
        DeviceKind::LaunchpadMk1 => {
            if status & 0xF0 == 0xB0 && (104..=111).contains(&num) {
                Some(Border::Top((num - 104) as usize))
            } else if num % 16 == 8 && num <= 120 {
                Some(Border::Right((7 - num / 16) as usize))
            } else {
                None
            }
        }
        DeviceKind::None => None,
    }
}

/// Incoming note -> scale-mapped note map for one device generation.
fn build_note_map(kind: DeviceKind, scale: &str, root: i32, octave: i32) -> [u8; 128] {
    let mut map = [UNMAPPED; 128];
    if kind == DeviceKind::None {
        return map;
    }
    for note_in in 0..128u8 {
        if let Some(i) = hw_pad_index(note_in, kind) {
            map[note_in as usize] = pad_note(i, scale, root, octave);
        }
    }
    map
}

/// Launchpad X Programmer-mode LED index for pad `i` (bottom-left = 11).
fn lpx_led_index(i: usize) -> u8 {
    10 * ((i / 8) + 1) as u8 + (i % 8) as u8 + 1
}

fn mk1_note(i: usize) -> u8 {
    (7 - (i / 8)) as u8 * 16 + (i % 8) as u8
}

fn mk1_side(q: usize) -> u8 {
    (7 - q) as u8 * 16 + 8
}

/// Palette code -> original-Launchpad brightness level (0 off .. 3 amber).
fn pal_mk1(pal: u8) -> u8 {
    match pal {
        PAL_OFF => 0,
        PAL_DIM => 1,
        PAL_WHITE | PAL_RED => 2,
        PAL_ORANGE | PAL_YELLOW => 3,
        19 | PAL_GREEN_BRIGHT | 37 | 45 | 49 | 53 => 2,
        _ => 2,
    }
}

fn mk1_vel(level: u8) -> u8 {
    [12, 28, 60, 63, 62, 15].get(level as usize).copied().unwrap_or(12)
}

// ---------------------------------------------------------------------------
// Pure setlist / hold mapping (unit-tested)

/// Clamp a setlist page into the supported range (0..=1).
pub fn clamp_setlist_page(page: i32) -> i32 {
    page.clamp(0, SETLIST_PAGE_MAX)
}

/// Setlist item index for grid pad `pad` on `page` (`page*64 + pad`).
pub fn setlist_slot_index(page: i32, pad: usize) -> Option<usize> {
    if !(0..=SETLIST_PAGE_MAX).contains(&page) || pad >= SETLIST_PAGE_SIZE {
        return None;
    }
    let index = page as usize * SETLIST_PAGE_SIZE + pad;
    (index < setlist_api::MAX_ITEMS).then_some(index)
}

/// Clamp a page +/- delta to the supported setlist pages.
pub fn setlist_page_step(page: i32, delta: i32) -> i32 {
    clamp_setlist_page(page.saturating_add(delta))
}

/// Top-row button role in setlist mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetlistNav {
    PageUp,
    PageDown,
    Prev,
    Next,
}

pub fn setlist_nav(t: usize) -> Option<SetlistNav> {
    match t {
        0 => Some(SetlistNav::PageUp),
        1 => Some(SetlistNav::PageDown),
        2 => Some(SetlistNav::Prev),
        3 => Some(SetlistNav::Next),
        _ => None,
    }
}

/// Deterministic grid palette for setlist pad `i` on `page`.
pub fn setlist_cell_pal(status: &SetlistStatus, page: i32, i: usize, pressed: bool) -> u8 {
    let Some(index) = setlist_slot_index(page, i) else {
        return PAL_OFF;
    };
    if index >= status.items.len() {
        return PAL_OFF;
    }
    if status.active_index() == Some(index) {
        PAL_GREEN_BRIGHT
    } else if pressed {
        PAL_WHITE
    } else {
        PAL_TEAL
    }
}

pub fn setlist_grid_leds(status: &SetlistStatus, page: i32, pressed: &[bool; 64]) -> [u8; 64] {
    let mut grid = [PAL_OFF; 64];
    for (i, slot) in grid.iter_mut().enumerate() {
        *slot = setlist_cell_pal(status, page, i, pressed[i]);
    }
    grid
}

/// Replace the cached setlist status; returns whether items or active changed.
pub fn update_setlist_status(cache: &mut SetlistStatus, next: SetlistStatus) -> bool {
    let changed = *cache != next;
    if changed {
        *cache = next;
    }
    changed
}

/// Minimal setlist fields published in `/api/lp/state` for the browser mirror
/// and tests (ids + titles, active id, clamped page).
pub fn setlist_view_fields(status: &SetlistStatus, page: i32) -> Value {
    json!({
        "setlistPage": clamp_setlist_page(page),
        "setlistActiveId": status.active_id.clone(),
        "setlistItems": status
            .items
            .iter()
            .map(|item| json!({"id": item.id.clone(), "title": item.title.clone()}))
            .collect::<Vec<_>>(),
    })
}

/// Result of a hardware top-row press.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopPressAction {
    /// Run the normal button action immediately.
    Immediate,
    /// Session press: wait for release to tell a short click from a hold.
    HoldPending,
}

/// Result of a hardware top-row release.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopReleaseAction {
    Ignore,
    /// Short Session click: switch to stepper mode.
    Stepper,
    /// Session held at least [`SESSION_HOLD_MS`]: enter setlist mode.
    Setlist,
}

pub fn top_press_action(t: usize) -> TopPressAction {
    if t == 4 {
        TopPressAction::HoldPending
    } else {
        TopPressAction::Immediate
    }
}

pub fn top_release_action(t: usize, held_ms: u64) -> TopReleaseAction {
    if t != 4 {
        return TopReleaseAction::Ignore;
    }
    if held_ms >= SESSION_HOLD_MS {
        TopReleaseAction::Setlist
    } else {
        TopReleaseAction::Stepper
    }
}

/// `/api/lp/action` top requests are short clicks unless they explicitly ask
/// for the Session hold gesture (`{"action":"top","t":4,"hold":true}`).
pub fn is_session_hold_action(t: usize, hold: bool) -> bool {
    t == 4 && hold
}


/// One whole-surface Launchpad X LED SysEx (cmd 03h): 80 static entries
/// covering grid (11..88), top row (91..98) and right column (19..89).
fn lpx_led_sysex(grid: &[u8; 64], top: &[u8; 8], right: &[u8; 8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(248);
    msg.extend_from_slice(&[0xF0, 0x00, 0x20, 0x29, 0x02, 0x0C, 0x03]);
    for (i, &pal) in grid.iter().enumerate() {
        msg.push(0); // type 0 = static palette colour
        msg.push(lpx_led_index(i));
        msg.push(pal);
    }
    for (t, &pal) in top.iter().enumerate() {
        msg.push(0);
        msg.push(91 + t as u8);
        msg.push(pal);
    }
    for (q, &pal) in right.iter().enumerate() {
        msg.push(0);
        msg.push(19 + 10 * q as u8);
        msg.push(pal);
    }
    msg.push(0xF7);
    msg
}

fn programmer_mode_sysex(programmer: bool) -> [u8; 9] {
    [
        0xF0,
        0x00,
        0x20,
        0x29,
        0x02,
        0x0C,
        0x0E,
        if programmer { 1 } else { 0 },
        0xF7,
    ]
}

// ---------------------------------------------------------------------------
// Live Zynthian deck snapshot (state.json)

#[derive(Clone, Debug)]
struct DeckInfo {
    id: i64,
    title: String,
    chan: Option<u8>,
    level: f64,
    balance: f64,
    mute: bool,
    solo: bool,
}

fn parse_decks(z: &Value) -> Vec<DeckInfo> {
    let mut decks = Vec::new();
    let Some(chains) = z.get("chains").and_then(Value::as_array) else {
        return decks;
    };
    for c in chains {
        let id = c.get("id").and_then(Value::as_i64).unwrap_or(0);
        if id == 0 {
            continue; // chain 0 is the Main bus, not a deck
        }
        let chan = c
            .get("midi_chan")
            .and_then(Value::as_i64)
            .and_then(|v| u8::try_from(v).ok())
            .filter(|v| *v <= 15);
        let m = c.get("mixer").cloned().unwrap_or(Value::Null);
        decks.push(DeckInfo {
            id,
            title: c.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
            chan,
            level: m.get("level").and_then(Value::as_f64).unwrap_or(0.8),
            balance: m.get("balance").and_then(Value::as_f64).unwrap_or(0.0),
            mute: m.get("mute").and_then(Value::as_bool).unwrap_or(false),
            solo: m.get("solo").and_then(Value::as_bool).unwrap_or(false),
        });
    }
    decks.sort_by_key(|d| d.id);
    decks
}

fn read_decks() -> Vec<DeckInfo> {
    parse_decks(&crate::read_zynthian_state_arc())
}

fn deck_sig(decks: &[DeckInfo]) -> Vec<(i64, Option<u8>, String)> {
    decks.iter().map(|d| (d.id, d.chan, d.title.clone())).collect()
}

/// Apply a `/api/lp/action` `set` patch onto [`LpSettings`].
///
/// Returns `(changed, mode_changed)`; the settings are sanitized when at
/// least one field was present so invalid values fall back deterministically.
fn apply_set_action(
    settings: &mut LpSettings,
    action: &Value,
    decks: &[DeckInfo],
) -> (bool, bool) {
    let mut changed = false;
    let mut mode_changed = false;
    if let Some(v) = action.get("padMode").and_then(Value::as_str) {
        settings.pad_mode = v.to_string();
        changed = true;
        mode_changed = true;
    }
    if let Some(v) = action.get("mixFn").and_then(Value::as_str) {
        settings.mix_fn = v.to_string();
        changed = true;
    }
    if let Some(v) = action.get("armedChan").and_then(Value::as_i64) {
        settings.armed_chan = u8::try_from(v).ok().filter(|c| *c <= 15);
        changed = true;
    }
    if let Some(id) = action.get("armedDeck").and_then(Value::as_i64) {
        settings.armed_chan = decks.iter().find(|d| d.id == id).and_then(|d| d.chan);
        changed = true;
    }
    if let Some(v) = action.get("root").and_then(Value::as_i64) {
        settings.root = v as i32;
        changed = true;
    }
    if let Some(v) = action.get("scale").and_then(Value::as_str) {
        settings.scale = v.to_string();
        changed = true;
    }
    if let Some(v) = action.get("octave").and_then(Value::as_i64) {
        settings.octave = v as i32;
        changed = true;
    }
    if let Some(v) = action.get("padPage").and_then(Value::as_i64) {
        settings.pad_page = v as i32;
        changed = true;
    }
    if let Some(v) = action.get("rollBase").and_then(Value::as_i64) {
        settings.roll_base = v as i32;
        changed = true;
    }
    if let Some(v) = action.get("setlistPage").and_then(Value::as_i64) {
        settings.setlist_page = v as i32;
        changed = true;
    }
    if changed {
        settings.sanitize();
    }
    (changed, mode_changed)
}

// ---------------------------------------------------------------------------
// Engine cache

#[derive(Clone, Debug, Default)]
struct DeckEngine {
    chan: u8,
    steps: u32,
    clocks_per_step: u32,
    /// step -> sorted pitches
    notes: BTreeMap<u32, Vec<u8>>,
}

// ---------------------------------------------------------------------------
// Device detection

#[derive(Clone, Debug, Serialize)]
struct LpDevice {
    name: String,
    capture: u8,
    zmip: Option<u8>,
    kind: String,
}

fn zmip_of(bridge: &Arc<JackBridge>, capture_port: &str) -> Option<u8> {
    bridge.connections(capture_port).into_iter().find_map(|c| {
        c.strip_prefix("ZynMidiRouter:dev")?
            .strip_suffix("_in")?
            .parse::<u8>()
            .ok()
    })
}

/// Launchpad devices among the tap-assigned capture devices.
///
/// A hotplugged Launchpad gets a fresh, ever-growing `system:midi_capture_N`
/// index (e.g. 11/12) but always occupies one of the fixed tap slots
/// (`webui:in1..in8`).  Detection is therefore bounded by the capture index's
/// wire representation (u8), not by `MAX_TAPS`; the slot mapping is kept in
/// `LpInner.tap_captures` and published in the RT transform table.
fn detect_devices(bridge: &Arc<JackBridge>, all: &[midi::MidiDevice]) -> Vec<(LpDevice, DeviceKind)> {
    let mut out = Vec::new();
    for (_tap, d) in midi::tap_slots(all) {
        let kind = midi::launchpad_kind(&d.name);
        if kind == DeviceKind::None || d.index == 0 || d.index > u8::MAX as u32 {
            continue;
        }
        let kind_name = match kind {
            DeviceKind::LaunchpadX => "lpx",
            DeviceKind::LaunchpadMk1 => "mk1",
            DeviceKind::None => continue,
        };
        out.push((
            LpDevice {
                name: d.name.clone(),
                capture: d.index as u8,
                zmip: zmip_of(bridge, &d.capture_port),
                kind: kind_name.to_string(),
            },
            kind,
        ));
    }
    out.sort_by_key(|(d, _)| d.capture);
    out
}

// ---------------------------------------------------------------------------
// Surface state machine

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Hardware,
    Action,
}

struct LpInner {
    bridge: Arc<JackBridge>,
    seq: Arc<SeqRpc>,
    cmd_seq: Arc<AtomicUsize>,
    view: Arc<Mutex<Value>>,
    /// Late-attached shared state (weak: no ownership cycle).
    state: Arc<OnceLock<Weak<crate::AppState>>>,
    settings: LpSettings,
    decks: Vec<DeckInfo>,
    engine: Vec<DeckEngine>,
    devices: Vec<(LpDevice, DeviceKind)>,
    /// Tap slot (0-based `webui:in{N}`) -> capture index (0 = unassigned).
    tap_captures: [u8; MAX_TAPS],
    pressed: [bool; 64],
    /// Hardware Session press instant (hold detection on release).
    session_pressed_at: Option<Instant>,
    /// Cached setlist file status (items + active id).
    setlist: SetlistStatus,
    /// Setlist grid pads currently held (feedback state only).
    setlist_pressed: [bool; 64],
    /// Guard so a running setlist load/step ignores repeated triggers.
    setlist_busy: bool,
    playing: bool,
    step: u32,
    play_steps: Vec<(u8, u32)>,
    last_play_step: Option<u32>,
    ticks: u32,
}

impl LpInner {
    /// Upgrade the late-attached [`crate::AppState`] for a setlist operation.
    fn app_state(&self) -> Option<Arc<crate::AppState>> {
        self.state.get().and_then(Weak::upgrade)
    }

    fn armed_deck(&self) -> Option<&DeckInfo> {
        if let Some(chan) = self.settings.armed_chan {
            if let Some(d) = self.decks.iter().find(|d| d.chan == Some(chan)) {
                return Some(d);
            }
        }
        self.decks
            .iter()
            .find(|d| d.chan.is_some())
            .or_else(|| self.decks.first())
    }

    fn armed_chan(&self) -> u8 {
        self.armed_deck().and_then(|d| d.chan).unwrap_or(0)
    }

    fn pad_page(&self) -> u32 {
        self.settings.pad_page.clamp(0, 7) as u32
    }

    fn has_kind(&self, kind: DeviceKind) -> bool {
        self.devices.iter().any(|(_, k)| *k == kind)
    }

    fn build_transform(&self) -> TransformTable {
        let mut table = TransformTable {
            active: self.settings.pad_mode == "notes" && self.settings.mix_fn == "none",
            chan: self.armed_chan(),
            map_x: build_note_map(
                DeviceKind::LaunchpadX,
                &self.settings.scale,
                self.settings.root,
                self.settings.octave,
            ),
            map_mk1: build_note_map(
                DeviceKind::LaunchpadMk1,
                &self.settings.scale,
                self.settings.root,
                self.settings.octave,
            ),
            capture: self.tap_captures,
            ..TransformTable::default()
        };
        for (d, k) in &self.devices {
            if let Some(slot) = self.tap_captures.iter().position(|c| *c == d.capture) {
                if let Some(cell) = table.kind.get_mut(slot) {
                    *cell = *k;
                }
            }
        }
        table
    }

    fn publish_transform(&self) {
        self.bridge.set_transform(self.build_transform());
    }

    // ---- LED view ---------------------------------------------------------

    fn cell_pal(&self, i: usize) -> u8 {
        if self.settings.pad_mode == "setlist" {
            return setlist_cell_pal(
                &self.setlist,
                clamp_setlist_page(self.settings.setlist_page),
                i,
                self.setlist_pressed[i],
            );
        }
        let c = i % 8;
        let r = i / 8;
        let fn_ = self.settings.mix_fn.as_str();
        if fn_ == "volume" {
            let Some(d) = self.decks.get(c) else {
                return PAL_OFF;
            };
            let lit_rows = (d.level * 7.0).round().clamp(0.0, 7.0) as usize;
            return if r <= lit_rows { DECK_COLOURS[c] } else { PAL_OFF };
        }
        if fn_ == "pan" {
            let Some(d) = self.decks.get(r) else {
                return PAL_OFF;
            };
            let pos = ((d.balance + 1.0) * 3.5).round().clamp(0.0, 7.0) as usize;
            if c == pos {
                return DECK_COLOURS[r];
            }
            return if c == 4 { PAL_DIM } else { PAL_OFF };
        }
        let overlay = matches!(fn_, "stop" | "mute" | "solo" | "arm");
        if overlay && r == 0 {
            let Some(d) = self.decks.get(c) else {
                return PAL_OFF;
            };
            return match fn_ {
                "mute" => {
                    if d.mute {
                        PAL_RED
                    } else {
                        PAL_DIM
                    }
                }
                "solo" => {
                    if d.solo {
                        PAL_YELLOW
                    } else {
                        PAL_DIM
                    }
                }
                "arm" => {
                    if self.armed_deck().map(|a| a.id) == Some(d.id) {
                        PAL_GREEN_BRIGHT
                    } else {
                        PAL_DIM
                    }
                }
                _ => PAL_DIM, // stop clip: momentary trigger
            };
        }
        match self.settings.pad_mode.as_str() {
            "stepper" => {
                let Some(d) = self.decks.get(c) else {
                    return PAL_OFF;
                };
                let Some(chan) = d.chan else {
                    return PAL_OFF;
                };
                let step = self.pad_page() * 8 + r as u32;
                let on = self
                    .engine
                    .iter()
                    .find(|e| e.chan == chan)
                    .and_then(|e| e.notes.get(&step))
                    .is_some_and(|v| !v.is_empty());
                if on { DECK_COLOURS[c] } else { PAL_OFF }
            }
            "roll" => {
                let Some(d) = self.armed_deck() else {
                    return PAL_OFF;
                };
                let Some(chan) = d.chan else {
                    return PAL_OFF;
                };
                let step = self.pad_page() * 8 + (i % 8) as u32;
                let note = (self.settings.roll_base + r as i32).clamp(0, 127) as u8;
                let on = self
                    .engine
                    .iter()
                    .find(|e| e.chan == chan)
                    .and_then(|e| e.notes.get(&step))
                    .is_some_and(|v| v.contains(&note));
                if on { PAL_GREEN_BRIGHT } else { PAL_OFF }
            }
            _ => {
                if self.pressed[i] {
                    PAL_GREEN_BRIGHT
                } else {
                    PAL_OFF
                }
            }
        }
    }

    fn top_pal(&self, t: usize) -> u8 {
        match t {
            0..=3 => PAL_DIM,
            4 => match self.settings.pad_mode.as_str() {
                "stepper" => {
                    if self.settings.mix_fn != "none" {
                        PAL_ORANGE
                    } else {
                        PAL_GREEN_BRIGHT
                    }
                }
                // Setlist active indicator: Session amber.
                "setlist" => PAL_ORANGE,
                _ => PAL_DIM,
            },
            5 => {
                if self.settings.pad_mode == "notes" {
                    PAL_GREEN_BRIGHT
                } else {
                    PAL_DIM
                }
            }
            6 => {
                if self.settings.pad_mode == "roll" {
                    PAL_GREEN_BRIGHT
                } else {
                    PAL_DIM
                }
            }
            7 => {
                if self.playing {
                    PAL_RED
                } else {
                    PAL_DIM
                }
            }
            _ => PAL_OFF,
        }
    }

    fn right_pal(&self, q: usize) -> u8 {
        let f = RIGHT_FN[q];
        if f == "sendA" || f == "sendB" {
            return PAL_OFF;
        }
        if self.settings.mix_fn == f {
            PAL_GREEN_BRIGHT
        } else {
            PAL_DIM
        }
    }

    fn led_arrays(&self) -> ([u8; 64], [u8; 8], [u8; 8]) {
        let mut grid = [0u8; 64];
        if self.settings.pad_mode == "setlist" {
            grid = setlist_grid_leds(
                &self.setlist,
                clamp_setlist_page(self.settings.setlist_page),
                &self.setlist_pressed,
            );
        } else {
            for (i, slot) in grid.iter_mut().enumerate() {
                *slot = self.cell_pal(i);
            }
        }
        let mut top = [0u8; 8];
        for (t, slot) in top.iter_mut().enumerate() {
            *slot = self.top_pal(t);
        }
        let mut right = [0u8; 8];
        for (q, slot) in right.iter_mut().enumerate() {
            *slot = self.right_pal(q);
        }
        (grid, top, right)
    }

    fn playhead_active(&self) -> bool {
        self.playing
            && self.settings.mix_fn == "none"
            && matches!(self.settings.pad_mode.as_str(), "stepper" | "roll")
    }

    /// Repaint one playhead step: `hot` uses the white pulse channel, else
    /// restores the cell's static colour (only cells that are lit).
    fn paint_step(&self, s: u32, hot: bool) {
        let base = self.pad_page() * 8;
        if s < base || s >= base + 8 {
            return;
        }
        let k = (s - base) as usize;
        let has_x = self.has_kind(DeviceKind::LaunchpadX);
        let has_mk1 = self.has_kind(DeviceKind::LaunchpadMk1);
        for j in 0..8usize {
            let i = if self.settings.pad_mode == "stepper" {
                k * 8 + j
            } else {
                j * 8 + k
            };
            let pal = self.cell_pal(i);
            if pal == PAL_OFF {
                continue;
            }
            if has_x {
                // channel 3 (status 0x92) = pulsing, channel 1 (0x90) = static
                let status = if hot { 0x92 } else { 0x90 };
                let colour = if hot { PAL_WHITE } else { pal };
                let _ = self.bridge.send_dev(&[status, lpx_led_index(i), colour]);
            }
            if has_mk1 {
                let level = if hot { 3 } else { pal_mk1(pal) };
                let _ = self.bridge.send_dev(&[0x90, mk1_note(i), mk1_vel(level)]);
            }
        }
    }

    fn paint_playhead(&mut self, prev: Option<u32>, next: u32) {
        if !self.playhead_active() {
            return;
        }
        if let Some(prev) = prev {
            if prev != next {
                self.paint_step(prev, false);
            }
        }
        self.paint_step(next, true);
        self.last_play_step = Some(next);
    }

    /// Whole-surface LED update: one 80-entry LED SysEx on a Launchpad X (or
    /// per-key velocity messages on the original), then the playhead pulse on
    /// the current step.
    fn sync_leds(&mut self) {
        self.last_play_step = None;
        let (grid, top, right) = self.led_arrays();
        if self.has_kind(DeviceKind::LaunchpadX) {
            let msg = lpx_led_sysex(&grid, &top, &right);
            self.bridge.send_dev_sysex(&msg);
        }
        if self.has_kind(DeviceKind::LaunchpadMk1) {
            for (i, &pal) in grid.iter().enumerate() {
                let _ = self
                    .bridge
                    .send_dev(&[0x90, mk1_note(i), mk1_vel(pal_mk1(pal))]);
            }
            for (q, &pal) in right.iter().enumerate() {
                let _ = self
                    .bridge
                    .send_dev(&[0x90, mk1_side(q), mk1_vel(pal_mk1(pal))]);
            }
        }
        if self.playhead_active() {
            self.paint_playhead(None, self.step);
        }
        self.render_view();
    }

    fn render_view(&self) -> Value {
        let (grid, top, right) = self.led_arrays();
        let armed = self.armed_deck();
        let mut view = json!({
            "ok": true,
            "padMode": self.settings.pad_mode,
            "mixFn": self.settings.mix_fn,
            "armedDeck": armed.map(|d| d.id),
            "armedChan": self.armed_chan(),
            "armedTitle": armed.map(|d| d.title.clone()),
            "padPage": self.pad_page(),
            "rollBase": self.settings.roll_base,
            "octave": self.settings.octave,
            "root": self.settings.root,
            "scale": self.settings.scale,
            "playing": self.playing,
            "step": self.step,
            "devices": self.devices.iter().map(|(d, _)| d).collect::<Vec<_>>(),
            "decks": self.decks.iter().map(|d| json!({
                "id": d.id,
                "title": d.title,
                "chan": d.chan,
                "level": d.level,
                "balance": d.balance,
                "mute": d.mute,
                "solo": d.solo,
            })).collect::<Vec<_>>(),
            "leds": {
                "grid": grid.to_vec(),
                "top": top.to_vec(),
                "right": right.to_vec(),
            },
            "programmer": self.has_kind(DeviceKind::LaunchpadX),
        });
        if let Some(obj) = view.as_object_mut() {
            if let Some(extra) =
                setlist_view_fields(&self.setlist, self.settings.setlist_page).as_object()
            {
                for (k, v) in extra {
                    obj.insert(k.clone(), v.clone());
                }
            }
        }
        if let Ok(mut slot) = self.view.lock() {
            *slot = view.clone();
        }
        view
    }

    fn view_json(&self) -> Value {
        self.render_view()
    }

    // ---- engine state cache ----------------------------------------------

    fn apply_engine_state(&mut self, st: &SeqStateView) {
        self.playing = st.playing;
        self.step = st.step;
        self.play_steps = st.decks.iter().map(|d| (d.chan, d.play_step)).collect();
        let mut next = Vec::new();
        for d in &st.decks {
            let mut notes: BTreeMap<u32, Vec<u8>> = BTreeMap::new();
            for n in &d.notes {
                notes.entry(n.step).or_default().push(n.note);
            }
            for v in notes.values_mut() {
                v.sort_unstable();
                v.dedup();
            }
            next.push(DeckEngine {
                chan: d.chan,
                steps: d.steps,
                clocks_per_step: d.clocks_per_step,
                notes,
            });
        }
        self.engine = next;
    }

    fn deck_engine(&self, chan: u8) -> Option<&DeckEngine> {
        self.engine.iter().find(|e| e.chan == chan)
    }

    fn play_step_for(&self, chan: u8) -> u32 {
        if self.playing {
            if let Some((_, step)) = self.play_steps.iter().find(|(c, _)| *c == chan) {
                return *step;
            }
        }
        if self.step > 0 { self.step } else { 0 }
    }

    async fn refresh_engine(&mut self) {
        match seq_api::state_view(&self.seq).await {
            Ok(st) => self.apply_engine_state(&st),
            Err(e) => eprintln!("launchpad: engine state failed: {e}"),
        }
    }

    // ---- transport / edits (through the shared seq_api helpers) -----------

    async fn toggle_transport(&mut self) {
        match seq_api::transport_view(&self.seq, "toggle").await {
            Ok(st) => self.apply_engine_state(&st),
            Err(seq_api::SeqApiError::Seq(e)) => {
                eprintln!("launchpad: transport toggle failed: {e}")
            }
            Err(seq_api::SeqApiError::BadRequest(e)) => {
                eprintln!("launchpad: transport toggle rejected: {e}")
            }
            Err(seq_api::SeqApiError::Internal(e)) => {
                eprintln!("launchpad: transport toggle failed: {e}")
            }
        }
    }

    async fn note_edit(&mut self, req: &seq_api::NoteReq) {
        match seq_api::note_view(&self.seq, req).await {
            Ok(st) => self.apply_engine_state(&st),
            Err(seq_api::SeqApiError::Seq(e)) => {
                eprintln!("launchpad: note edit failed: {e}")
            }
            Err(seq_api::SeqApiError::BadRequest(e)) => {
                eprintln!("launchpad: note edit rejected: {e}")
            }
            Err(seq_api::SeqApiError::Internal(e)) => {
                eprintln!("launchpad: note edit failed: {e}")
            }
        }
    }

    fn step_in_range(&self, chan: u8, step: u32) -> bool {
        match self.deck_engine(chan) {
            Some(e) if e.steps > 0 => step < e.steps,
            _ => true,
        }
    }

    async fn toggle_step(&mut self, i: usize) {
        let Some(deck) = self.decks.get(i % 8).cloned() else {
            return;
        };
        let Some(chan) = deck.chan else {
            return;
        };
        let step = self.pad_page() * 8 + (i / 8) as u32;
        if !self.step_in_range(chan, step) {
            return;
        }
        let existing: Vec<u8> = self
            .deck_engine(chan)
            .and_then(|e| e.notes.get(&step))
            .cloned()
            .unwrap_or_default();
        if !existing.is_empty() {
            for note in existing {
                let req = seq_api::NoteReq {
                    chan,
                    step,
                    note,
                    velocity: None,
                    duration: None,
                    offset: None,
                    remove: true,
                    phrase: 0,
                };
                self.note_edit(&req).await;
            }
        } else {
            let note = DEFAULT_NOTES[i % 8];
            let req = seq_api::NoteReq {
                chan,
                step,
                note,
                velocity: Some(100),
                duration: Some(1.0),
                offset: None,
                remove: false,
                phrase: 0,
            };
            self.note_edit(&req).await;
        }
    }

    async fn toggle_roll(&mut self, i: usize) {
        let Some(chan) = self.armed_deck().and_then(|d| d.chan) else {
            return;
        };
        let step = self.pad_page() * 8 + (i % 8) as u32;
        if !self.step_in_range(chan, step) {
            return;
        }
        let note = (self.settings.roll_base + (i / 8) as i32).clamp(0, 127) as u8;
        let exists = self
            .deck_engine(chan)
            .and_then(|e| e.notes.get(&step))
            .is_some_and(|v| v.contains(&note));
        let req = seq_api::NoteReq {
            chan,
            step,
            note,
            velocity: if exists { None } else { Some(100) },
            duration: if exists { None } else { Some(1.0) },
            offset: None,
            remove: exists,
            phrase: 0,
        };
        self.note_edit(&req).await;
    }

    async fn capture(&mut self, i: usize) {
        if !self.playing {
            return;
        }
        let Some(chan) = self.armed_deck().and_then(|d| d.chan) else {
            return;
        };
        let step = self.play_step_for(chan);
        if !self.step_in_range(chan, step) {
            return;
        }
        let note = pad_note(i, &self.settings.scale, self.settings.root, self.settings.octave);
        let req = seq_api::NoteReq {
            chan,
            step,
            note,
            velocity: Some(100),
            duration: Some(1.0),
            offset: None,
            remove: false,
            phrase: 0,
        };
        self.note_edit(&req).await;
    }

    // ---- mixer (existing ctrldev command channel) ------------------------

    async fn apply_mixer(&mut self, deck: &DeckInfo, patch: Value) {
        let mut cmd = json!({"cmd": "mixer", "chain_id": deck.id});
        if let (Some(obj), Some(patch)) = (cmd.as_object_mut(), patch.as_object()) {
            for (k, v) in patch {
                obj.insert(k.clone(), v.clone());
            }
        }
        let z = crate::send_ctrl_wait(&self.bridge, &self.cmd_seq, cmd).await;
        self.decks = if z.is_null() {
            read_decks()
        } else {
            parse_decks(&z)
        };
    }

    fn panic_deck(&mut self, chan: Option<u8>) {
        let Some(chan) = chan else {
            return;
        };
        let _ = self.bridge.send_synth(&[0xB0 | (chan & 0x0F), 0x78, 0]);
        let _ = self.bridge.send_synth(&[0xB0 | (chan & 0x0F), 0x7B, 0]);
        self.release_held();
    }

    async fn mix_press(&mut self, i: usize) {
        let fn_ = self.settings.mix_fn.clone();
        if fn_ == "none" {
            return;
        }
        let c = i % 8;
        let r = i / 8;
        if fn_ == "volume" {
            if let Some(d) = self.decks.get(c).cloned() {
                let level = ((r as f64 / 7.0) * 100.0).round() / 100.0;
                self.apply_mixer(&d, json!({"level": level})).await;
            }
            return;
        }
        if fn_ == "pan" {
            if let Some(d) = self.decks.get(r).cloned() {
                let balance = (((c as f64 / 7.0) * 2.0 - 1.0) * 100.0).round() / 100.0;
                self.apply_mixer(&d, json!({"balance": balance})).await;
            }
            return;
        }
        if r != 0 {
            return;
        }
        let Some(d) = self.decks.get(c).cloned() else {
            return;
        };
        match fn_.as_str() {
            "stop" => self.panic_deck(d.chan),
            "mute" => self.apply_mixer(&d, json!({"mute": !d.mute})).await,
            "solo" => self.apply_mixer(&d, json!({"solo": !d.solo})).await,
            "arm" => {
                if d.chan.is_some() {
                    self.settings.armed_chan = d.chan;
                    self.settings_changed();
                }
            }
            _ => {}
        }
    }

    // ---- settings / held note handling -----------------------------------

    fn release_held(&mut self) {
        let chan = self.armed_chan();
        let mut any = false;
        for (i, pressed) in self.pressed.iter_mut().enumerate() {
            if *pressed {
                let note =
                    pad_note(i, &self.settings.scale, self.settings.root, self.settings.octave);
                let _ = self.bridge.send_synth(&[0x80 | (chan & 0x0F), note, 0]);
                *pressed = false;
                any = true;
            }
        }
        let _ = any;
        self.setlist_pressed = [false; 64];
    }

    fn settings_changed(&mut self) {
        self.settings.sanitize();
        save_settings(&self.settings);
        self.publish_transform();
        self.sync_leds();
    }

    // ---- setlist recall ---------------------------------------------------

    /// Reload cached setlist status from disk; returns whether it changed.
    fn refresh_setlist_cache(&mut self) -> bool {
        let next = setlist_api::read_status();
        update_setlist_status(&mut self.setlist, next)
    }

    fn apply_setlist_outcome(&mut self, outcome: setlist_api::SetlistOutcome) {
        self.setlist = outcome.status();
    }

    /// Refresh decks/engine after a successful setlist recall (the snapshot or
    /// ZS3 may have rebuilt chains); bounded and logged, never fatal.
    async fn refresh_after_setlist_load(&mut self) {
        let old_sig = deck_sig(&self.decks);
        self.decks = read_decks();
        if old_sig != deck_sig(&self.decks) {
            self.publish_transform();
        }
        if !self.playing {
            self.refresh_engine().await;
        }
    }

    /// Enter setlist mode (hardware Session hold release or action `hold`).
    fn enter_setlist(&mut self) {
        self.release_held();
        self.settings.mix_fn = default_mix_fn();
        self.settings.pad_mode = "setlist".to_string();
        self.refresh_setlist_cache();
        self.settings_changed();
    }

    /// Recall the setlist slot in grid pad `i` on the current page.  A loading
    /// guard makes repeated triggers harmless; the load is awaited in the
    /// action path and ticks resume afterwards.
    async fn setlist_pad_press(&mut self, i: usize) {
        if self.setlist_busy {
            return;
        }
        self.refresh_setlist_cache();
        let Some(index) = setlist_slot_index(self.settings.setlist_page, i) else {
            return;
        };
        let Some(item) = self.setlist.items.get(index).cloned() else {
            return;
        };
        let Some(state) = self.app_state() else {
            eprintln!(
                "launchpad: setlist recall '{}' unavailable: app state not attached",
                item.id
            );
            return;
        };
        self.setlist_pressed[i] = true;
        self.sync_leds();
        self.setlist_busy = true;
        let result = setlist_api::load_item(&state, &item.id).await;
        self.setlist_busy = false;
        match result {
            Ok(outcome) => {
                self.apply_setlist_outcome(outcome);
                self.refresh_after_setlist_load().await;
            }
            Err(e) => eprintln!("launchpad: setlist recall '{}' failed: {e:?}", item.id),
        }
        self.sync_leds();
    }

    /// Step the shared setlist prev/next path; error-safe for the task loop.
    async fn setlist_step(&mut self, forward: bool) {
        if self.setlist_busy {
            return;
        }
        let Some(state) = self.app_state() else {
            eprintln!("launchpad: setlist step unavailable: app state not attached");
            return;
        };
        self.setlist_busy = true;
        let result = setlist_api::step_item(&state, forward).await;
        self.setlist_busy = false;
        match result {
            Ok(outcome) => {
                let changed = outcome.changed;
                self.apply_setlist_outcome(outcome);
                if changed {
                    self.refresh_after_setlist_load().await;
                }
            }
            Err(e) => eprintln!("launchpad: setlist step failed: {e:?}"),
        }
    }

    // ---- button handlers --------------------------------------------------

    fn press_right(&mut self, q: usize) {
        // Right-column mixer functions are ignored in setlist mode.
        if self.settings.pad_mode == "setlist" {
            return;
        }
        let f = RIGHT_FN[q];
        if f == "sendA" || f == "sendB" {
            return;
        }
        self.release_held();
        self.settings.mix_fn = if self.settings.mix_fn == f {
            "none".to_string()
        } else {
            f.to_string()
        };
        self.settings_changed();
    }

    async fn press_top(&mut self, t: usize) {
        self.session_pressed_at = None;
        if self.settings.pad_mode == "setlist" {
            if let Some(nav) = setlist_nav(t) {
                if t != 7 {
                    self.release_held();
                }
                match nav {
                    SetlistNav::PageUp => {
                        self.settings.setlist_page =
                            setlist_page_step(self.settings.setlist_page, 1)
                    }
                    SetlistNav::PageDown => {
                        self.settings.setlist_page =
                            setlist_page_step(self.settings.setlist_page, -1)
                    }
                    SetlistNav::Prev => self.setlist_step(false).await,
                    SetlistNav::Next => self.setlist_step(true).await,
                }
                self.settings_changed();
                return;
            }
        }
        if t != 7 {
            self.release_held();
        }
        let mode = self.settings.pad_mode.clone();
        match t {
            0 => match mode.as_str() {
                "stepper" => self.settings.pad_page = (self.pad_page() + 1).min(7) as i32,
                "roll" => self.settings.roll_base = (self.settings.roll_base + 8).min(120),
                _ => self.settings.octave = (self.settings.octave + 12).min(96),
            },
            1 => match mode.as_str() {
                "stepper" => self.settings.pad_page = self.pad_page().saturating_sub(1) as i32,
                "roll" => self.settings.roll_base = (self.settings.roll_base - 8).max(0),
                _ => self.settings.octave = (self.settings.octave - 12).max(12),
            },
            2 => match mode.as_str() {
                "stepper" => self.cycle_armed(-1),
                "roll" => self.settings.pad_page = self.pad_page().saturating_sub(1) as i32,
                _ => self.settings.root = (self.settings.root + 11).rem_euclid(12),
            },
            3 => match mode.as_str() {
                "stepper" => self.cycle_armed(1),
                "roll" => self.settings.pad_page = (self.pad_page() + 1).min(7) as i32,
                _ => self.settings.root = (self.settings.root + 1).rem_euclid(12),
            },
            4 => {
                self.settings.mix_fn = "none".to_string();
                self.settings.pad_mode = "stepper".to_string();
                self.refresh_engine().await;
            }
            5 => {
                self.settings.mix_fn = "none".to_string();
                self.settings.pad_mode = "notes".to_string();
                self.refresh_engine().await;
            }
            6 => {
                self.settings.mix_fn = "none".to_string();
                self.settings.pad_mode = "roll".to_string();
                self.refresh_engine().await;
            }
            7 => self.toggle_transport().await,
            _ => return,
        }
        self.settings_changed();
    }

    fn cycle_armed(&mut self, dir: i32) {
        let candidates: Vec<usize> = self
            .decks
            .iter()
            .enumerate()
            .filter(|(_, d)| d.chan.is_some())
            .map(|(i, _)| i)
            .collect();
        if candidates.is_empty() {
            return;
        }
        let cur_id = self.armed_deck().map(|d| d.id);
        let pos = candidates
            .iter()
            .position(|&i| Some(self.decks[i].id) == cur_id)
            .unwrap_or(0) as i32;
        let next = candidates[((pos + dir).rem_euclid(candidates.len() as i32)) as usize];
        self.settings.armed_chan = self.decks[next].chan;
    }

    // ---- pad press / release ---------------------------------------------

    fn note_for_pad(&self, i: usize) -> u8 {
        pad_note(i, &self.settings.scale, self.settings.root, self.settings.octave)
    }

    async fn pad_press(&mut self, i: usize, vel: u8, source: Source) {
        if self.settings.pad_mode == "setlist" {
            self.setlist_pad_press(i).await;
            return;
        }
        if self.settings.mix_fn != "none" {
            self.mix_press(i).await;
            self.sync_leds();
            return;
        }
        match self.settings.pad_mode.as_str() {
            "stepper" => {
                self.toggle_step(i).await;
            }
            "roll" => {
                self.toggle_roll(i).await;
            }
            _ => {
                if self.pressed[i] {
                    return;
                }
                self.pressed[i] = true;
                let note = self.note_for_pad(i);
                if source == Source::Action {
                    let chan = self.armed_chan();
                    let _ = self
                        .bridge
                        .send_synth(&[0x90 | (chan & 0x0F), note, vel.max(1) & 0x7F]);
                }
                self.capture(i).await;
            }
        }
        self.sync_leds();
    }

    fn pad_release(&mut self, i: usize, source: Source) {
        if self.settings.pad_mode == "setlist" {
            // Release only clears feedback state; it never reloads the item.
            if self.setlist_pressed[i] {
                self.setlist_pressed[i] = false;
                self.sync_leds();
            }
            return;
        }
        if self.settings.pad_mode != "notes" || self.settings.mix_fn != "none" {
            return;
        }
        if !self.pressed[i] {
            return;
        }
        self.pressed[i] = false;
        if source == Source::Action {
            let chan = self.armed_chan();
            let note = self.note_for_pad(i);
            let _ = self.bridge.send_synth(&[0x80 | (chan & 0x0F), note, 0]);
        }
        self.sync_leds();
    }

    // ---- input events -----------------------------------------------------

    fn device_kind_of(&self, dev: u8) -> DeviceKind {
        self.devices
            .iter()
            .find(|(d, _)| d.capture == dev)
            .map(|(_, k)| *k)
            .unwrap_or(DeviceKind::None)
    }

    /// Hardware top-row press/release: Session press/release detects the
    /// >=500 ms hold that enters setlist mode; short Session = stepper.
    async fn handle_hw_top(&mut self, t: usize, on: bool) {
        if !on {
            if t != 4 {
                return;
            }
            let decision = match self.session_pressed_at.take() {
                Some(at) => top_release_action(t, at.elapsed().as_millis() as u64),
                None => TopReleaseAction::Ignore,
            };
            match decision {
                TopReleaseAction::Ignore => {}
                TopReleaseAction::Stepper => self.press_top(4).await,
                TopReleaseAction::Setlist => self.enter_setlist(),
            }
            return;
        }
        match top_press_action(t) {
            TopPressAction::HoldPending => {
                // Session is deferred to release for hold detection; held
                // notes still release immediately like the old mode press.
                self.release_held();
                self.session_pressed_at = Some(Instant::now());
            }
            TopPressAction::Immediate => {
                self.session_pressed_at = None;
                self.press_top(t).await;
            }
        }
    }

    async fn handle_tap(&mut self, ev: TapEvent) {
        let kind = self.device_kind_of(ev.dev);
        if kind == DeviceKind::None {
            return;
        }
        let bytes = ev.pkt.as_slice();
        if bytes.len() < 2 {
            return;
        }
        let status = bytes[0];
        let kindn = status & 0xF0;
        if kindn != 0x80 && kindn != 0x90 && kindn != 0xB0 {
            return;
        }
        let num = bytes[1] & 0x7F;
        let val = bytes.get(2).copied().unwrap_or(0) & 0x7F;
        let on = if kindn == 0xB0 {
            val >= 64
        } else {
            kindn == 0x90 && val > 0
        };
        if let Some(border) = hw_border(num, status, kind) {
            match border {
                Border::Top(t) => self.handle_hw_top(t, on).await,
                Border::Right(q) => {
                    if on {
                        self.press_right(q);
                    }
                }
            }
            return;
        }
        if let Some(i) = hw_pad_index(num, kind) {
            if on {
                self.pad_press(i, val.max(1), Source::Hardware).await;
            } else {
                self.pad_release(i, Source::Hardware);
            }
        }
    }

    async fn handle_action(&mut self, action: Value) -> Value {
        let kind = action.get("action").and_then(Value::as_str).unwrap_or("");
        match kind {
            "top" => {
                if let Some(t) = action.get("t").and_then(Value::as_u64) {
                    if (t as usize) < 8 {
                        let hold = action.get("hold").and_then(Value::as_bool).unwrap_or(false);
                        if is_session_hold_action(t as usize, hold) {
                            self.session_pressed_at = None;
                            self.enter_setlist();
                        } else {
                            self.press_top(t as usize).await;
                        }
                    }
                }
            }
            "right" => {
                if let Some(q) = action.get("q").and_then(Value::as_u64) {
                    if (q as usize) < 8 {
                        self.press_right(q as usize);
                    }
                }
            }
            "pad" => {
                let i = action.get("i").and_then(Value::as_u64).unwrap_or(999) as usize;
                let on = action.get("on").and_then(Value::as_bool).unwrap_or(true);
                let vel = action
                    .get("vel")
                    .and_then(Value::as_u64)
                    .unwrap_or(100)
                    .clamp(1, 127) as u8;
                if i < 64 {
                    if on {
                        self.pad_press(i, vel, Source::Action).await;
                    } else {
                        self.pad_release(i, Source::Action);
                    }
                }
            }
            "set" => {
                self.release_held();
                let (changed, mode_changed) =
                    apply_set_action(&mut self.settings, &action, &self.decks);
                if changed {
                    if mode_changed {
                        if self.settings.pad_mode == "setlist" {
                            self.refresh_setlist_cache();
                        }
                        self.refresh_engine().await;
                    }
                    self.settings_changed();
                }
            }
            _ => {}
        }
        self.view_json()
    }

    // ---- periodic polling -------------------------------------------------

    fn refresh_devices(&mut self) -> bool {
        let all = midi::devices(&self.bridge);
        midi::ensure_device_wiring(&self.bridge, &all);
        let mut tap_captures = [0u8; MAX_TAPS];
        for (tap, d) in midi::tap_slots(&all) {
            if let Some(cell) = tap_captures.get_mut((tap as usize).saturating_sub(1)) {
                *cell = d.index as u8;
            }
        }
        let detected = detect_devices(&self.bridge, &all);
        let changed = tap_captures != self.tap_captures
            || detected.len() != self.devices.len()
            || detected
                .iter()
                .zip(self.devices.iter())
                .any(|((a, _), (b, _))| a.capture != b.capture || a.name != b.name || a.zmip != b.zmip);
        self.tap_captures = tap_captures;
        self.devices = detected;
        changed
    }

    fn send_programmer_mode(&self, programmer: bool) {
        if self.has_kind(DeviceKind::LaunchpadX) {
            self.bridge
                .send_dev_sysex(&programmer_mode_sysex(programmer));
        } else if self.has_kind(DeviceKind::LaunchpadMk1) && programmer {
            // original Launchpad: select X-Y layout (mapping mode 1)
            let _ = self.bridge.send_dev(&[0xB0, 0x00, 0x01]);
        }
    }

    fn send_lp_own(&self) {
        let id = crate::next_cmd_id(&self.cmd_seq);
        let text = serde_json::to_string(&json!({"cmd": "lp_own", "id": id})).unwrap_or_default();
        self.bridge.send_ctrl(&text);
    }

    async fn startup(&mut self) {
        save_settings(&self.settings);
        self.refresh_devices();
        self.publish_transform();
        self.refresh_engine().await;
        self.send_programmer_mode(true);
        self.send_lp_own();
        self.sync_leds();
    }

    async fn refresh_periodic(&mut self) {
        let dev_changed = self.refresh_devices();
        let old_sig = deck_sig(&self.decks);
        self.decks = read_decks();
        let decks_changed = old_sig != deck_sig(&self.decks);
        if !self.playing {
            self.refresh_engine().await;
        }
        if dev_changed || decks_changed {
            self.publish_transform();
        }
        // Pick up browser edits / external changes to the setlist file; the
        // unconditional sync_leds below repaints the setlist page from the
        // refreshed cache.
        self.refresh_setlist_cache();
        if !self.devices.is_empty() {
            self.send_lp_own();
            // The Zynthian UI can restart (or a device can be replugged) and its
            // built-in LPX driver resets the device to Live mode; re-assert
            // Programmer mode and the whole LED surface resiliently.
            self.send_programmer_mode(true);
        }
        self.sync_leds();
    }

    async fn poll_playhead(&mut self) {
        let mut chans: Vec<u8> = Vec::new();
        for d in &self.decks {
            if let Some(chan) = d.chan {
                if !chans.contains(&chan) {
                    chans.push(chan);
                }
            }
        }
        if chans.is_empty() {
            return;
        }
        let seq = self.seq.clone();
        let mut calls: Vec<(&str, Value)> = Vec::with_capacity(chans.len() * 2 + 2);
        for &chan in &chans {
            calls.push((
                "getPlayState",
                json!([seq_api::SEQ_SCENE, seq_api::SEQ_PHRASE, chan]),
            ));
            calls.push((
                "getSequencePlayPosition",
                json!([seq_api::SEQ_SCENE, seq_api::SEQ_PHRASE, chan]),
            ));
        }
        let mut cps_by_chan: Vec<(u8, u32)> = chans
            .iter()
            .map(|&chan| {
                (
                    chan,
                    self.deck_engine(chan)
                        .map(|e| e.clocks_per_step)
                        .unwrap_or(0),
                )
            })
            .collect();
        let missing: Vec<u8> = cps_by_chan
            .iter()
            .filter(|(_, cps)| *cps == 0)
            .map(|(chan, _)| *chan)
            .collect();
        for &chan in &missing {
            calls.push((
                "getPattern",
                json!([
                    seq_api::SEQ_SCENE,
                    seq_api::SEQ_PHRASE,
                    chan,
                    seq_api::SEQ_TRACK,
                    seq_api::SEQ_PATTERN_POSITION
                ]),
            ));
        }
        let replies = match seq.call_batch(&calls).await {
            Ok(r) => r,
            Err(_) => return,
        };
        let mut states: Vec<(u8, u8, u32, u32)> = Vec::with_capacity(chans.len());
        let mut patterns: Vec<(usize, u32)> = Vec::new();
        for (index, &chan) in chans.iter().enumerate() {
            let play_state = match replies
                .get(index * 2)
                .and_then(|r| u8::try_from(r.result.as_u64()?).ok())
            {
                Some(v) => v,
                None => return,
            };
            let position = match replies.get(index * 2 + 1).and_then(|r| r.result.as_u64()) {
                Some(v) => v.min(u64::from(u32::MAX)) as u32,
                None => return,
            };
            states.push((chan, play_state, position, 0));
        }
        let missing_base = chans.len() * 2;
        for (slot, &chan) in missing.iter().enumerate() {
            let pattern_id = match replies
                .get(missing_base + slot)
                .and_then(|r| r.result.as_u64())
            {
                Some(v) => v.min(u64::from(u32::MAX)) as u32,
                None => return,
            };
            if pattern_id != crate::seq_rpc::PATTERN_NONE {
                if let Some(index) = chans.iter().position(|c| *c == chan) {
                    patterns.push((index, pattern_id));
                }
            }
        }
        if !patterns.is_empty() {
            let mut unique: Vec<u32> = Vec::new();
            for &(_, pat) in &patterns {
                if !unique.contains(&pat) {
                    unique.push(pat);
                }
            }
            let clock_calls: Vec<(&str, Value)> = unique
                .iter()
                .map(|&pat| ("getClocksPerStep", json!([pat])))
                .collect();
            if let Ok(clock_replies) = seq.call_batch(&clock_calls).await {
                for (slot, &pat) in unique.iter().enumerate() {
                    let cps = clock_replies
                        .get(slot)
                        .and_then(|r| r.result.as_u64())
                        .map(|v| v.min(u64::from(u32::MAX)) as u32)
                        .unwrap_or(0);
                    for &(index, pat_idx) in &patterns {
                        if pat_idx == pat {
                            cps_by_chan[index].1 = cps;
                        }
                    }
                }
            }
        }
        for state in &mut states {
            let cps = cps_by_chan
                .iter()
                .find(|(chan, _)| *chan == state.0)
                .map(|(_, cps)| *cps)
                .unwrap_or(0);
            state.3 = seq_api::clock_to_step(state.2, cps);
        }
        let states: Vec<(u8, u8, u32)> = states
            .into_iter()
            .map(|(chan, play_state, _, step)| (chan, play_state, step))
            .collect();
        // Keep the shape uniform: (chan, play_state, step)
        let playing = states.iter().any(|(_, st, _)| seq_api::play_state_is_playing(*st));
        let step = states
            .iter()
            .find(|(_, st, _)| seq_api::play_state_is_playing(*st))
            .map(|(_, _, step)| *step)
            .unwrap_or(0);
        let playing_changed = playing != self.playing;
        self.playing = playing;
        self.step = step;
        self.play_steps = states.iter().map(|(c, _, s)| (*c, *s)).collect();
        if playing_changed {
            self.sync_leds();
            return;
        }
        if self.playhead_active() && self.last_play_step != Some(self.step) {
            let prev = self.last_play_step;
            self.paint_playhead(prev, self.step);
        } else if !self.playhead_active() && self.last_play_step.is_some() {
            self.last_play_step = None;
        }
        self.render_view();
    }

    async fn on_tick(&mut self) {
        self.ticks = self.ticks.wrapping_add(1);
        // With hardware attached keep the 10 Hz LED playhead; the browser
        // mirror alone only needs a slower, still batched poll.
        let poll_every = if self.playing {
            if self.devices.is_empty() { 2 } else { 1 }
        } else {
            20
        };
        if self.ticks % poll_every == 0 {
            self.poll_playhead().await;
        }
        if self.ticks % 20 == 0 {
            self.refresh_periodic().await;
        }
    }

    fn shutdown(&mut self) {
        self.release_held();
        self.send_programmer_mode(false);
        eprintln!("launchpad: returning Launchpad to Live mode");
    }
}

// ---------------------------------------------------------------------------
// Public handle / service entry point

enum LpMsg {
    Tap(TapEvent),
    Action {
        action: Value,
        reply: oneshot::Sender<Value>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

/// Handle to the Launchpad surface task (state snapshot + action channel).
pub struct LpHandle {
    tx: mpsc::UnboundedSender<LpMsg>,
    view: Arc<Mutex<Value>>,
    /// Late-attached shared state; weak so `AppState -> LpHandle` stays acyclic.
    state: Arc<OnceLock<Weak<crate::AppState>>>,
}

impl LpHandle {
    /// Attach the shared [`crate::AppState`] once it exists (called from
    /// `main` right after construction).  Only a `Weak` reference is kept, so
    /// no ownership cycle is created and the task never outlives the state.
    pub fn attach(&self, state: &Arc<crate::AppState>) {
        let _ = self.state.set(Arc::downgrade(state));
    }

    /// Current `/api/lp/state` snapshot.
    pub fn view(&self) -> Value {
        self.view
            .lock()
            .map(|v| v.clone())
            .unwrap_or_else(|_| json!({"ok": false}))
    }

    /// Hand one tapped hardware event to the surface (non-blocking).
    pub fn on_tap(&self, ev: TapEvent) {
        let _ = self.tx.send(LpMsg::Tap(ev));
    }

    /// Run one `/api/lp/action` and return the resulting state snapshot.
    pub async fn action(&self, action: Value) -> Value {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(LpMsg::Action { action, reply }).is_err() {
            return self.view();
        }
        match rx.await {
            Ok(view) => view,
            Err(_) => self.view(),
        }
    }

    /// Return the Launchpad to Live mode and stop the task (service exit).
    pub async fn shutdown(&self) {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(LpMsg::Shutdown { reply }).is_ok() {
            // The Launchpad task may be blocked inside a libjack call while
            // jackd is wedged; never let service stop hang waiting for it.
            let _ = tokio::time::timeout(Duration::from_millis(300), rx).await;
        }
    }
}

/// Spawn the Launchpad surface task and return its handle.
pub fn spawn(
    bridge: Arc<JackBridge>,
    seq: Arc<SeqRpc>,
    cmd_seq: Arc<AtomicUsize>,
) -> Arc<LpHandle> {
    let view = Arc::new(Mutex::new(json!({"ok": false})));
    let state = Arc::new(OnceLock::new());
    let mut inner = LpInner {
        bridge,
        seq,
        cmd_seq,
        view: view.clone(),
        state: state.clone(),
        settings: load_settings(),
        decks: read_decks(),
        engine: Vec::new(),
        devices: Vec::new(),
        tap_captures: [0u8; MAX_TAPS],
        pressed: [false; 64],
        session_pressed_at: None,
        setlist: setlist_api::read_status(),
        setlist_pressed: [false; 64],
        setlist_busy: false,
        playing: false,
        step: 0,
        play_steps: Vec::new(),
        last_play_step: None,
        ticks: 0,
    };
    inner.refresh_devices();
    inner.publish_transform();
    let _ = inner.view_json();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let handle = Arc::new(LpHandle {
        tx,
        view: view.clone(),
        state,
    });

    tokio::spawn(async move {
        inner.startup().await;
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                msg = rx.recv() => {
                    let Some(msg) = msg else { break };
                    match msg {
                        LpMsg::Tap(ev) => inner.handle_tap(ev).await,
                        LpMsg::Action { action, reply } => {
                            let view = inner.handle_action(action).await;
                            let _ = reply.send(view);
                        }
                        LpMsg::Shutdown { reply } => {
                            inner.shutdown();
                            let _ = reply.send(());
                            break;
                        }
                    }
                }
                _ = tick.tick() => inner.on_tick().await,
            }
        }
    });

    handle
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pad_note_matches_the_browser_scale_mapping() {
        // default: octave 48, root 0, minor pentatonic [0,3,5,7,10], base = 60
        assert_eq!(pad_note(0, "minor pentatonic", 0, 48), 60);
        assert_eq!(pad_note(1, "minor pentatonic", 0, 48), 63);
        assert_eq!(pad_note(4, "minor pentatonic", 0, 48), 70);
        assert_eq!(pad_note(5, "minor pentatonic", 0, 48), 72);
        assert_eq!(pad_note(12, "minor pentatonic", 0, 48), 89);
        assert_eq!(pad_note(0, "chromatic", 2, 60), 74);
        assert_eq!(pad_note(63, "chromatic", 11, 96), 127);
    }

    #[test]
    fn lpx_grid_and_border_numbers_follow_programmer_mode() {
        assert_eq!(lpx_pad_index(11), Some(0));
        assert_eq!(lpx_pad_index(18), Some(7));
        assert_eq!(lpx_pad_index(21), Some(8));
        assert_eq!(lpx_pad_index(88), Some(63));
        assert_eq!(lpx_pad_index(10), None);
        assert_eq!(lpx_pad_index(19), None);
        assert_eq!(lpx_pad_index(89), None);
        assert_eq!(lpx_pad_index(91), None);
        assert_eq!(hw_border(91, 0xB0, DeviceKind::LaunchpadX), Some(Border::Top(0)));
        assert_eq!(hw_border(98, 0xB0, DeviceKind::LaunchpadX), Some(Border::Top(7)));
        assert_eq!(hw_border(19, 0xB0, DeviceKind::LaunchpadX), Some(Border::Right(0)));
        assert_eq!(hw_border(89, 0xB0, DeviceKind::LaunchpadX), Some(Border::Right(7)));
        assert_eq!(hw_border(88, 0xB0, DeviceKind::LaunchpadX), None);
        assert_eq!(hw_border(25, 0xB0, DeviceKind::LaunchpadX), None);
    }

    #[test]
    fn mk1_grid_and_border_numbers_follow_xy_layout() {
        assert_eq!(mk1_pad_index(0), Some(56)); // top-left
        assert_eq!(mk1_pad_index(7), Some(63)); // top-right
        assert_eq!(mk1_pad_index(112), Some(0)); // bottom-left
        assert_eq!(mk1_pad_index(8), None); // right column
        assert_eq!(mk1_pad_index(120), None); // right column bottom
        assert_eq!(hw_border(104, 0xB0, DeviceKind::LaunchpadMk1), Some(Border::Top(0)));
        assert_eq!(hw_border(111, 0xB0, DeviceKind::LaunchpadMk1), Some(Border::Top(7)));
        assert_eq!(hw_border(8, 0x90, DeviceKind::LaunchpadMk1), Some(Border::Right(7)));
        assert_eq!(hw_border(120, 0x90, DeviceKind::LaunchpadMk1), Some(Border::Right(0)));
    }

    #[test]
    fn note_map_uses_the_device_generation_geometry() {
        let map_x = build_note_map(DeviceKind::LaunchpadX, "minor pentatonic", 0, 48);
        assert_eq!(map_x[11], 60); // pad 0
        assert_eq!(map_x[25], 89); // pad 12
        assert_eq!(map_x[88], pad_note(63, "minor pentatonic", 0, 48));
        assert_eq!(map_x[19], UNMAPPED);
        assert_eq!(map_x[0], UNMAPPED);

        let map_mk1 = build_note_map(DeviceKind::LaunchpadMk1, "minor pentatonic", 0, 48);
        assert_eq!(map_mk1[112], 60); // bottom-left pad 0
        assert_eq!(map_mk1[0], pad_note(56, "minor pentatonic", 0, 48));
        assert_eq!(map_mk1[120], UNMAPPED);
    }

    #[test]
    fn led_sysex_covers_all_80_leds_in_programmer_numbering() {
        let mut grid = [0u8; 64];
        let mut top = [0u8; 8];
        let mut right = [0u8; 8];
        grid[0] = PAL_GREEN_BRIGHT;
        grid[63] = PAL_RED;
        top[4] = PAL_ORANGE;
        right[7] = PAL_DIM;
        let msg = lpx_led_sysex(&grid, &top, &right);
        assert_eq!(msg.len(), 248);
        assert_eq!(&msg[..7], &[0xF0, 0x00, 0x20, 0x29, 0x02, 0x0C, 0x03]);
        assert_eq!(*msg.last().unwrap(), 0xF7);
        // entry 0: static, LED 11 (bottom-left), bright green
        assert_eq!(&msg[7..10], &[0, 11, PAL_GREEN_BRIGHT]);
        // entry 63: static, LED 88, red
        assert_eq!(&msg[7 + 63 * 3..7 + 64 * 3], &[0, 88, PAL_RED]);
        // top row entry 4: LED 95
        assert_eq!(&msg[7 + (64 + 4) * 3..7 + (64 + 5) * 3], &[0, 95, PAL_ORANGE]);
        // right column entry 7 (top): LED 89
        assert_eq!(&msg[7 + (72 + 7) * 3..7 + (72 + 8) * 3], &[0, 89, PAL_DIM]);
        assert_eq!(lpx_led_index(0), 11);
        assert_eq!(lpx_led_index(63), 88);
        assert_eq!(mk1_note(0), 112);
        assert_eq!(mk1_side(0), 120);
        // original Launchpad velocity bitfield (green/red + 0x0C flags)
        assert_eq!(mk1_vel(pal_mk1(PAL_OFF)), 12);
        assert_eq!(mk1_vel(pal_mk1(PAL_DIM)), 28);
        assert_eq!(mk1_vel(pal_mk1(PAL_RED)), 60);
        assert_eq!(mk1_vel(pal_mk1(PAL_ORANGE)), 63);
        assert_eq!(mk1_vel(pal_mk1(PAL_GREEN_BRIGHT)), 60);
        assert_eq!(pal_mk1(PAL_WHITE), 2);
    }

    #[test]
    fn settings_sanitize_clamps_to_supported_ranges() {
        let mut s = LpSettings {
            pad_mode: "bogus".into(),
            mix_fn: "sendA".into(),
            armed_chan: Some(40),
            root: -1,
            scale: "nope".into(),
            octave: 200,
            pad_page: 99,
            roll_base: -5,
            setlist_page: 99,
        };
        s.sanitize();
        assert_eq!(s.pad_mode, "stepper");
        assert_eq!(s.mix_fn, "none");
        assert_eq!(s.armed_chan, None);
        assert_eq!(s.root, 11);
        assert_eq!(s.scale, "minor pentatonic");
        assert_eq!(s.octave, 96);
        assert_eq!(s.pad_page, 7);
        assert_eq!(s.roll_base, 0);
        assert_eq!(s.setlist_page, 1);
    }

    fn setlist_item(id: &str, title: &str) -> setlist_api::SetlistItem {
        setlist_api::SetlistItem {
            id: id.to_string(),
            kind: setlist_api::SetlistKind::Snapshot,
            snapshot: format!("{title}.zss"),
            zs3_id: None,
            title: title.to_string(),
        }
    }

    fn setlist_status(ids: &[(&str, &str)], active: Option<&str>) -> SetlistStatus {
        SetlistStatus {
            items: ids
                .iter()
                .map(|(id, title)| setlist_item(id, title))
                .collect(),
            active_id: active.map(str::to_string),
        }
    }

    #[test]
    fn settings_accept_setlist_mode_and_persist_setlist_page() {
        let mut s = LpSettings {
            pad_mode: "setlist".into(),
            mix_fn: "volume".into(),
            setlist_page: -3,
            ..LpSettings::default()
        };
        s.sanitize();
        assert_eq!(s.pad_mode, "setlist");
        // Right-column mixer functions are ignored in setlist mode.
        assert_eq!(s.mix_fn, "none");
        assert_eq!(s.setlist_page, 0);
        s.setlist_page = 7;
        s.sanitize();
        assert_eq!(s.setlist_page, 1);

        let json = serde_json::to_value(&s).expect("serialize settings");
        assert_eq!(json["padMode"], json!("setlist"));
        assert_eq!(json["setlistPage"], json!(1));
        let mut back: LpSettings = serde_json::from_value(json).expect("deserialize settings");
        back.sanitize();
        assert_eq!(back.pad_mode, "setlist");
        assert_eq!(back.setlist_page, 1);
    }

    #[test]
    fn session_hold_entry_and_short_press_decisions() {
        assert_eq!(top_press_action(4), TopPressAction::HoldPending);
        for t in [0, 1, 2, 3, 5, 6, 7] {
            assert_eq!(top_press_action(t), TopPressAction::Immediate);
        }
        // Short Session press (below 500 ms) stays stepper; a >=500 ms hold
        // enters setlist mode on release.
        assert_eq!(top_release_action(4, 0), TopReleaseAction::Stepper);
        assert_eq!(top_release_action(4, SESSION_HOLD_MS - 1), TopReleaseAction::Stepper);
        assert_eq!(top_release_action(4, SESSION_HOLD_MS), TopReleaseAction::Setlist);
        assert_eq!(top_release_action(4, SESSION_HOLD_MS + 1500), TopReleaseAction::Setlist);
        assert_eq!(top_release_action(0, 10_000), TopReleaseAction::Ignore);
        assert_eq!(top_release_action(5, 10_000), TopReleaseAction::Ignore);
        assert_eq!(top_release_action(7, 10_000), TopReleaseAction::Ignore);
        assert!(is_session_hold_action(4, true));
        assert!(!is_session_hold_action(4, false));
        assert!(!is_session_hold_action(5, true));
    }

    #[test]
    fn setlist_slots_pages_and_nav_bounds() {
        assert_eq!(setlist_slot_index(0, 0), Some(0));
        assert_eq!(setlist_slot_index(0, 63), Some(63));
        assert_eq!(setlist_slot_index(1, 0), Some(64));
        assert_eq!(setlist_slot_index(1, 63), Some(127));
        assert_eq!(setlist_slot_index(0, 64), None);
        assert_eq!(setlist_slot_index(2, 0), None);
        assert_eq!(setlist_slot_index(-1, 0), None);

        assert_eq!(clamp_setlist_page(-5), 0);
        assert_eq!(clamp_setlist_page(9), 1);
        // ▲/▼ page bounds clamp at the two supported pages.
        assert_eq!(setlist_page_step(0, -1), 0);
        assert_eq!(setlist_page_step(0, 1), 1);
        assert_eq!(setlist_page_step(1, 1), 1);
        assert_eq!(setlist_page_step(1, -1), 0);

        assert_eq!(setlist_nav(0), Some(SetlistNav::PageUp));
        assert_eq!(setlist_nav(1), Some(SetlistNav::PageDown));
        assert_eq!(setlist_nav(2), Some(SetlistNav::Prev));
        assert_eq!(setlist_nav(3), Some(SetlistNav::Next));
        assert_eq!(setlist_nav(4), None);
        assert_eq!(setlist_nav(7), None);
    }

    #[test]
    fn setlist_leds_mark_empty_available_active_and_pressed_slots() {
        let status = setlist_status(
            &[("sl-1", "a"), ("sl-2", "b"), ("sl-3", "c")],
            Some("sl-2"),
        );
        let grid = setlist_grid_leds(&status, 0, &[false; 64]);
        assert_eq!(grid[0], PAL_TEAL);
        assert_eq!(grid[1], PAL_GREEN_BRIGHT);
        assert_eq!(grid[2], PAL_TEAL);
        assert_eq!(grid[3], PAL_OFF);
        assert_eq!(grid[63], PAL_OFF);
        // Page 1 is empty when the setlist has only 3 items.
        assert_eq!(setlist_grid_leds(&status, 1, &[false; 64]), [PAL_OFF; 64]);

        let mut pressed = [false; 64];
        pressed[0] = true;
        pressed[1] = true;
        let grid = setlist_grid_leds(&status, 0, &pressed);
        assert_eq!(grid[0], PAL_WHITE); // press feedback
        assert_eq!(grid[1], PAL_GREEN_BRIGHT); // active wins over pressed

        let many: Vec<(String, String)> = (0..128)
            .map(|i| (format!("sl-{}", i + 1), format!("item {i}")))
            .collect();
        let refs: Vec<(&str, &str)> = many
            .iter()
            .map(|(id, title)| (id.as_str(), title.as_str()))
            .collect();
        let full = setlist_status(&refs, Some("sl-128"));
        let grid = setlist_grid_leds(&full, 1, &[false; 64]);
        assert_eq!(grid[0], PAL_TEAL); // index 64
        assert_eq!(grid[63], PAL_GREEN_BRIGHT); // active index 127
        assert_eq!(setlist_cell_pal(&full, 1, 0, false), PAL_TEAL);
        assert_eq!(setlist_cell_pal(&full, 0, 0, false), PAL_TEAL);
    }

    #[test]
    fn setlist_refresh_picks_up_changed_file() {
        let path = std::env::temp_dir().join(format!(
            "webui-lp-setlist-{}-refresh.json",
            std::process::id()
        ));
        let write = |items: &str, active: &str| {
            std::fs::write(
                &path,
                format!(r#"{{"items":[{items}],"activeId":"{active}"}}"#),
            )
            .expect("write setlist");
        };
        let two = r#"{"id":"sl-1","kind":"snapshot","snapshot":"a.zss","title":"a"},{"id":"sl-2","kind":"snapshot","snapshot":"b.zss","title":"b"}"#;
        write(two, "sl-1");
        let mut cache = SetlistStatus::default();
        assert!(update_setlist_status(
            &mut cache,
            setlist_api::read_status_at(&path)
        ));
        let page0 = setlist_grid_leds(&cache, 0, &[false; 64]);
        assert_eq!(page0[0], PAL_GREEN_BRIGHT);
        assert_eq!(page0[1], PAL_TEAL);

        // Re-reading the unchanged file is a no-op.
        assert!(!update_setlist_status(
            &mut cache,
            setlist_api::read_status_at(&path)
        ));

        // A browser load/edit moves activeId: cache + LEDs follow.
        write(two, "sl-2");
        assert!(update_setlist_status(
            &mut cache,
            setlist_api::read_status_at(&path)
        ));
        let page0 = setlist_grid_leds(&cache, 0, &[false; 64]);
        assert_eq!(page0[0], PAL_TEAL);
        assert_eq!(page0[1], PAL_GREEN_BRIGHT);

        // Adding an item adds a lit slot.
        let three = format!(
            r#"{two},{{"id":"sl-3","kind":"snapshot","snapshot":"c.zss","title":"c"}}"#
        );
        write(&three, "sl-2");
        assert!(update_setlist_status(
            &mut cache,
            setlist_api::read_status_at(&path)
        ));
        let page0 = setlist_grid_leds(&cache, 0, &[false; 64]);
        assert_eq!(page0[2], PAL_TEAL);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn set_action_accepts_setlist_mode_page_and_keeps_invariants() {
        let decks = vec![DeckInfo {
            id: 2,
            title: "A".into(),
            chan: Some(1),
            level: 0.8,
            balance: 0.0,
            mute: false,
            solo: false,
        }];
        let mut settings = LpSettings::default();
        let (changed, mode_changed) = apply_set_action(
            &mut settings,
            &json!({"action":"set","padMode":"setlist","setlistPage":9,"mixFn":"volume"}),
            &decks,
        );
        assert!(changed);
        assert!(mode_changed);
        assert_eq!(settings.pad_mode, "setlist");
        assert_eq!(settings.setlist_page, 1);
        assert_eq!(settings.mix_fn, "none");

        // A mixer patch while in setlist is sanitized back to none.
        let (changed, mode_changed) =
            apply_set_action(&mut settings, &json!({"action":"set","mixFn":"volume"}), &decks);
        assert!(changed);
        assert!(!mode_changed);
        assert_eq!(settings.mix_fn, "none");

        let mut invalid = LpSettings::default();
        apply_set_action(
            &mut invalid,
            &json!({"action":"set","padMode":"bogus","setlistPage":-4}),
            &decks,
        );
        assert_eq!(invalid.pad_mode, "stepper");
        assert_eq!(invalid.setlist_page, 0);

        let mut armed = LpSettings::default();
        let (changed, _) = apply_set_action(
            &mut armed,
            &json!({"action":"set","armedDeck":2,"octave":200,"padPage":99,"rollBase":-5}),
            &decks,
        );
        assert!(changed);
        assert_eq!(armed.armed_chan, Some(1));
        assert_eq!(armed.octave, 96);
        assert_eq!(armed.pad_page, 7);
        assert_eq!(armed.roll_base, 0);

        let (changed, mode_changed) =
            apply_set_action(&mut armed, &json!({"action":"set"}), &decks);
        assert!(!changed);
        assert!(!mode_changed);
    }

    #[test]
    fn setlist_view_fields_publish_page_active_and_titles() {
        let status = setlist_status(&[("sl-1", "Intro"), ("sl-2", "Verse")], Some("sl-2"));
        let fields = setlist_view_fields(&status, 9);
        assert_eq!(fields["setlistPage"], json!(1));
        assert_eq!(fields["setlistActiveId"], json!("sl-2"));
        assert_eq!(
            fields["setlistItems"],
            json!([
                {"id": "sl-1", "title": "Intro"},
                {"id": "sl-2", "title": "Verse"}
            ])
        );
        assert_eq!(fields.as_object().map(|o| o.len()), Some(3));

        let empty = setlist_view_fields(&SetlistStatus::default(), -3);
        assert_eq!(empty["setlistPage"], json!(0));
        assert_eq!(empty["setlistActiveId"], Value::Null);
        assert_eq!(empty["setlistItems"], json!([]));
    }

    #[test]
    fn launchpad_kind_detection() {
        assert_eq!(midi::launchpad_kind("Launchpad X LPX MIDI"), DeviceKind::LaunchpadX);
        assert_eq!(midi::launchpad_kind("Launchpad X LPX DAW"), DeviceKind::LaunchpadX);
        assert_eq!(midi::launchpad_kind("Launchpad MIDI 1"), DeviceKind::LaunchpadMk1);
        assert_eq!(midi::launchpad_kind("LPK25 MIDI 1"), DeviceKind::None);
    }
}
