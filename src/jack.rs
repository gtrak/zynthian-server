//! Minimal JACK client (raw libjack FFI) used as the MIDI transport.
//!
//! Why hand-written FFI: it keeps the build free of pkg-config/libjack headers
//! (we only cross-link the .so), and we only need a handful of the API.
//!
//! Threading model:
//!   * JACK calls `process()` on its realtime thread.  That callback must not
//!     allocate or lock, so all traffic goes through lock-free `ArrayQueue`s.
//!   * The async side (websocket handlers) pushes into `tx_synth`/`tx_dev`
//!     and drains `rx`.
//!
//! Ports:
//!   * `midi_out`  -> connected to a free `ZynMidiRouter:devN_in` (plays the synth)
//!   * `dev_out`   -> connected to device playback ports (LED feedback etc.)
//!   * `midi_in`   <- connected to `system:midi_capture_N` (taps hardware input)

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_uint, c_ulong, c_void};
use std::ptr;
use std::sync::Arc;

use arc_swap::ArcSwap;
use crossbeam_queue::ArrayQueue;

pub const MIDI_PACKET: usize = 16;

#[derive(Clone, Copy, Debug)]
pub struct TapEvent {
    /// 1-based JACK capture index (`system:midi_capture_N`), not the tap slot:
    /// jackd gives a re-plugged device a fresh capture index.
    pub dev: u8,
    pub pkt: MidiPacket,
}

#[derive(Clone, Copy, Debug)]
pub struct MidiPacket {
    pub len: u8,
    pub data: [u8; MIDI_PACKET],
}

impl MidiPacket {
    pub fn new(bytes: &[u8]) -> Option<Self> {
        if bytes.is_empty() || bytes.len() > MIDI_PACKET {
            return None;
        }
        let mut data = [0u8; MIDI_PACKET];
        data[..bytes.len()].copy_from_slice(bytes);
        Some(MidiPacket {
            len: bytes.len() as u8,
            data,
        })
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.data[..self.len as usize]
    }
}

/// Frames per audio block (matches the JACK period we run at: 512).
pub const AUDIO_BLOCK: usize = 512;

/// Number of hardware MIDI input ports we tap (one per capture port).
pub const MAX_TAPS: usize = 8;

/// Which hardware surface family a tap port belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum DeviceKind {
    #[default]
    None,
    LaunchpadX,
    LaunchpadMk1,
}

/// Sentinel in the note maps meaning "this incoming note is not a pad".
pub const UNMAPPED: u8 = 0xFF;

/// Maximum number of route rules (note zones / layers) compiled per capture.
pub const MAX_ZONES: usize = 8;

/// One per-device route rule compiled for the realtime callback.
#[derive(Clone, Copy, Debug)]
pub struct RtRoute {
    pub enabled: bool,
    pub chan: u8,
    pub lo: u8,
    pub hi: u8,
}

impl RtRoute {
    pub const OFF: RtRoute = RtRoute { enabled: false, chan: 0, lo: 0, hi: 127 };
}

/// All rules for one capture index (up to `MAX_ZONES` zones/layers).
#[derive(Clone, Copy, Debug)]
pub struct RtRouteSlot {
    pub len: u8,
    pub rules: [RtRoute; MAX_ZONES],
}

impl Default for RtRouteSlot {
    fn default() -> Self {
        Self { len: 0, rules: [RtRoute::OFF; MAX_ZONES] }
    }
}

/// Lock-free per-capture-index routing table.  `main.rs` republishes it from
/// the persisted `RouteRule`s; the JACK callback transforms matching tap
/// events (channel rewrite + optional note range) in the same cycle, with no
/// async queue in the note path.  A capture may carry several zones/layers
/// (note splits or overlapping layers).
#[derive(Clone, Debug)]
pub struct RtRouteTable {
    pub by_capture: [RtRouteSlot; 256],
}

impl Default for RtRouteTable {
    fn default() -> Self {
        Self { by_capture: [RtRouteSlot::default(); 256] }
    }
}

impl RtRouteTable {
    /// Replace all zones for `capture` with this single rule.
    pub fn set(&mut self, capture: u8, chan: u8, lo: u8, hi: u8) {
        self.by_capture[capture as usize] = RtRouteSlot {
            len: 1,
            rules: [
                RtRoute { enabled: true, chan: chan & 0x0F, lo, hi },
                RtRoute::OFF,
                RtRoute::OFF,
                RtRoute::OFF,
                RtRoute::OFF,
                RtRoute::OFF,
                RtRoute::OFF,
                RtRoute::OFF,
            ],
        };
    }

    /// Append one zone/layer rule; returns false when the capture is full.
    pub fn add(&mut self, capture: u8, chan: u8, lo: u8, hi: u8) -> bool {
        let slot = &mut self.by_capture[capture as usize];
        let len = usize::from(slot.len).min(MAX_ZONES);
        if len >= MAX_ZONES {
            return false;
        }
        slot.rules[len] = RtRoute { enabled: true, chan: chan & 0x0F, lo, hi };
        slot.len = (len + 1) as u8;
        true
    }

    /// Rewrite the channel of a channel-voice message for a routed capture.
    /// Note-On with velocity 0 is normalized to Note-Off (same pitch/channel),
    /// matching the Launchpad transform path.  Returns the first matching
    /// output (kept for single-rule callers/tests); use [`Self::transform_all`]
    /// for every matching zone/layer.
    pub fn transform(&self, capture: u8, bytes: &[u8]) -> Option<([u8; 3], u8)> {
        let mut out = [([0u8; 3], 0u8); MAX_ZONES];
        if self.transform_all(capture, bytes, &mut out) == 0 {
            None
        } else {
            Some(out[0])
        }
    }

    /// Collect all transformed outputs for a channel-voice message addressed
    /// to `capture` (ascending zone order, capped at `MAX_ZONES`).
    ///
    /// Note-On/Off messages are matched against each zone's `lo..=hi` note
    /// range and emit one rewritten message per matching zone, so overlapping
    /// layers deliberately duplicate notes onto their target channels.  Note-On
    /// with velocity 0 is normalized to Note-Off per zone.
    ///
    /// Other channel messages (CC, pitch-bend, aftertouch, program change) have
    /// no note to match against: if the capture has any zone they are emitted
    /// **once**, rewritten to the first zone's channel.  Zones are note
    /// splits/layers, so duplicating a CC or pitch-bend across every layer
    /// would double-apply continuous controls; the first zone is the
    /// capture's primary destination.  Non-channel status (SysEx/clock) and a
    /// capture with no rules produce no output.
    pub fn transform_all(
        &self,
        capture: u8,
        bytes: &[u8],
        out: &mut [([u8; 3], u8); MAX_ZONES],
    ) -> usize {
        let slot = self.by_capture[capture as usize];
        let zones = usize::from(slot.len).min(MAX_ZONES);
        if zones == 0 || bytes.is_empty() {
            return 0;
        }
        let status = bytes[0];
        let kind = status & 0xF0;
        if !(0x80..=0xE0).contains(&kind) {
            return 0;
        }
        let len: usize = if kind == 0xC0 || kind == 0xD0 { 2 } else { 3 };
        if bytes.len() < len {
            return 0;
        }
        if kind == 0x80 || kind == 0x90 {
            let note = bytes[1] & 0x7F;
            let mut count = 0usize;
            for r in &slot.rules[..zones] {
                if !r.enabled || note < r.lo || note > r.hi {
                    continue;
                }
                let mut msg = [0u8; 3];
                msg[..len].copy_from_slice(&bytes[..len]);
                msg[0] = if kind == 0x90 && (bytes[2] & 0x7F) == 0 {
                    0x80 | r.chan
                } else {
                    kind | r.chan
                };
                out[count] = (msg, len as u8);
                count += 1;
            }
            return count;
        }
        let Some(first) = slot.rules[..zones].iter().find(|r| r.enabled) else {
            return 0;
        };
        let mut msg = [0u8; 3];
        msg[..len].copy_from_slice(&bytes[..len]);
        msg[0] = kind | first.chan;
        out[0] = (msg, len as u8);
        1
    }
}

/// Lock-free note transform applied in the realtime callback.
///
/// `launchpad.rs` rebuilds and publishes this table whenever the pad mode,
/// armed deck, scale, root, octave or detected devices change.  The callback
/// only loads it (`ArcSwap::load` is wait-free) and maps Launchpad pad notes
/// for the armed deck straight into `midi_out` at the tap event's frame
/// offset, with no browser or Python in the note path.
#[derive(Clone, Debug)]
pub struct TransformTable {
    /// Tap slot (`webui:in{N}`, 0-based) -> device family (Launchpad surfaces).
    pub kind: [DeviceKind; MAX_TAPS],
    /// Tap slot (`webui:in{N}`, 0-based) -> JACK capture index
    /// (`system:midi_capture_N`), 0 = no device assigned.  jackd assigns fresh,
    /// ever-growing capture indices on hotplug; tap slots are fixed 1..8, so
    /// the RT callback tags events with the capture index from here.
    pub capture: [u8; MAX_TAPS],
    /// True only while pads play notes (Notes mode without a mixer overlay).
    pub active: bool,
    /// Output MIDI channel (the armed deck's channel, 0..15).
    pub chan: u8,
    /// Launchpad X: incoming note -> outgoing note ([`UNMAPPED`] = ignore).
    pub map_x: [u8; 128],
    /// Original Launchpad: incoming note -> outgoing note.
    pub map_mk1: [u8; 128],
}

impl Default for TransformTable {
    fn default() -> Self {
        Self {
            kind: [DeviceKind::None; MAX_TAPS],
            capture: [0; MAX_TAPS],
            active: false,
            chan: 0,
            map_x: [UNMAPPED; 128],
            map_mk1: [UNMAPPED; 128],
        }
    }
}

impl TransformTable {
    /// The 3-byte MIDI message the realtime callback must emit for a tapped
    /// Launchpad event, or `None` when the event is not a transformed pad note.
    ///
    /// `tap` is the 1-based tap slot (`webui:in{tap}`), not the capture index:
    /// a hotplugged Launchpad keeps its fixed tap while its
    /// `system:midi_capture_N` index changes.
    ///
    /// Velocity rules follow the Launchpad manuals: Note On with velocity 0 is
    /// a Note Off, and Note Off resets the mapped pitch on the armed channel.
    pub fn rt_note(&self, tap: u8, bytes: &[u8]) -> Option<[u8; 3]> {
        if !self.active || bytes.len() < 2 {
            return None;
        }
        let slot = (tap as usize).checked_sub(1)?;
        if *self.capture.get(slot)? == 0 {
            return None;
        }
        let product = *self.kind.get(slot)?;
        let map = match product {
            DeviceKind::LaunchpadX => &self.map_x,
            DeviceKind::LaunchpadMk1 => &self.map_mk1,
            DeviceKind::None => return None,
        };
        let kind = bytes[0] & 0xF0;
        let note_in = bytes[1] & 0x7F;
        let note_out = *map.get(note_in as usize)?;
        if note_out == UNMAPPED {
            return None;
        }
        let chan = self.chan & 0x0F;
        match kind {
            0x90 => {
                let vel = bytes.get(2).copied().unwrap_or(0) & 0x7F;
                if vel == 0 {
                    Some([0x80 | chan, note_out, 0])
                } else {
                    Some([0x90 | chan, note_out, vel])
                }
            }
            0x80 => Some([0x80 | chan, note_out, 0]),
            _ => None,
        }
    }

    /// Device family of a tapped event from capture index
    /// (`system:midi_capture_N`); `None` when no assigned tap carries it.
    pub fn kind_of_capture(&self, capture: u8) -> DeviceKind {
        if capture == 0 {
            return DeviceKind::None;
        }
        match self.capture.iter().position(|&c| c == capture) {
            Some(slot) => self.kind[slot],
            None => DeviceKind::None,
        }
    }

    /// Capture index currently assigned to a 1-based tap slot (0 = unassigned).
    #[cfg(test)]
    pub fn capture_of_tap(&self, tap: u8) -> u8 {
        (tap as usize)
            .checked_sub(1)
            .and_then(|slot| self.capture.get(slot).copied())
            .unwrap_or(0)
    }
}

/// Which MPK mini play generation owns a tap port.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum MpkKind {
    #[default]
    None,
    Gen1,
    Mk3,
}

/// Lock-free MPK mini play transform table applied in the realtime callback.
///
/// `mpk.rs` rebuilds and publishes this table whenever the detected MPK
/// devices, target channels or mapped knob CCs change.  Unlike the Launchpad
/// table it handles every channel message from an owned capture: keys and
/// controls (channel 1 / wire 0) are rewritten to `keys_chan`, pads (any
/// other channel) to `pads_chan`, mapped knob CCs are dropped (the async MPK
/// task consumes them) and non-channel messages are dropped (the raw device is
/// unrouted by ctrldev `mpk_own` while owned).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MpkTransformTable {
    /// Tap slot (`webui:in{N}`, 0-based) -> MPK generation (`None` = not MPK).
    pub kind: [MpkKind; MAX_TAPS],
    /// Tap slot -> JACK capture index (`system:midi_capture_N`, 0 = unassigned).
    pub capture: [u8; MAX_TAPS],
    /// Target channel for keys/controls (hardware channel 1, 0..15).
    pub keys_chan: u8,
    /// Target channel for pads (every other hardware channel, 0..15).
    pub pads_chan: u8,
    /// Mapped knob CCs suppressed on the keys channel (handled by `mpk.rs`).
    pub consume_cc: [bool; 128],
}

impl Default for MpkTransformTable {
    fn default() -> Self {
        Self {
            kind: [MpkKind::None; MAX_TAPS],
            capture: [0; MAX_TAPS],
            keys_chan: 0,
            pads_chan: 0,
            consume_cc: [false; 128],
        }
    }
}

impl MpkTransformTable {
    /// MPK generation of a capture index, or [`MpkKind::None`] when this
    /// table does not own it.
    pub fn kind_of_capture(&self, capture: u8) -> MpkKind {
        if capture == 0 {
            return MpkKind::None;
        }
        for slot in 0..MAX_TAPS {
            if self.capture[slot] == capture && self.kind[slot] != MpkKind::None {
                return self.kind[slot];
            }
        }
        MpkKind::None
    }

    /// Rewrite one tapped MIDI message from an owned MPK capture into `out`.
    ///
    /// Channel voice messages (`0x80..=0xEF`) are rewritten from the hardware
    /// keys channel (wire 0) to `keys_chan` and from every other channel to
    /// `pads_chan`; mapped knob CCs on the keys channel are suppressed while
    /// unmapped CCs pass through.  Note-On with velocity 0 is normalized to
    /// Note-Off.  Returns `Some(len)` (2 or 3) on success; non-channel
    /// messages (SysEx/clock/realtime), short packets and unowned captures
    /// return `None`.
    pub fn transform(&self, capture: u8, bytes: &[u8], out: &mut [u8; 3]) -> Option<u8> {
        if self.kind_of_capture(capture) == MpkKind::None || bytes.is_empty() {
            return None;
        }
        let status = bytes[0];
        if !(0x80..0xF0).contains(&status) {
            return None;
        }
        let msg_kind = status & 0xF0;
        let src = status & 0x0F;
        let len: usize = if msg_kind == 0xC0 || msg_kind == 0xD0 { 2 } else { 3 };
        if bytes.len() < len {
            return None;
        }
        if msg_kind == 0xB0 && src == 0 && self.consume_cc[(bytes[1] & 0x7F) as usize] {
            return None;
        }
        let target = (if src == 0 { self.keys_chan } else { self.pads_chan }) & 0x0F;
        let mut msg = [0u8; 3];
        msg[0] = if msg_kind == 0x90 && (bytes[2] & 0x7F) == 0 {
            0x80 | target
        } else {
            msg_kind | target
        };
        msg[1] = bytes[1];
        if len == 3 {
            msg[2] = bytes[2];
        }
        *out = msg;
        Some(len as u8)
    }
}

/// One stereo block of the tapped master output.
#[derive(Clone, Copy)]
pub struct AudioBlock {
    pub seq: u32,
    pub frames: u16,
    /// interleaved L,R i16 samples
    pub data: [i16; AUDIO_BLOCK * 2],
}

impl AudioBlock {
    /// Wire format: [seq:u32le][frames:u16le][flags:u16le][i16 samples...]
    /// flags bit0 = stereo.  Returns the byte length.
    pub fn encode(&self, out: &mut Vec<u8>) -> usize {
        out.clear();
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.frames.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        let n = self.frames as usize * 2;
        for v in &self.data[..n] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.len()
    }
}

/// SysEx control messages (base64 JSON) can be a few hundred bytes; they get
/// their own, roomier queue so ordinary MIDI packets stay tiny.
pub const SYSEX_PACKET: usize = 2048;

#[derive(Clone, Copy)]
pub struct SysExPacket {
    pub len: u16,
    pub data: [u8; SYSEX_PACKET],
}

// ---------------------------------------------------------------------------
// libjack FFI

#[repr(C)]
struct JackClient {
    _private: [u8; 0],
}
#[repr(C)]
struct JackPort {
    _private: [u8; 0],
}

#[repr(C)]
struct JackMidiEvent {
    time: c_uint,
    size: usize,
    buffer: *mut u8,
}

type JackProcessCallback = extern "C" fn(c_uint, *mut c_void) -> c_int;
type JackPortRegistrationCallback = extern "C" fn(c_uint, c_int, *mut c_void);
type JackPortConnectCallback = extern "C" fn(c_uint, c_uint, c_int, *mut c_void);

const JACK_DEFAULT_MIDI_TYPE: &str = "8 bit raw midi";
const JACK_DEFAULT_AUDIO_TYPE: &str = "32 bit float mono audio";

const JACK_NULL_OPTION: c_int = 0x00;
const JACK_NO_START_SERVER: c_int = 0x01;

const JACK_PORT_IS_INPUT: c_ulong = 0x1;
const JACK_PORT_IS_OUTPUT: c_ulong = 0x2;
// Zynthian only treats *physical* MIDI ports as devices (it enumerates
// get_ports(is_midi, is_output, is_physical)).  Marking our virtual output
// physical is what makes it appear as a MIDI controller to Zynthian, so it
// gets a ZynMidiRouter slot and can host a ctrldev driver.
const JACK_PORT_IS_PHYSICAL: c_ulong = 0x4;

#[link(name = "jack")]
unsafe extern "C" {
    fn jack_client_open(
        client_name: *const c_char,
        options: c_int,
        status: *mut c_int,
        ...
    ) -> *mut JackClient;
    fn jack_client_close(client: *mut JackClient) -> c_int;
    fn jack_activate(client: *mut JackClient) -> c_int;
    fn jack_deactivate(client: *mut JackClient) -> c_int;
    fn jack_set_process_callback(
        client: *mut JackClient,
        callback: JackProcessCallback,
        arg: *mut c_void,
    ) -> c_int;
    fn jack_set_port_registration_callback(
        client: *mut JackClient,
        callback: JackPortRegistrationCallback,
        arg: *mut c_void,
    ) -> c_int;
    fn jack_set_port_connect_callback(
        client: *mut JackClient,
        callback: JackPortConnectCallback,
        arg: *mut c_void,
    ) -> c_int;
    fn jack_port_register(
        client: *mut JackClient,
        port_name: *const c_char,
        port_type: *const c_char,
        flags: c_ulong,
        buffer_size: c_ulong,
    ) -> *mut JackPort;
    fn jack_port_get_buffer(port: *mut JackPort, nframes: c_uint) -> *mut c_void;
    fn jack_port_name(port: *const JackPort) -> *const c_char;
    fn jack_port_set_alias(port: *mut JackPort, alias: *const c_char) -> c_int;
    fn jack_port_get_aliases(port: *const JackPort, aliases: *mut *mut c_char) -> c_int;
    fn jack_port_name_size() -> c_int;
    fn jack_port_by_name(client: *mut JackClient, port_name: *const c_char) -> *mut JackPort;
    fn jack_port_flags(port: *const JackPort) -> c_int;
    fn jack_connect(
        client: *mut JackClient,
        source_port: *const c_char,
        destination_port: *const c_char,
    ) -> c_int;
    fn jack_disconnect(
        client: *mut JackClient,
        source_port: *const c_char,
        destination_port: *const c_char,
    ) -> c_int;
    fn jack_get_ports(
        client: *mut JackClient,
        port_name_pattern: *const c_char,
        type_name_pattern: *const c_char,
        flags: c_ulong,
    ) -> *mut *mut c_char;
    fn jack_free(ptr: *mut c_void);
    fn jack_port_get_all_connections(
        client: *const JackClient,
        port: *const JackPort,
    ) -> *mut *mut c_char;

    fn jack_midi_get_event_count(port_buffer: *mut c_void) -> c_uint;
    fn jack_midi_event_get(
        event: *mut JackMidiEvent,
        port_buffer: *mut c_void,
        event_index: c_uint,
    ) -> c_int;
    fn jack_midi_clear_buffer(port_buffer: *mut c_void);
    fn jack_midi_event_write(
        port_buffer: *mut c_void,
        time: c_uint,
        data: *const u8,
        size: usize,
    ) -> c_int;
}

/// Shared state visible to the realtime callback.  Kept behind an `Arc` that
/// the bridge owns for the lifetime of the client.
struct Shared {
    midi_out: *mut JackPort,
    dev_out: *mut JackPort,
    taps: [*mut JackPort; MAX_TAPS],
    audio_l: *mut JackPort,
    audio_r: *mut JackPort,
    tx_synth: ArrayQueue<MidiPacket>,
    tx_sysex: ArrayQueue<SysExPacket>,
    /// Long SysEx to the Launchpad (LED lighting / mode / text scroll) — the
    /// 16-byte MidiPacket queue is too small for a full-surface LED message.
    tx_dev_sysex: ArrayQueue<SysExPacket>,
    tx_dev: ArrayQueue<MidiPacket>,
    /// Lock-free transform table read by the realtime callback.
    transform: ArcSwap<TransformTable>,
    /// Lock-free MPK mini play transform table read by the realtime callback.
    mpk: ArcSwap<MpkTransformTable>,
    /// Lock-free generic device route table (capture -> deck channel/range).
    routes: ArcSwap<RtRouteTable>,
    rx: ArrayQueue<TapEvent>,
    audio_q: ArrayQueue<AudioBlock>,
    audio_seq: std::sync::atomic::AtomicU32,
    /// Set while at least one client is monitoring; lets the RT callback skip
    /// the whole audio path when nobody is listening.
    audio_wanted: std::sync::atomic::AtomicBool,
    /// Armed by `seq_record`; while true every channel message actually
    /// written to `midi_out` is copied into `record_q` (lock-free).
    record_on: std::sync::atomic::AtomicBool,
    /// Whether browser-queued `tx_synth` messages are included in recording.
    /// Client-capture takes skip them so the browser can record its own
    /// keyboard notes without duplicates while hardware routes still capture.
    record_synth: std::sync::atomic::AtomicBool,
    record_q: ArrayQueue<MidiPacket>,
    record_dropped: std::sync::atomic::AtomicU32,
    /// eventfd signaled by the RT callback when an audio block is queued.
    audio_event: c_int,
    /// eventfd signaled by the RT callback when a MIDI tap is queued.
    tap_event: c_int,
    /// Notified by JACK when ports are registered/unregistered or connected.
    port_changes: tokio::sync::Notify,
}

unsafe impl Sync for Shared {}
unsafe impl Send for Shared {}

pub struct JackBridge {
    client: *mut JackClient,
    shared: Arc<Shared>,
    pub name: String,
    /// libjack's client library is NOT safe for concurrent calls from several
    /// threads: requests and responses share one socket, so two overlapping
    /// `jack_get_ports` (or a connect during a query) corrupt the stream and
    /// wedge the whole server (all clients then hang).  Every non-realtime
    /// call goes through this lock.  The realtime callback never takes it.
    lock: std::sync::Mutex<()>,
}

pub struct PortInfo {
    pub name: String,
    pub is_input: bool,
    pub is_output: bool,
}

// libjack's client API is thread-safe for the calls we make (connect,
// get_ports, port registration) and the realtime callback touches nothing but
// the lock-free queues / atomics in `Shared`.
unsafe impl Send for JackBridge {}
unsafe impl Sync for JackBridge {}

impl JackBridge {
    /// Connect to the running JACK server and register our three MIDI ports.
    pub fn open(name: &str) -> Result<Arc<Self>, String> {
        let cname = CString::new(name).map_err(|e| e.to_string())?;
        let mut status: c_int = 0;
        let client = unsafe {
            jack_client_open(
                cname.as_ptr(),
                JACK_NULL_OPTION | JACK_NO_START_SERVER,
                &mut status,
            )
        };
        if client.is_null() {
            return Err(format!("jack_client_open failed (status 0x{status:x})"));
        }

        let midi_type = CString::new(JACK_DEFAULT_MIDI_TYPE).unwrap();
        let reg = |port_name: &str, flags: c_ulong| -> Result<*mut JackPort, String> {
            let pn = CString::new(port_name).unwrap();
            let p = unsafe {
                jack_port_register(client, pn.as_ptr(), midi_type.as_ptr(), flags, 0)
            };
            if p.is_null() {
                Err(format!("jack_port_register({port_name}) failed"))
            } else {
                Ok(p)
            }
        };

        let midi_out = reg("midi_out", JACK_PORT_IS_OUTPUT | JACK_PORT_IS_PHYSICAL)?;
        // Aliases are how zynthian names a device: uid = aliases[0],
        // friendly name = aliases[1].  The uid needs a '/' so zynautoconnect
        // derives a dev_id ("WebUI") and our ctrldev driver can bind to it.
        unsafe {
            for a in ["webui/WebUI", "WebUI"] {
                let c = CString::new(a).unwrap();
                jack_port_set_alias(midi_out, c.as_ptr());
            }
        }
        let dev_out = reg("dev_out", JACK_PORT_IS_OUTPUT)?;
        let mut taps = [ptr::null_mut::<JackPort>(); MAX_TAPS];
        for i in 0..MAX_TAPS {
            taps[i] = reg(&format!("in{}", i + 1), JACK_PORT_IS_INPUT)?;
        }

        // audio taps (master bus goes through system:playback_1/2)
        let audio_type = CString::new(JACK_DEFAULT_AUDIO_TYPE).unwrap();
        let reg_audio = |port_name: &str| -> Result<*mut JackPort, String> {
            let pn = CString::new(port_name).unwrap();
            let p = unsafe {
                jack_port_register(client, pn.as_ptr(), audio_type.as_ptr(), JACK_PORT_IS_INPUT, 0)
            };
            if p.is_null() {
                Err(format!("jack_port_register({port_name}) failed"))
            } else {
                Ok(p)
            }
        };
        let audio_l = reg_audio("audio_l")?;
        let audio_r = reg_audio("audio_r")?;

        let audio_event = unsafe { libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC) };
        if audio_event < 0 {
            return Err("eventfd(audio) failed".into());
        }
        let tap_event = unsafe { libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC) };
        if tap_event < 0 {
            unsafe { libc::close(audio_event) };
            return Err("eventfd(tap) failed".into());
        }

        let shared = Arc::new(Shared {
            midi_out,
            dev_out,
            taps,
            audio_l,
            audio_r,
            tx_synth: ArrayQueue::new(1024),
            tx_sysex: ArrayQueue::new(16),
            tx_dev_sysex: ArrayQueue::new(32),
            tx_dev: ArrayQueue::new(1024),
            transform: ArcSwap::from_pointee(TransformTable::default()),
            mpk: ArcSwap::from_pointee(MpkTransformTable::default()),
            routes: ArcSwap::from_pointee(RtRouteTable::default()),
            rx: ArrayQueue::new(1024),
            audio_q: ArrayQueue::new(64),
            audio_seq: std::sync::atomic::AtomicU32::new(0),
            audio_wanted: std::sync::atomic::AtomicBool::new(false),
            record_on: std::sync::atomic::AtomicBool::new(false),
            record_synth: std::sync::atomic::AtomicBool::new(true),
            record_q: ArrayQueue::new(2048),
            record_dropped: std::sync::atomic::AtomicU32::new(0),
            audio_event,
            tap_event,
            port_changes: tokio::sync::Notify::new(),
        });

        let rc = unsafe {
            jack_set_process_callback(
                client,
                process_callback,
                Arc::as_ptr(&shared) as *mut c_void,
            )
        };
        if rc != 0 {
            return Err("jack_set_process_callback failed".into());
        }
        let arg = Arc::as_ptr(&shared) as *mut c_void;
        unsafe {
            let _ = jack_set_port_registration_callback(client, port_registration_callback, arg);
            let _ = jack_set_port_connect_callback(client, port_connect_callback, arg);
        }
        if unsafe { jack_activate(client) } != 0 {
            return Err("jack_activate failed".into());
        }

        let bridge = Arc::new(JackBridge {
            client,
            shared,
            name: name.to_string(),
            lock: std::sync::Mutex::new(()),
        });
        Ok(bridge)
    }

    /// Our JACK client name (used to build port names like `webui:midi_out`).
    pub fn port_names(&self) -> (String, String, String) {
        (
            format!("{}:midi_out", self.name),
            format!("{}:dev_out", self.name),
            format!("{}:in1", self.name),
        )
    }

    /// Our audio port names (taps of the master bus).
    pub fn audio_port_names(&self) -> (String, String) {
        (
            format!("{}:audio_l", self.name),
            format!("{}:audio_r", self.name),
        )
    }

    /// Tap the master mix.
    ///
    /// NB: `system:playback_N` are *input* ports (audio flows into the card),
    /// so you cannot read them.  The mix is read where it is produced:
    /// `zynmixer_bus:output_00a/b` (zynmixer's master bus) -> our inputs.
    /// Returns true when both taps are (now) in place.
    pub fn ensure_audio_taps(&self) -> bool {
        let _guard = self.lock();
        let (l, r) = self.audio_port_names();
        let srcs = self.audio_sources();
        if srcs.len() < 2 {
            return false;
        }
        if !self.connections_inner(&l).contains(&srcs[0]) {
            self.disconnect_existing(&l);
            self.connect_inner(&srcs[0], &l);
        }
        if !self.connections_inner(&r).contains(&srcs[1]) {
            self.disconnect_existing(&r);
            self.connect_inner(&srcs[1], &r);
        }
        self.connections_inner(&l).contains(&srcs[0]) && self.connections_inner(&r).contains(&srcs[1])
    }

    fn disconnect_existing(&self, dst: &str) {
        // our ports only ever have the master bus inputs; drop stale ones
        for c in self.connections_inner(dst) {
            self.disconnect_inner(&c, dst);
        }
    }

    /// Master bus output ports, in L/R order.
    fn audio_sources(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .list_ports("zynmixer_bus:output_00")
            .into_iter()
            .collect();
        v.sort();
        v.truncate(2);
        v
    }

    /// Ports matching a name pattern (any type), direction-agnostic.
    fn list_ports(&self, pattern: &str) -> Vec<String> {
        let mut out = Vec::new();
        let pat = match CString::new(pattern) {
            Ok(p) => p,
            Err(_) => return out,
        };
        unsafe {
            let all = jack_get_ports(self.client, pat.as_ptr(), ptr::null(), 0);
            if all.is_null() {
                return out;
            }
            let mut p = all;
            while !(*p).is_null() {
                out.push(CStr::from_ptr(*p).to_string_lossy().into_owned());
                p = p.add(1);
            }
            jack_free(all as *mut c_void);
        }
        out
    }

    /// Publish a new realtime transform table (wait-free for the callback).
    pub fn set_transform(&self, table: TransformTable) {
        self.shared.transform.store(Arc::new(table));
    }

    /// Publish a new MPK mini play realtime transform table (wait-free).
    pub fn set_mpk_transform(&self, table: MpkTransformTable) {
        self.shared.mpk.store(Arc::new(table));
    }

    /// MPK generation owning a capture index (`MpkKind::None` when not MPK).
    pub fn mpk_kind(&self, capture: u8) -> MpkKind {
        self.shared.mpk.load().kind_of_capture(capture)
    }

    /// Publish the generic per-device route rules for the realtime callback.
    pub fn set_rt_routes(&self, table: RtRouteTable) {
        self.shared.routes.store(Arc::new(table));
    }

    /// Device family for a tapped event's capture index
    /// (`system:midi_capture_N`); `None` for non-Launchpad devices.
    pub fn device_kind(&self, capture: u8) -> DeviceKind {
        self.shared.transform.load().kind_of_capture(capture)
    }

    /// Tell the RT callback whether anyone is listening.
    pub fn set_audio_wanted(&self, on: bool) {
        self.shared
            .audio_wanted
            .store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// Pop one captured audio block.
    pub fn poll_audio(&self) -> Option<AudioBlock> {
        self.shared.audio_q.pop()
    }

    /// Duplicate the audio eventfd for an `AsyncFd` waiter in the server task.
    pub fn audio_event_dup(&self) -> Option<std::os::fd::OwnedFd> {
        dup_fd(self.shared.audio_event)
    }

    /// Duplicate the MIDI-tap eventfd for an `AsyncFd` waiter.
    pub fn tap_event_dup(&self) -> Option<std::os::fd::OwnedFd> {
        dup_fd(self.shared.tap_event)
    }

    /// Resolves when JACK reports a port registration or connection change.
    pub async fn port_change_notified(&self) {
        self.shared.port_changes.notified().await;
    }

    /// Arm or disarm the RT MIDI record capture.  Disarming (and arming)
    /// drains anything left from a previous take so a later take never sees
    /// stale events.
    pub fn set_recording(&self, on: bool) {
        self.set_recording_mode(on, true);
    }

    /// Like `set_recording`, with control over whether browser-queued synth
    /// messages (`tx_synth`) are captured. Hardware `midi_out` writes are
    /// always captured while `on` is true.
    pub fn set_recording_mode(&self, on: bool, include_synth: bool) {
        while self.shared.record_q.pop().is_some() {}
        self.shared
            .record_synth
            .store(include_synth, std::sync::atomic::Ordering::SeqCst);
        self.shared
            .record_on
            .store(on, std::sync::atomic::Ordering::SeqCst);
    }

    /// Pop one captured channel message written to `midi_out` while recording.
    pub fn poll_record(&self) -> Option<MidiPacket> {
        self.shared.record_q.pop()
    }

    /// Number of recorded packets dropped because the record queue was full.
    pub fn record_dropped(&self) -> u32 {
        self.shared
            .record_dropped
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn send_synth(&self, bytes: &[u8]) -> bool {
        match MidiPacket::new(bytes) {
            Some(p) => self.shared.tx_synth.push(p).is_ok(),
            None => false,
        }
    }

    pub fn send_dev(&self, bytes: &[u8]) -> bool {
        match MidiPacket::new(bytes) {
            Some(p) => self.shared.tx_dev.push(p).is_ok(),
            None => false,
        }
    }

    /// Send a control command to the Zynthian ctrldev driver as SysEx.
    ///
    /// Wire format: F0 7D 'B' <base64(json)> F7
    /// (0x7D = non-commercial manufacturer id; base64 keeps it 7-bit clean so
    /// non-ASCII preset names survive).
    pub fn send_ctrl(&self, json: &str) -> bool {
        let mut msg = Vec::with_capacity(16 + json.len() * 2);
        msg.push(0xF0);
        msg.push(0x7D);
        msg.push(b'B');
        base64_encode(json.as_bytes(), &mut msg);
        msg.push(0xF7);
        if msg.len() > SYSEX_PACKET {
            return false;
        }
        let mut pkt = SysExPacket {
            len: msg.len() as u16,
            data: [0; SYSEX_PACKET],
        };
        pkt.data[..msg.len()].copy_from_slice(&msg);
        self.shared.tx_sysex.push(pkt).is_ok()
    }

    /// Send a long SysEx message to the hardware device port (LED surface,
    /// programmer/live mode switch, text scroll, …).
    pub fn send_dev_sysex(&self, bytes: &[u8]) -> bool {
        if bytes.len() < 2 || bytes.len() > SYSEX_PACKET {
            return false;
        }
        let mut pkt = SysExPacket {
            len: bytes.len() as u16,
            data: [0; SYSEX_PACKET],
        };
        pkt.data[..bytes.len()].copy_from_slice(bytes);
        self.shared.tx_dev_sysex.push(pkt).is_ok()
    }

    /// Pop one tapped hardware MIDI event (with its capture index).
    pub fn poll_tap(&self) -> Option<TapEvent> {
        self.shared.rx.pop()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn connect(&self, src: &str, dst: &str) -> bool {
        let _guard = self.lock();
        self.connect_inner(src, dst)
    }

    fn connect_inner(&self, src: &str, dst: &str) -> bool {
        let s = CString::new(src).unwrap();
        let d = CString::new(dst).unwrap();
        unsafe { jack_connect(self.client, s.as_ptr(), d.as_ptr()) == 0 }
    }

    pub fn disconnect(&self, src: &str, dst: &str) -> bool {
        let _guard = self.lock();
        self.disconnect_inner(src, dst)
    }

    fn disconnect_inner(&self, src: &str, dst: &str) -> bool {
        let s = CString::new(src).unwrap();
        let d = CString::new(dst).unwrap();
        unsafe { jack_disconnect(self.client, s.as_ptr(), d.as_ptr()) == 0 }
    }

    /// Up to two JACK port aliases (e.g. ALSA rawmidi's hardware path plus
    /// card/product name: `USB:1.1.4/LPK25 IN 1`, `LPK25`).  This is the only
    /// reliable way to match a capture port index to a physical device: the
    /// `amidi -l` order does not always correspond to JACK's capture numbering.
    pub fn port_aliases(&self, port_name: &str) -> Vec<String> {
        let _guard = self.lock();
        let mut out = Vec::new();
        let cname = match CString::new(port_name) {
            Ok(c) => c,
            Err(_) => return out,
        };
        unsafe {
            let port = jack_port_by_name(self.client, cname.as_ptr());
            if port.is_null() {
                return out;
            }
            let size = jack_port_name_size().max(1) as usize + 1;
            let mut buf0 = vec![0u8; size];
            let mut buf1 = vec![0u8; size];
            let mut ptrs: [*mut c_char; 2] = [
                buf0.as_mut_ptr() as *mut c_char,
                buf1.as_mut_ptr() as *mut c_char,
            ];
            let n = jack_port_get_aliases(port, ptrs.as_mut_ptr()).clamp(0, 2) as usize;
            let bufs = [&buf0, &buf1];
            for buf in bufs.iter().take(n) {
                let s = CStr::from_ptr(buf.as_ptr() as *const c_char)
                    .to_string_lossy()
                    .trim()
                    .to_string();
                if !s.is_empty() {
                    out.push(s);
                }
            }
        }
        out
    }

    /// All MIDI ports known to the server, with direction flags.
    pub fn list_midi_ports(&self) -> Vec<PortInfo> {
        let _guard = self.lock();
        self.list_midi_ports_inner()
    }

    fn list_midi_ports_inner(&self) -> Vec<PortInfo> {
        let mt = CString::new(JACK_DEFAULT_MIDI_TYPE).unwrap();
        let mut out = Vec::new();
        unsafe {
            let all = jack_get_ports(self.client, ptr::null(), mt.as_ptr(), 0);
            if all.is_null() {
                return out;
            }
            let mut p = all;
            while !(*p).is_null() {
                let name = CStr::from_ptr(*p).to_string_lossy().into_owned();
                let cname = CString::new(name.as_str()).unwrap();
                let port = jack_port_by_name(self.client, cname.as_ptr());
                let flags = if port.is_null() { 0 } else { jack_port_flags(port) };
                out.push(PortInfo {
                    name,
                    is_input: flags as c_ulong & JACK_PORT_IS_INPUT != 0,
                    is_output: flags as c_ulong & JACK_PORT_IS_OUTPUT != 0,
                });
                p = p.add(1);
            }
            jack_free(all as *mut c_void);
        }
        out
    }

    /// Our tap port names (`webui:in1` .. `webui:in8`), one per capture index.
    pub fn tap_port_names(&self) -> Vec<String> {
        (1..=MAX_TAPS).map(|i| format!("{}:in{i}", self.name)).collect()
    }

    /// Existing connections of any MIDI port, by full name.
    pub fn connections(&self, port_name: &str) -> Vec<String> {
        let _guard = self.lock();
        self.connections_inner(port_name)
    }

    fn connections_inner(&self, port_name: &str) -> Vec<String> {
        let mut out = Vec::new();
        let cn = CString::new(port_name).unwrap();
        unsafe {
            let port = jack_port_by_name(self.client, cn.as_ptr());
            if port.is_null() {
                return out;
            }
            let conns = jack_port_get_all_connections(self.client, port);
            if conns.is_null() {
                return out;
            }
            let mut p = conns;
            while !(*p).is_null() {
                out.push(CStr::from_ptr(*p).to_string_lossy().into_owned());
                p = p.add(1);
            }
            jack_free(conns as *mut c_void);
        }
        out
    }
}

impl Drop for JackBridge {
    fn drop(&mut self) {
        unsafe {
            jack_deactivate(self.client);
            jack_client_close(self.client);
        }
    }
}

/// True for a channel-voice MIDI message (note/CC/etc.), false for SysEx and
/// other system messages: only channel messages are recorded.
fn is_channel_midi(pkt: &MidiPacket) -> bool {
    pkt.len > 0 && pkt.data[0] >= 0x80 && pkt.data[0] < 0xF0
}

/// Push a copy into the lock-free record queue; full means the async
/// recorder fell behind, which is never a reason to block the RT thread.
fn dup_fd(fd: c_int) -> Option<std::os::fd::OwnedFd> {
    if fd < 0 {
        return None;
    }
    let dup = unsafe { libc::dup(fd) };
    if dup < 0 {
        return None;
    }
    Some(unsafe { <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(dup) })
}

/// Wake the async eventfd waiter without blocking the realtime callback.
unsafe fn signal_eventfd(fd: c_int) {
    if fd >= 0 {
        let one: u64 = 1;
        let _ = unsafe { libc::write(fd, (&one as *const u64).cast(), 8) };
    }
}

extern "C" fn port_registration_callback(_port: c_uint, _registered: c_int, arg: *mut c_void) {
    if arg.is_null() {
        return;
    }
    let shared = unsafe { &*(arg as *const Shared) };
    shared.port_changes.notify_one();
}

extern "C" fn port_connect_callback(
    _src: c_uint,
    _dst: c_uint,
    _connected: c_int,
    arg: *mut c_void,
) {
    if arg.is_null() {
        return;
    }
    let shared = unsafe { &*(arg as *const Shared) };
    shared.port_changes.notify_one();
}

fn push_record(shared: &Shared, pkt: MidiPacket) {
    if shared.record_q.push(pkt).is_err() {
        shared
            .record_dropped
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

extern "C" fn process_callback(nframes: c_uint, arg: *mut c_void) -> c_int {
    let shared = unsafe { &*(arg as *const Shared) };

    // --- outgoing: chrome events -> synth / devices -----------------------
    let recording = shared
        .record_on
        .load(std::sync::atomic::Ordering::Relaxed);
    let record_synth = recording
        && shared
            .record_synth
            .load(std::sync::atomic::Ordering::Relaxed);
    unsafe {
        let buf = jack_port_get_buffer(shared.midi_out, nframes);
        jack_midi_clear_buffer(buf);
        while let Some(pkt) = shared.tx_sysex.pop() {
            jack_midi_event_write(buf, 0, pkt.data.as_ptr(), pkt.len as usize);
        }
        let mut written = 0u32;
        while written < 256 {
            match shared.tx_synth.pop() {
                Some(pkt) => {
                    if jack_midi_event_write(buf, 0, pkt.data.as_ptr(), pkt.len as usize) == 0
                        && record_synth
                        && is_channel_midi(&pkt)
                    {
                        push_record(shared, pkt);
                    }
                    written += 1;
                }
                None => break,
            }
        }

        let dbuf = jack_port_get_buffer(shared.dev_out, nframes);
        jack_midi_clear_buffer(dbuf);
        let mut written = 0u32;
        while written < 64 {
            match shared.tx_dev_sysex.pop() {
                Some(pkt) => {
                    jack_midi_event_write(dbuf, 0, pkt.data.as_ptr(), pkt.len as usize);
                    written += 1;
                }
                None => break,
            }
        }
        while written < 256 {
            match shared.tx_dev.pop() {
                Some(pkt) => {
                    jack_midi_event_write(dbuf, 0, pkt.data.as_ptr(), pkt.len as usize);
                    written += 1;
                }
                None => break,
            }
        }
    }

    // --- incoming audio: master bus tap -> async side ----------------------
    if shared
        .audio_wanted
        .load(std::sync::atomic::Ordering::Relaxed)
    {
        let n = (nframes as usize).min(AUDIO_BLOCK);
        unsafe {
            let lb = jack_port_get_buffer(shared.audio_l, nframes) as *const f32;
            let rb = jack_port_get_buffer(shared.audio_r, nframes) as *const f32;
            let mut blk = AudioBlock {
                seq: shared
                    .audio_seq
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                frames: n as u16,
                data: [0; AUDIO_BLOCK * 2],
            };
            for i in 0..n {
                let l = *lb.add(i);
                let r = *rb.add(i);
                blk.data[2 * i] = (l.clamp(-1.0, 1.0) * 32767.0) as i16;
                blk.data[2 * i + 1] = (r.clamp(-1.0, 1.0) * 32767.0) as i16;
            }
            // If the queue is full a slow consumer loses a block: better than
            // blocking the realtime thread.
            if shared.audio_q.push(blk).is_ok() {
                signal_eventfd(shared.audio_event);
            }
        }
    }

    // --- incoming: tapped hardware MIDI (per device) ------------------------
    // Launchpad pad notes in Notes mode are mapped for the armed deck and
    // written straight into `midi_out` at the tap event's frame offset (same
    // cycle, zero added period); owned MPK mini play captures are split
    // (keys/controls vs pads) and rewritten onto their target decks the same
    // way.  Every tap is also mirrored to the async queue for the Launchpad /
    // MPK state machines (capture/knob actions) and the browser's input
    // visualisation.  The async side never re-emits a Launchpad or MPK event.
    let table = shared.transform.load();
    let mpk = shared.mpk.load();
    let routes = shared.routes.load();
    let mut rt_out: [([u8; 3], u8, u32); 32] = [([0; 3], 0, 0); 32];
    let mut rt_count = 0usize;
    unsafe {
        for (di, port) in shared.taps.iter().enumerate() {
            if port.is_null() || (*port).is_null() {
                continue;
            }
            // Unassigned tap slot: ignore anything wired here (stale graph
            // while a hotplug is being re-wired).  Events are tagged with the
            // capture index, not the slot, because the two differ after a
            // Launchpad replug (capture indices grow, tap slots stay 1..8).
            let capture = table.capture[di];
            if capture == 0 {
                continue;
            }
            let tap = (di + 1) as u8;
            let buf = jack_port_get_buffer(*port, nframes);
            if buf.is_null() {
                continue;
            }
            let count = jack_midi_get_event_count(buf);
            for i in 0..count {
                let mut ev = JackMidiEvent {
                    time: 0,
                    size: 0,
                    buffer: ptr::null_mut(),
                };
                if jack_midi_event_get(&mut ev, buf, i) == 0 && ev.size > 0 && ev.size <= MIDI_PACKET {
                    let slice = std::slice::from_raw_parts(ev.buffer, ev.size);
                    if let Some(pkt) = MidiPacket::new(slice) {
                        if mpk.kind_of_capture(capture) != MpkKind::None {
                            let mut out = [0u8; 3];
                            if let Some(len) = mpk.transform(capture, pkt.as_slice(), &mut out) {
                                if rt_count < rt_out.len() {
                                    rt_out[rt_count] = (out, len, ev.time);
                                    rt_count += 1;
                                }
                            }
                        } else if let Some(note) = table.rt_note(tap, pkt.as_slice()) {
                            if rt_count < rt_out.len() {
                                rt_out[rt_count] = (note, 3, ev.time);
                                rt_count += 1;
                            }
                        } else if table.kind_of_capture(capture) == DeviceKind::None {
                            let mut zone_out = [([0u8; 3], 0u8); MAX_ZONES];
                            let n = routes.transform_all(capture, pkt.as_slice(), &mut zone_out);
                            for item in zone_out.iter().take(n) {
                                if rt_count >= rt_out.len() {
                                    break;
                                }
                                rt_out[rt_count] = (item.0, item.1, ev.time);
                                rt_count += 1;
                            }
                        }
                        if shared.rx.push(TapEvent { dev: capture, pkt }).is_ok() {
                            signal_eventfd(shared.tap_event);
                        }
                    }
                }
            }
        }
        if rt_count > 0 {
            // Queue events were written at frame 0 above; keep the port's
            // event list in ascending frame order (insertion sort, no alloc).
            for i in 1..rt_count {
                let mut j = i;
                while j > 0 && rt_out[j - 1].2 > rt_out[j].2 {
                    rt_out.swap(j - 1, j);
                    j -= 1;
                }
            }
            let buf = jack_port_get_buffer(shared.midi_out, nframes);
            if !buf.is_null() {
                for (note, len, time) in &rt_out[..rt_count] {
                    // jack_midi_event_write appends (never overwrites earlier
                    // events) and fails when the port buffer is full: stop.
                    if jack_midi_event_write(buf, *time, note.as_ptr(), *len as usize) != 0 {
                        break;
                    }
                    if recording {
                        if let Some(pkt) = MidiPacket::new(&note[..*len as usize]) {
                            if is_channel_midi(&pkt) {
                                push_record(shared, pkt);
                            }
                        }
                    }
                }
            }
        }
    }

    0
}

/// Tiny base64 encoder (standard alphabet, padded) - avoids a dependency.
pub fn base64_encode(input: &[u8], out: &mut Vec<u8>) {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | input[i + 2] as u32;
        out.push(T[(n >> 18) as usize & 63]);
        out.push(T[(n >> 12) as usize & 63]);
        out.push(T[(n >> 6) as usize & 63]);
        out.push(T[n as usize & 63]);
        i += 3;
    }
    match input.len() - i {
        1 => {
            let n = (input[i] as u32) << 16;
            out.push(T[(n >> 18) as usize & 63]);
            out.push(T[(n >> 12) as usize & 63]);
            out.push(b'=');
            out.push(b'=');
        }
        2 => {
            let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
            out.push(T[(n >> 18) as usize & 63]);
            out.push(T[(n >> 12) as usize & 63]);
            out.push(T[(n >> 6) as usize & 63]);
            out.push(b'=');
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(active: bool, chan: u8) -> TransformTable {
        let mut t = TransformTable {
            active,
            chan,
            ..TransformTable::default()
        };
        t.kind[3] = DeviceKind::LaunchpadX; // tap 4 = LPX MIDI port
        t.capture[3] = 11;
        t.kind[4] = DeviceKind::LaunchpadMk1; // tap 5 = original Launchpad
        t.capture[4] = 12;
        t.map_x[25] = 89;
        t.map_x[18] = 72;
        t.map_mk1[0x70] = 60;
        t
    }

    #[test]
    fn maps_launchpad_x_note_on_and_off_to_the_armed_channel() {
        let t = table(true, 1);
        // Note On keeps velocity, channel = armed deck chan
        assert_eq!(t.rt_note(4, &[0x90, 25, 100]), Some([0x91, 89, 100]));
        // velocity-0 Note On is a Note Off
        assert_eq!(t.rt_note(4, &[0x90, 25, 0]), Some([0x81, 89, 0]));
        // explicit Note Off
        assert_eq!(t.rt_note(4, &[0x80, 25, 64]), Some([0x81, 89, 0]));
    }

    #[test]
    fn selects_the_map_by_device_generation_and_ignores_non_pads() {
        let t = table(true, 0);
        // dev 5 is an original Launchpad: its map is used, not the X one
        assert_eq!(t.rt_note(5, &[0x90, 0x70, 40]), Some([0x90, 60, 40]));
        assert_eq!(t.rt_note(4, &[0x90, 0x70, 40]), None);
        // unmapped pad / control change / unknown device
        assert_eq!(t.rt_note(4, &[0x90, 11, 100]), None);
        assert_eq!(t.rt_note(4, &[0xB0, 25, 127]), None);
        assert_eq!(t.rt_note(1, &[0x90, 25, 100]), None);
        assert_eq!(t.rt_note(0, &[0x90, 25, 100]), None);
    }

    #[test]
    fn inactive_table_leaves_taps_to_the_async_path() {
        let t = table(false, 1);
        assert_eq!(t.rt_note(4, &[0x90, 25, 100]), None);
    }

    #[test]
    fn tap_slots_map_to_capture_indices_independently_of_numbering() {
        let t = table(true, 0);
        assert_eq!(t.capture_of_tap(4), 11);
        assert_eq!(t.capture_of_tap(5), 12);
        assert_eq!(t.capture_of_tap(1), 0);
        assert_eq!(t.kind_of_capture(11), DeviceKind::LaunchpadX);
        assert_eq!(t.kind_of_capture(12), DeviceKind::LaunchpadMk1);
        assert_eq!(t.kind_of_capture(4), DeviceKind::None);
        assert_eq!(t.kind_of_capture(0), DeviceKind::None);
        // An unmapped tap (no capture assigned) never transforms notes.
        let mut empty = TransformTable { active: true, ..TransformTable::default() };
        empty.kind[0] = DeviceKind::LaunchpadX;
        empty.map_x[25] = 89;
        assert_eq!(empty.rt_note(1, &[0x90, 25, 100]), None);
    }
}


#[cfg(test)]
mod mpk_transform_tests {
    use super::*;

    fn table() -> MpkTransformTable {
        let mut t = MpkTransformTable {
            keys_chan: 2,
            pads_chan: 9,
            ..MpkTransformTable::default()
        };
        t.kind[3] = MpkKind::Gen1;
        t.capture[3] = 13;
        t.consume_cc[48] = true;
        t
    }

    #[test]
    fn mpk_rewrites_keys_and_pads_onto_their_target_channels() {
        let t = table();
        let mut out = [0u8; 3];
        // Keys/controls (channel 1 / wire 0) -> keys_chan.
        assert_eq!(t.transform(13, &[0x90, 60, 100], &mut out), Some(3));
        assert_eq!(out, [0x92, 60, 100]);
        // Pads (any non-zero channel) -> pads_chan.
        assert_eq!(t.transform(13, &[0x99, 36, 90], &mut out), Some(3));
        assert_eq!(out, [0x99, 36, 90]);
        assert_eq!(t.transform(13, &[0x83, 40, 0], &mut out), Some(3));
        assert_eq!(out, [0x89, 40, 0]);
        // Pitch bend / aftertouch follow the same split.
        assert_eq!(t.transform(13, &[0xE0, 0, 64], &mut out), Some(3));
        assert_eq!(out, [0xE2, 0, 64]);
        assert_eq!(t.transform(13, &[0xD9, 70], &mut out), Some(2));
        assert_eq!(out[..2], [0xD9, 70]);
    }

    #[test]
    fn mpk_normalizes_note_on_velocity_zero_and_two_byte_messages() {
        let t = table();
        let mut out = [0u8; 3];
        assert_eq!(t.transform(13, &[0x90, 60, 0], &mut out), Some(3));
        assert_eq!(out, [0x82, 60, 0]);
        // Program change (2-byte) is rewritten and returns length 2.
        assert_eq!(t.transform(13, &[0xC0, 5], &mut out), Some(2));
        assert_eq!(out[..2], [0xC2, 5]);
        // Too-short messages are dropped.
        assert_eq!(t.transform(13, &[0x90, 60], &mut out), None);
        assert_eq!(t.transform(13, &[0xC0], &mut out), None);
    }

    #[test]
    fn mpk_consumes_mapped_ccs_and_passes_unmapped_ones_through() {
        let t = table();
        let mut out = [0u8; 3];
        // Mapped knob CC on the keys channel is consumed by the MPK task.
        assert_eq!(t.transform(13, &[0xB0, 48, 77], &mut out), None);
        // Unmapped CC on the keys channel passes through to keys_chan.
        assert_eq!(t.transform(13, &[0xB0, 7, 100], &mut out), Some(3));
        assert_eq!(out, [0xB2, 7, 100]);
        // The same CC on a pad channel is not consumed and goes to pads_chan.
        assert_eq!(t.transform(13, &[0xB9, 48, 77], &mut out), Some(3));
        assert_eq!(out, [0xB9, 48, 77]);
    }

    #[test]
    fn mpk_drops_non_channel_messages_and_ignores_unowned_captures() {
        let t = table();
        let mut out = [0u8; 3];
        // SysEx, clock and realtime are dropped while the MPK is owned.
        assert_eq!(t.transform(13, &[0xF0, 0x7E, 0xF7], &mut out), None);
        assert_eq!(t.transform(13, &[0xF8], &mut out), None);
        assert_eq!(t.transform(13, &[0xF2, 0, 0], &mut out), None);
        // Status below 0x80 and empty packets are dropped.
        assert_eq!(t.transform(13, &[0x40, 60, 100], &mut out), None);
        assert_eq!(t.transform(13, &[], &mut out), None);
        // Unowned capture / unassigned slot / capture 0.
        assert_eq!(t.transform(12, &[0x90, 60, 100], &mut out), None);
        assert_eq!(t.transform(0, &[0x90, 60, 100], &mut out), None);
        // A capture slot with no MPK kind never transforms.
        let mut empty = MpkTransformTable::default();
        empty.capture[0] = 5;
        assert_eq!(empty.kind_of_capture(5), MpkKind::None);
        assert_eq!(empty.transform(5, &[0x90, 60, 100], &mut out), None);
        assert_eq!(t.kind_of_capture(13), MpkKind::Gen1);
        assert_eq!(t.kind_of_capture(0), MpkKind::None);
    }
}

#[cfg(test)]
mod route_tests {
    use super::*;

    #[test]
    fn rt_route_rewrites_channel_and_respects_note_range() {
        let mut table = RtRouteTable::default();
        table.set(3, 0, 48, 60);
        assert_eq!(table.transform(3, &[0x90, 60, 100]), Some(([0x90, 60, 100], 3)));
        assert_eq!(table.transform(3, &[0x91, 59, 0]), Some(([0x80, 59, 0], 3)));
        assert_eq!(table.transform(3, &[0x90, 61, 100]), None);
        assert_eq!(table.transform(3, &[0x91, 61, 0]), None);
        assert_eq!(table.transform(3, &[0x80, 48, 0]), Some(([0x80, 48, 0], 3)));
        assert_eq!(table.transform(3, &[0x90, 47, 100]), None);
        assert_eq!(table.transform(3, &[0xB0, 7, 100]), Some(([0xB0, 7, 100], 3)));
        assert_eq!(table.transform(3, &[0xC0, 5]), Some(([0xC0, 5, 0], 2)));
        assert_eq!(table.transform(2, &[0x90, 60, 100]), None);
        assert_eq!(table.transform(3, &[0xF0, 1, 2]), None);
    }

    #[test]
    fn zones_split_note_ranges_across_channels() {
        let mut table = RtRouteTable::default();
        assert!(table.add(3, 0, 0, 63));
        assert!(table.add(3, 1, 64, 127));
        let mut out = [([0u8; 3], 0u8); MAX_ZONES];
        assert_eq!(table.transform_all(3, &[0x90, 40, 100], &mut out), 1);
        assert_eq!(out[0], ([0x90, 40, 100], 3));
        assert_eq!(table.transform_all(3, &[0x90, 90, 100], &mut out), 1);
        assert_eq!(out[0], ([0x91, 90, 100], 3));
        // Velocity-0 Note-On is normalized to Note-Off in the split zone.
        assert_eq!(table.transform_all(3, &[0x91, 90, 0], &mut out), 1);
        assert_eq!(out[0], ([0x81, 90, 0], 3));
        // 2-byte program change still goes out once on the first zone's channel.
        assert_eq!(table.transform_all(3, &[0xC2, 5], &mut out), 1);
        assert_eq!(out[0], ([0xC0, 5, 0], 2));
    }

    #[test]
    fn overlapping_layers_emit_one_output_per_matching_zone() {
        let mut table = RtRouteTable::default();
        assert!(table.add(3, 1, 0, 127));
        assert!(table.add(3, 2, 48, 72));
        let mut out = [([0u8; 3], 0u8); MAX_ZONES];
        let n = table.transform_all(3, &[0x90, 60, 100], &mut out);
        assert_eq!(n, 2);
        assert_eq!(out[0], ([0x91, 60, 100], 3));
        assert_eq!(out[1], ([0x92, 60, 100], 3));
        // Outside the layer's range only the full-range zone matches.
        let n = table.transform_all(3, &[0x90, 20, 100], &mut out);
        assert_eq!(n, 1);
        assert_eq!(out[0], ([0x91, 20, 100], 3));
        // First matching output is what the legacy single-rule API returns.
        assert_eq!(table.transform(3, &[0x90, 60, 100]), Some(([0x91, 60, 100], 3)));
    }

    #[test]
    fn non_note_messages_emit_once_using_the_first_zone_channel() {
        let mut table = RtRouteTable::default();
        assert!(table.add(3, 4, 0, 63));
        assert!(table.add(3, 9, 64, 127));
        let mut out = [([0u8; 3], 0u8); MAX_ZONES];
        assert_eq!(table.transform_all(3, &[0xB0, 7, 100], &mut out), 1);
        assert_eq!(out[0], ([0xB4, 7, 100], 3));
        assert_eq!(table.transform_all(3, &[0xE0, 0, 64], &mut out), 1);
        assert_eq!(out[0], ([0xE4, 0, 64], 3));
    }

    #[test]
    fn no_zone_capture_is_inert_and_zone_count_is_capped() {
        let mut table = RtRouteTable::default();
        let mut out = [([0u8; 3], 0u8); MAX_ZONES];
        assert_eq!(table.transform_all(5, &[0x90, 60, 100], &mut out), 0);
        assert_eq!(table.transform(5, &[0x90, 60, 100]), None);
        for i in 0..MAX_ZONES {
            assert!(table.add(7, i as u8, 0, 127));
        }
        assert!(!table.add(7, 8, 0, 127));
        assert_eq!(table.transform_all(7, &[0x90, 60, 100], &mut out), MAX_ZONES);
        assert_eq!(out[0].0[0], 0x90);
        assert_eq!(out[MAX_ZONES - 1].0[0], 0x97);
    }
}
