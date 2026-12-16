// SPDX-License-Identifier: GPL-3.0-or-later
//
// Copyright (C) 2026 the zynthian-webui contributors
//
// Raw bindings to Zynthian's `libzynseq.so` (box: `zynlibs/zynseq/`) and the
// few libjack calls needed to verify that `init()` really registered the
// engine's JACK client.
//
// The declarations below are copied from the box's `zynseq.h` (and `pattern.h`
// for `StepEvent`), for exactly the C functions the native UI reaches through
// `libseq.<name>` -- both `zynlibs/zynseq/zynseq.py` and the direct calls in
// `zyngui/` / `zyngine/` -- see `USED_FNS`.  Do not invent prototypes here: a
// wrong signature is a silent memory corruption in C++, so re-check the header.
//
// Every call into libzynseq must go through `call()`: the library keeps global
// C++ state (pattern, scene, transport, JACK client) that Python's GIL used to
// serialise.  `call()` is the GIL replacement: one process-wide mutex.

use std::ffi::{c_char, c_void};
use std::sync::Mutex;

/// `StepEvent` from `pattern.h`: `#pragma pack(1)`, 30 bytes.  Mirrors the
/// `event_data` ctypes structure in `zynseq.py` field for field; the unit test
/// at the bottom pins both the size and the offsets.
#[repr(C, packed(1))]
#[derive(Clone, Copy)]
pub struct StepEvent {
    pub position: u32,
    pub offset: f32,
    pub duration: f32,
    pub command: u8,
    pub val1_start: u8,
    pub val2_start: u8,
    pub val1_end: u8,
    pub val2_end: u8,
    pub stut_speed: u8,
    pub stut_velfx: u8,
    pub stut_ramp: u8,
    pub play_freq: u8,
    pub stut_freq: u8,
    pub play_chance: f32,
    pub stut_chance: f32,
}

pub const STEP_EVENT_SIZE: usize = std::mem::size_of::<StepEvent>();

impl StepEvent {
    pub fn zeroed() -> Self {
        // All-zero is a valid StepEvent apart from duration/vel2end, which
        // `get*` overwrite anyway.
        unsafe { std::mem::zeroed() }
    }

    pub fn from_bytes(b: &[u8]) -> Option<Self> {
        if b.len() != STEP_EVENT_SIZE {
            return None;
        }
        let mut ev = StepEvent::zeroed();
        unsafe {
            std::ptr::copy_nonoverlapping(
                b.as_ptr(),
                &mut ev as *mut StepEvent as *mut u8,
                STEP_EVENT_SIZE,
            );
        }
        Some(ev)
    }

    pub fn to_bytes(&self) -> [u8; STEP_EVENT_SIZE] {
        let mut out = [0u8; STEP_EVENT_SIZE];
        unsafe {
            std::ptr::copy_nonoverlapping(
                self as *const StepEvent as *const u8,
                out.as_mut_ptr(),
                STEP_EVENT_SIZE,
            );
        }
        out
    }
}

/// The one lock around libzynseq (C++ globals).  Never call into libzynseq
/// while already holding it: `call()` does not recurse.
static LIB_LOCK: Mutex<()> = Mutex::new(());

/// Run `f` (which must only touch libzynseq / libjack state) under the global
/// engine lock.  A panic inside `f` poisons the lock; the next caller carries
/// on with the poisoned guard because the engine state is still the only one
/// we have.
pub fn call<T>(f: impl FnOnce() -> T) -> T {
    let _guard = LIB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

/// Copy a NUL-terminated C string into bytes.  `None` when the pointer is
/// NULL (`convertPattern` returns NULL for an unreadable file).
///
/// Caller must hold the engine lock and, for the buffers libzynseq returns
/// (`getState`, `convertPattern`, `convertToJson`), call `freeState()` after
/// this copy.
pub unsafe fn cstr_bytes(p: *const c_char) -> Option<Vec<u8>> {
    if p.is_null() {
        return None;
    }
    let mut out = Vec::new();
    unsafe {
        let mut q = p as *const u8;
        while *q != 0 {
            out.push(*q);
            q = q.add(1);
        }
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// libzynseq -- used surface (see USED_FNS)
// ---------------------------------------------------------------------------

#[link(name = "zynseq")]
unsafe extern "C" {
    // library management
    pub fn init(name: *mut c_char);
    pub fn getPPQN() -> u32;
    pub fn reset();
    pub fn convertToJson(filename: *const c_char) -> *const c_char;
    pub fn getState() -> *const c_char;
    pub fn freeState();
    pub fn setPattern(id: u32, patn_state: *const c_char);
    pub fn setState(state: *const c_char) -> bool;
    pub fn convertPattern(filename: *const c_char) -> *const c_char;

    // pattern / event access
    pub fn getPattern(scene: u8, phrase: u8, sequence: u8, track: u32, position: u32) -> u32;
    pub fn getPatternAt(scene: u8, phrase: u8, sequence: u8, track: u32, position: u32) -> u32;
    pub fn selectPattern(pattern: u32);
    pub fn pastePatternBuffer(
        pattern: u32,
        dstep: i32,
        doffset: f32,
        dnote: i8,
        truncate: bool,
    );
    pub fn copyPatternBuffer(
        pattern: u32,
        step1: u32,
        step2: u32,
        note1: u8,
        note2: u8,
        cut: bool,
    ) -> u32;
    pub fn getPatternSelectionKeys(
        pattern: u32,
        ev_keys: *mut u32,
        limit: u32,
        step1: u32,
        step2: u32,
        note1: u8,
        note2: u8,
    ) -> u32;
    pub fn addNote(step: u32, note: u8, velocity: u8, duration: f32, offset: f32) -> bool;
    pub fn getEventDataAt(index: u32, data: *mut StepEvent) -> i32;
    pub fn getBufferEventDataAt(index: u32, data: *mut StepEvent) -> i32;
    pub fn getNoteData(step: u32, note: u8, data: *mut StepEvent, cp_buffer: bool) -> i32;
    pub fn setNoteData(step: u32, note: u8, data: *mut StepEvent) -> i32;
    pub fn getNoteOffset(step: u32, note: u8) -> f32;
    pub fn setNoteOffset(step: u32, note: u8, offset: f32);
    pub fn addControl(
        step: u32,
        control: u8,
        value_start: u8,
        value_end: u8,
        duration: f32,
        offset: f32,
    ) -> bool;
    pub fn getControlDuration(step: u32, control: u8) -> f32;
    pub fn getControlOffset(step: u32, control: u8) -> f32;
    pub fn setControlOffset(step: u32, control: u8, offset: f32);
    pub fn getNotePlayChance(step: u32, note: u8) -> f32;
    pub fn setNotePlayChance(step: u32, note: u8, chance: f32);
    pub fn getNoteStutterChance(step: u32, note: u8) -> f32;
    pub fn setNoteStutterChance(step: u32, note: u8, chance: f32);
    pub fn changeVelocityAll(value: i32);
    pub fn changeVelocityList(value: f32, ev_key_list: *mut u32, n: u32);
    pub fn changeDurationAll(value: f32);
    pub fn changeDurationList(value: f32, ev_key_list: *mut u32, n: u32);

    // pattern / note expression
    pub fn getSwingDiv() -> u32;
    pub fn setSwingDiv(div: u32);
    pub fn getSwingAmount() -> f32;
    pub fn setSwingAmount(amount: f32);
    pub fn getHumanTime() -> f32;
    pub fn setHumanTime(amount: f32);
    pub fn getHumanVelo() -> f32;
    pub fn setHumanVelo(amount: f32);
    pub fn getPlayChance() -> f32;
    pub fn setPlayChance(chance: f32);
    pub fn isPatternEmpty(pattern: u32) -> bool;
    pub fn getNoteDuration(step: u32, note: u8) -> f32;

    // scenes / sequences
    pub fn addPattern(
        scene: u8,
        phrase: u8,
        sequence: u8,
        track: u32,
        position: u32,
        pattern: u32,
        force: bool,
    ) -> bool;
    pub fn removePattern(scene: u8, phrase: u8, sequence: u8, track: u32, position: u32);
    pub fn setChannel(scene: u8, phrase: u8, sequence: u8, track: u32, channel: u8);
    pub fn setSequenceMode(scene: u8, phrase: u8, sequence: u8, mode: u8);
    pub fn getStateChange(states: *mut u32, size: u32) -> u32;
    pub fn getProgress() -> *mut f32;
    pub fn getBeat() -> u32;
    pub fn setSequenceRepeat(scene: u8, phrase: u8, sequence: u8, repeat: u8);
    pub fn getPlayingSequences() -> usize;
    pub fn setSequenceGroup(scene: u8, phrase: u8, sequence: u8, group: u8);
    pub fn addTempoEvent(
        scene: u8,
        phrase: u8,
        sequence: u8,
        tempo: f32,
        bar: u16,
        tick: u16,
    );
    pub fn getTempoAt(scene: u8, phrase: u8, sequence: u8, bar: u16, tick: u16) -> f32;
    pub fn setSequenceName(scene: u8, phrase: u8, sequence: u8, name: *const c_char);
    pub fn getSequenceName(scene: u8, phrase: u8, sequence: u8) -> *const c_char;
    pub fn setSequenceTempo(scene: u8, phrase: u8, sequence: u8, tempo: f32);
    pub fn getSequenceTempo(scene: u8, phrase: u8, sequence: u8) -> f32;
    pub fn setSequenceBpb(scene: u8, phrase: u8, sequence: u8, bpb: u8);
    pub fn getSequenceBpb(scene: u8, phrase: u8, sequence: u8) -> u8;
    pub fn setSequenceFollowAction(scene: u8, phrase: u8, sequence: u8, action: u8);
    pub fn getSequenceFollowAction(scene: u8, phrase: u8, sequence: u8) -> u8;
    pub fn setSequenceFollowParam(scene: u8, phrase: u8, sequence: u8, param: i16);
    pub fn getSequenceFollowParam(scene: u8, phrase: u8, sequence: u8) -> i16;
    pub fn setSequencePlayFlags(scene: u8, phrase: u8, sequence: u8, flags: u32);
    pub fn getSequencePlayFlags(scene: u8, phrase: u8, sequence: u8) -> u32;
    pub fn setSequenceFollowRepeat(scene: u8, phrase: u8, sequence: u8, repeat: u8);
    pub fn getSequenceFollowRepeat(scene: u8, phrase: u8, sequence: u8) -> u8;

    // transport / clock
    pub fn transportStart(id: u8);
    pub fn transportStop(id: u8);
    pub fn transportToggle(id: u8);
    pub fn setTempo(tempo: f64);
    pub fn getTempo() -> f64;
    pub fn setBpb(beats: u8);
    pub fn getBpb() -> u8;
    pub fn setMetronomeMode(mode: u8);
    pub fn getMetronomeMode() -> u8;
    pub fn setMetronomeVolume(level: f32);
    pub fn getMetronomeVolume() -> f32;
    pub fn getExtClockPPQN() -> u8;
    pub fn setExtClockPPQN(ppqn: u8);
    pub fn tapTempo();
    pub fn enableChannel(channel: u8, enable: bool);

    // phrases
    pub fn insertPhrase(scene: u8, phrase: u8);
    pub fn duplicatePhrase(scene: u8, phrase: u8);
    pub fn removePhrase(scene: u8, phrase: u8);
    pub fn nudgePhrase(scene: u8, phrase: u8, forward: bool);
    pub fn setPhraseBPB(scene: u8, phrase: u8, bpb: u8);

    // -- additional surface the native UI calls directly (zyngui/zyngine) --

    // program changes / transpose
    pub fn addProgramChange(step: u32, program: u8) -> bool;
    pub fn removeProgramChange(step: u32);
    pub fn getProgramChange(step: u32) -> u8;
    pub fn transpose(value: i8);

    // pattern editing / snapshots
    pub fn createPattern() -> u32;
    pub fn copyPattern(source: u32, destination: u32);
    pub fn clearPattern(pattern: u32);
    pub fn removeNote(step: u32, note: u8);
    pub fn clearNotes();
    pub fn removeControl(step: u32, control: u8);
    pub fn clearControl(control: u8);
    pub fn getControlValue(step: u32, control: u8) -> u8;
    pub fn getControlValueEnd(step: u32, control: u8) -> u8;
    pub fn setControlValue(step: u32, control: u8, value_start: u8, value_end: u8);
    pub fn getNoteIndex(step: u32, note: u8) -> i32;
    pub fn getNoteStart(step: u32, note: u8) -> i32;
    pub fn getNoteVelocity(step: u32, note: u8) -> u8;
    pub fn setNoteVelocity(step: u32, note: u8, velocity: u8);
    pub fn getNoteStutterSpeed(step: u32, note: u8) -> u8;
    pub fn setNoteStutterSpeed(step: u32, note: u8, speed: u8);
    pub fn getNoteStutterVelfx(step: u32, note: u8) -> u8;
    pub fn setNoteStutterVelfx(step: u32, note: u8, velfx: u8);
    pub fn setNoteStutterRamp(step: u32, note: u8, ramp: u8);
    pub fn setNotePlayFreq(step: u32, note: u8, freq: u8);
    pub fn setNoteStutterFreq(step: u32, note: u8, freq: u8);
    pub fn isPatternModified() -> bool;
    pub fn getPatternPlayhead() -> u32;
    pub fn getPatternIndex() -> u32;
    pub fn getPatternLength(pattern: u32) -> u32;
    pub fn getClocksPerStep(pattern: u32) -> u32;
    pub fn getBeatsInPattern(pattern: u32) -> u32;
    pub fn setBeatsInPattern(pattern: u32, beats: u32);
    pub fn getPatternZoom() -> i16;
    pub fn setPatternZoom(zoom: i16);
    pub fn savePatternSnapshot();
    pub fn resetPatternSnapshots();
    pub fn undoPattern() -> bool;
    pub fn redoPattern() -> bool;
    pub fn undoPatternAll() -> bool;
    pub fn redoPatternAll() -> bool;
    pub fn playNote(note: u8, velocity: u8, channel: u8, duration: u32);
    pub fn sendMidiCommand(status: u8, value1: u8, value2: u8);
    pub fn enableMidiRecord(enable: bool);
    pub fn isMidiRecord() -> bool;
    pub fn getSteps() -> u32;
    pub fn getStepsPerBeat() -> u32;
    pub fn setStepsPerBeat(steps: u32);
    pub fn getLastStep() -> u32;
    pub fn getInputRest() -> u8;
    pub fn setInputRest(note: u8);
    pub fn getScale() -> u32;
    pub fn setScale(scale: u32);
    pub fn getTonic() -> u8;
    pub fn setTonic(tonic: u8);
    pub fn getRefNote() -> u8;
    pub fn setRefNote(note: u8);
    pub fn getQuantizeNotes() -> u8;
    pub fn setQuantizeNotes(qn: u8);
    pub fn getInterpolateCC(ccnum: u8) -> bool;
    pub fn setInterpolateCC(ccnum: u8, flag: bool);

    // scenes / sequences / tracks
    pub fn setScene(scene: u8) -> bool;
    pub fn selectSequence(scene: u8, phrase: u8, sequence: u8) -> bool;
    pub fn getChannel(scene: u8, phrase: u8, sequence: u8, track: u32) -> u8;
    pub fn getTracksInSequence(scene: u8, phrase: u8, sequence: u8) -> u32;
    pub fn getPatternsInTrack(scene: u8, phrase: u8, sequence: u8, track: u32) -> u32;
    pub fn getSequenceLength(scene: u8, phrase: u8, sequence: u8) -> u32;
    pub fn setSequenceLength(scene: u8, phrase: u8, sequence: u8, length: u32);
    pub fn clearSequence(scene: u8, phrase: u8, sequence: u8);
    pub fn addTrackToSequence(scene: u8, phrase: u8, sequence: u8, track: u32) -> u32;
    pub fn removeTrackFromSequence(scene: u8, phrase: u8, sequence: u8, track: u32);
    pub fn toggleMute(scene: u8, phrase: u8, sequence: u8, track: u32);
    pub fn isMuted(scene: u8, phrase: u8, sequence: u8, track: u32) -> bool;
    pub fn isEmpty(scene: u8, phrase: u8, sequence: u8) -> bool;
    pub fn getPlayState(scene: u8, phrase: u8, sequence: u8) -> u8;
    pub fn setPlayState(scene: u8, phrase: u8, sequence: u8, state: u8);
    pub fn togglePlayState(scene: u8, phrase: u8, sequence: u8);
    pub fn getSequenceState(scene: u8, phrase: u8, sequence: u8) -> u32;
    pub fn getSequencePlayPosition(scene: u8, phrase: u8, sequence: u8) -> u32;
    pub fn setSequencePlayPosition(scene: u8, phrase: u8, sequence: u8, clock: u32);
    pub fn updateSequenceInfo();
    pub fn updateJackPosition();
    pub fn stop();
    pub fn print_mimalloc_stats();
}

/// Every libzynseq C function the native UI reaches through `libseq.<name>`:
/// the 89 from `zynlibs/zynseq/zynseq.py` (including the four `setSequence*`
/// setters `set_sequence_param()` resolves dynamically) plus the 84 more that
/// `zyngui/` and `zyngine/` call directly via `state_manager.zynseq.libseq.<fn>`
/// or the `_libseq` alias in the ctrldev drivers.  Derived mechanically from
/// every `libseq.<name>` access under `/zynthian/zynthian-ui/` and matched
/// against `zynseq.h` and `nm -D libzynseq.so`; names the library does not
/// export are in [`MISSING_FNS`].
///
/// `selectPattern` and `copyPatternBuffer` are in this set because zyngui calls
/// both directly: `reset()`/`setState()` delete every `Pattern` and leave
/// `g_pPattern` dangling until `selectPattern()` is called, and
/// `getBufferEventDataAt` reads `g_pPatternBuffer`, which only
/// `copyPatternBuffer()` allocates.
///
/// `USED_FNS` is the parity/smoke contract: every name here is dispatched by
/// `server::dispatch` (asserted by the unit test in `server.rs`).
#[allow(dead_code)]
pub const USED_FNS: &[&str] = &[
    "addControl", "addNote", "addPattern",
    "addProgramChange", "addTempoEvent", "addTrackToSequence",
    "changeDurationAll", "changeDurationList", "changeVelocityAll",
    "changeVelocityList", "clearControl", "clearNotes",
    "clearPattern", "clearSequence", "convertPattern",
    "convertToJson", "copyPattern", "copyPatternBuffer",
    "createPattern", "duplicatePhrase", "enableChannel",
    "enableMidiRecord", "freeState", "getBeat",
    "getBeatsInPattern", "getBpb", "getBufferEventDataAt",
    "getChannel", "getClocksPerStep", "getControlDuration",
    "getControlOffset", "getControlValue", "getControlValueEnd",
    "getEventDataAt", "getExtClockPPQN", "getHumanTime",
    "getHumanVelo", "getInputRest", "getInterpolateCC",
    "getLastStep", "getMetronomeMode", "getMetronomeVolume",
    "getNoteData", "getNoteDuration", "getNoteIndex",
    "getNoteOffset", "getNotePlayChance", "getNoteStart",
    "getNoteStutterChance", "getNoteStutterSpeed", "getNoteStutterVelfx",
    "getNoteVelocity", "getPPQN", "getPattern",
    "getPatternAt", "getPatternIndex", "getPatternLength",
    "getPatternPlayhead", "getPatternSelectionKeys", "getPatternZoom",
    "getPatternsInTrack", "getPlayChance", "getPlayState",
    "getPlayingSequences", "getProgramChange", "getProgress",
    "getQuantizeNotes", "getRefNote", "getScale",
    "getSequenceBpb", "getSequenceFollowAction", "getSequenceFollowParam",
    "getSequenceFollowRepeat", "getSequenceLength", "getSequenceName",
    "getSequencePlayFlags", "getSequencePlayPosition", "getSequenceState",
    "getSequenceTempo", "getState", "getStateChange",
    "getSteps", "getStepsPerBeat", "getSwingAmount",
    "getSwingDiv", "getTempo", "getTempoAt",
    "getTonic", "getTracksInSequence", "init",
    "insertPhrase", "isEmpty", "isMidiRecord",
    "isMuted", "isPatternEmpty", "isPatternModified",
    "nudgePhrase", "pastePatternBuffer", "playNote",
    "print_mimalloc_stats", "redoPattern", "redoPatternAll",
    "removeControl", "removeNote", "removePattern",
    "removePhrase", "removeProgramChange", "removeTrackFromSequence",
    "reset", "resetPatternSnapshots", "savePatternSnapshot",
    "selectPattern", "selectSequence", "sendMidiCommand",
    "setBeatsInPattern", "setBpb", "setChannel",
    "setControlOffset", "setControlValue", "setExtClockPPQN",
    "setHumanTime", "setHumanVelo", "setInputRest",
    "setInterpolateCC", "setMetronomeMode", "setMetronomeVolume",
    "setNoteData", "setNoteOffset", "setNotePlayChance",
    "setNotePlayFreq", "setNoteStutterChance", "setNoteStutterFreq",
    "setNoteStutterRamp", "setNoteStutterSpeed", "setNoteStutterVelfx",
    "setNoteVelocity", "setPattern", "setPatternZoom",
    "setPhraseBPB", "setPlayChance", "setPlayState",
    "setQuantizeNotes", "setRefNote", "setScale",
    "setScene", "setSequenceBpb", "setSequenceFollowAction",
    "setSequenceFollowParam", "setSequenceFollowRepeat", "setSequenceGroup",
    "setSequenceLength", "setSequenceMode", "setSequenceName",
    "setSequencePlayFlags", "setSequencePlayPosition", "setSequenceRepeat",
    "setSequenceTempo", "setState", "setStepsPerBeat",
    "setSwingAmount", "setSwingDiv", "setTempo",
    "setTonic", "stop", "tapTempo",
    "toggleMute", "togglePlayState", "transportStart",
    "transportStop", "transportToggle", "transpose",
    "undoPattern", "undoPatternAll", "updateJackPosition",
    "updateSequenceInfo",
];

/// Names the native UI references through `libseq` that `libzynseq.so` does
/// not export (verified with `nm -D --defined-only libzynseq.so`).  The RPC
/// answers them with a domain error instead of pretending to work.
///
/// * `load` is declared in `zynseq.h` but has no definition in `zynseq.cpp`;
///   `enableMidiLearn` is gone from both (it took a Python callback).
/// * The rest are stale zyngui/zyngine calls: either no declaration in
///   `zynseq.h` (`getFollowAction`, `getGroup`, `getPlayMode`,
///   `getPlayPosition`, `getRepeat`, `getSequencesInscene`,
///   `getTimebaseEvent*`, `getTransportState`, `getVerticalZoom`,
///   `setHorizontalZoom`, `setStutterCount`, `setStutterDur`, `setVerticalZoom`,
///   `set_timesig`) or declared but not exported (`getHorizontalZoom`).
///   `getTransportState` exists only as a C++-mangled symbol.  With the local
///   library these calls raised `AttributeError`.
///
/// (`setSequence` appears only in a commented line of
/// `zynthian_ctrldev_akai_apc_key25_mk2.py`; `_handle` and `functionName` in
/// `zynseq.py` are the ctypes handle and a comment.)
#[allow(dead_code)]
pub const MISSING_FNS: &[&str] = &[
    "enableMidiLearn",
    "getFollowAction",
    "getGroup",
    "getHorizontalZoom",
    "getPlayMode",
    "getPlayPosition",
    "getRepeat",
    "getSequencesInscene",
    "getTimebaseEventCommand",
    "getTimebaseEventData",
    "getTimebaseEventTime",
    "getTimebaseEvents",
    "getTransportState",
    "getVerticalZoom",
    "load",
    "setHorizontalZoom",
    "setStutterCount",
    "setStutterDur",
    "setVerticalZoom",
    "set_timesig",
];

// ---------------------------------------------------------------------------
// libjack -- start-up probe only
// ---------------------------------------------------------------------------

#[repr(C)]
struct JackClient {
    _private: [u8; 0],
}

const JACK_NO_START_SERVER: i32 = 0x01;

#[link(name = "jack")]
unsafe extern "C" {
    fn jack_client_open(
        client_name: *const c_char,
        options: i32,
        status: *mut i32,
        ...
    ) -> *mut JackClient;
    fn jack_client_close(client: *mut JackClient) -> i32;
    fn jack_get_ports(
        client: *mut JackClient,
        port_name_pattern: *const c_char,
        type_name_pattern: *const c_char,
        flags: u64,
    ) -> *mut *const c_char;
    fn jack_free(ptr: *mut c_void);
}

/// `init("zynseq")` once at start-up and check that the engine's JACK client
/// (and its ports) really appeared.  Returns the port names, or an error when
/// JACK is unreachable / `init()` did not register anything -- the caller must
/// fail fast so systemd restarts us with `jackd`.
pub fn init_engine(name: &str) -> Result<Vec<String>, String> {
    let mut cname = name.as_bytes().to_vec();
    cname.push(0);
    call(|| unsafe { init(cname.as_mut_ptr() as *mut c_char) });
    let ports = jack_ports(&format!("{name}:.*"))?;
    if ports.is_empty() {
        return Err(format!(
            "init(\"{name}\") registered no JACK ports -- is jackd running?"
        ));
    }
    Ok(ports)
}

/// Ports matching `pattern` (e.g. `zynseq:.*`), queried through a short-lived
/// probe client.  Runs on the main thread before the server starts, so it
/// cannot race another libjack call in this process.
pub fn jack_ports(pattern: &str) -> Result<Vec<String>, String> {
    let mut cname = b"zynthian-bridge\0".to_vec();
    let mut cpat = pattern.as_bytes().to_vec();
    cpat.push(0);
    let probe = call(|| unsafe {
        let mut status: i32 = 0;
        jack_client_open(
            cname.as_mut_ptr() as *const c_char,
            JACK_NO_START_SERVER,
            &mut status,
        )
    });
    if probe.is_null() {
        return Err("cannot connect to jackd (jack_client_open failed)".to_string());
    }
    let ports = call(|| unsafe {
        let list = jack_get_ports(
            probe,
            cpat.as_ptr() as *const c_char,
            std::ptr::null(),
            0,
        );
        let mut out = Vec::new();
        if !list.is_null() {
            let mut i = 0;
            while !(*list.add(i)).is_null() {
                if let Some(b) = cstr_bytes(*list.add(i)) {
                    out.push(String::from_utf8_lossy(&b).into_owned());
                }
                i += 1;
            }
            jack_free(list as *mut c_void);
        }
        out
    });
    call(|| unsafe { jack_client_close(probe) });
    Ok(ports)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;

    /// `pattern.h` packs `StepEvent` with `#pragma pack(1)`; `zynseq.py`'s
    /// `event_data` ctypes struct uses `_pack_ = 1` with the same field order.
    /// Both are 30 bytes -- a mismatch here corrupts the struct on the wire.
    #[test]
    fn step_event_layout_matches_c_and_ctypes() {
        assert_eq!(STEP_EVENT_SIZE, 30);
        assert_eq!(offset_of!(StepEvent, position), 0);
        assert_eq!(offset_of!(StepEvent, offset), 4);
        assert_eq!(offset_of!(StepEvent, duration), 8);
        assert_eq!(offset_of!(StepEvent, command), 12);
        assert_eq!(offset_of!(StepEvent, val1_start), 13);
        assert_eq!(offset_of!(StepEvent, val2_start), 14);
        assert_eq!(offset_of!(StepEvent, val1_end), 15);
        assert_eq!(offset_of!(StepEvent, val2_end), 16);
        assert_eq!(offset_of!(StepEvent, stut_speed), 17);
        assert_eq!(offset_of!(StepEvent, stut_velfx), 18);
        assert_eq!(offset_of!(StepEvent, stut_ramp), 19);
        assert_eq!(offset_of!(StepEvent, play_freq), 20);
        assert_eq!(offset_of!(StepEvent, stut_freq), 21);
        assert_eq!(offset_of!(StepEvent, play_chance), 22);
        assert_eq!(offset_of!(StepEvent, stut_chance), 26);
    }

    #[test]
    fn step_event_round_trips_through_bytes() {
        let mut ev = StepEvent::zeroed();
        ev.position = 96;
        ev.offset = 0.25;
        ev.duration = 1.5;
        ev.command = 0x90;
        ev.val1_start = 60;
        ev.val2_start = 100;
        ev.val1_end = 60;
        ev.val2_end = 0;
        ev.stut_speed = 3;
        ev.stut_velfx = 1;
        ev.stut_ramp = 2;
        ev.play_freq = 1;
        ev.stut_freq = 2;
        ev.play_chance = 0.5;
        ev.stut_chance = 1.0;
        let bytes = ev.to_bytes();
        // Little-endian, packed: the same byte layout the ctypes struct has on
        // the Pi and the layout the RPC blobs carry.
        assert_eq!(&bytes[0..4], &96u32.to_le_bytes());
        assert_eq!(&bytes[4..8], &0.25f32.to_le_bytes());
        assert_eq!(&bytes[8..12], &1.5f32.to_le_bytes());
        assert_eq!(bytes[12], 0x90);
        assert_eq!(bytes[13], 60);
        assert_eq!(bytes[14], 100);
        assert_eq!(bytes[17], 3);
        assert_eq!(bytes[18], 1);
        assert_eq!(bytes[19], 2);
        assert_eq!(&bytes[22..26], &0.5f32.to_le_bytes());
        assert_eq!(&bytes[26..30], &1.0f32.to_le_bytes());

        let back = StepEvent::from_bytes(&bytes).expect("30 bytes");
        assert_eq!(back.to_bytes(), bytes);
        assert!(StepEvent::from_bytes(&bytes[..29]).is_none());
    }

    #[test]
    fn used_fns_is_sorted_and_unique() {
        let mut sorted = USED_FNS.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, USED_FNS);
        assert_eq!(USED_FNS.len(), 175);
    }

    #[test]
    fn missing_fns_is_sorted_and_unique() {
        let mut sorted = MISSING_FNS.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, MISSING_FNS);
        assert_eq!(MISSING_FNS.len(), 20);
        for name in MISSING_FNS {
            assert!(!USED_FNS.contains(name), "{name} is both used and missing");
        }
        let mut all = USED_FNS.to_vec();
        all.extend_from_slice(MISSING_FNS);
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), USED_FNS.len() + MISSING_FNS.len());
    }
}
