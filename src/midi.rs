//! Fits the JACK bridge into Zynthian's MIDI fabric:
//!
//!   * `webui:midi_out` -> a free `ZynMidiRouter:devN_in`  (play the synth)
//!   * `webui:midi_in`  <- every `system:midi_capture_N`   (tap hardware input)
//!
//! JACK's rawmidi driver names its ports generically (`system:midi_capture_N`)
//! and **changes N on every replug** (rawmidi capture indices only grow).  Tap
//! slots are therefore assigned densely per detected device (tap 1..8), and
//! the slot->capture mapping is published in the realtime `TransformTable`.
//! Human names come from JACK port aliases attached to each capture port
//! (not `amidi -l` positional order: after a replug or with several USB
//! devices, that order can differ from JACK's playback/capture numbering).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde::Serialize;

use crate::jack::{DeviceKind, JackBridge, MAX_TAPS};

#[derive(Clone, Debug, Serialize)]
pub struct MidiDevice {
    /// N in `system:midi_capture_N` / `system:midi_playback_N`.
    pub index: u32,
    pub name: String,
    /// JACK/ALSA aliases for this capture port (`[USB hardware id, card/product]`).
    pub aliases: Vec<String>,
    pub capture_port: String,
    pub playback_port: String,
    /// Ports a MIDI device is *currently* connected to (for the device panel).
    pub connected_to: Vec<String>,
}

/// True when `s` contains a standalone ALSA/JACK direction marker (`IN` or
/// `OUT`, any case).
fn has_direction_marker(s: &str) -> bool {
    s.split_whitespace()
        .any(|tok| tok.eq_ignore_ascii_case("in") || tok.eq_ignore_ascii_case("out"))
}

/// Cut `s` at the first standalone direction marker (`IN`/`OUT`, any case),
/// dropping any trailing device index (`... IN 1`, `... OUT 1`, `... Out`).
fn strip_direction(s: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for tok in s.split_whitespace() {
        if tok.eq_ignore_ascii_case("in") || tok.eq_ignore_ascii_case("out") {
            break;
        }
        kept.push(tok);
    }
    kept.join(" ")
}

/// Turn JACK's two aliases for an ALSA rawmidi port into one short label.
///
/// Typical values:
///   `["USB:1.1.4/LPK25 IN 1", "LPK25"]`        -> `LPK25`
///   `["USB:f_midi OUT 1 IN 1", "USB HOST"]`    -> `USB HOST`
///   `["USB:1.1.4/Launchpad X LPX DAW Out", "Launchpad X"]` -> `Launchpad X`
///
/// The first alias is the ALSA client:port identifier (contains `/` or an
/// ` IN `/` OUT ` direction marker); the second is the card/product name.
/// If only the identifier is present, strip it down to the device token.
pub fn name_from_aliases(aliases: &[String], index: u32) -> String {
    if let Some(pretty) = aliases.iter().map(|s| s.trim()).find(|s| {
        !s.is_empty()
            && !s.contains('/')
            && !has_direction_marker(s)
            && !s.starts_with("USB:")
    }) {
        return pretty.to_string();
    }
    if let Some(first) = aliases.first() {
        let s = first.trim();
        let s = s.strip_prefix("USB:").unwrap_or(s);
        let s = strip_direction(s);
        let s = s.rsplit('/').next().unwrap_or(s.as_str()).trim();
        if !s.is_empty() {
            return s.to_string();
        }
    }
    format!("midi device {index}")
}

/// The devices JACK exposes, sorted numerically by capture index.
///
/// `system:midi_capture_N` ports are sorted numerically (never lexicographically:
/// after hotplugs indices are 1, 2, 11, 12, ...).  Names come from each
/// port's JACK/ALSA aliases so a capture index can never be paired with the
/// wrong physical device.
pub fn devices(bridge: &JackBridge) -> Vec<MidiDevice> {
    let ports = bridge.list_midi_ports();
    let mut captures: Vec<(u32, String)> = ports
        .iter()
        .filter_map(|p| {
            let index = p.name.strip_prefix("system:midi_capture_")?.parse::<u32>().ok()?;
            if index == 0 {
                return None;
            }
            Some((index, p.name.clone()))
        })
        .collect();
    captures.sort_by_key(|(index, _)| *index);

    captures
        .iter()
        .map(|(index, port_name)| {
            let aliases = bridge.port_aliases(port_name);
            MidiDevice {
                index: *index,
                name: name_from_aliases(&aliases, *index),
                aliases,
                capture_port: port_name.clone(),
                playback_port: format!("system:midi_playback_{index}"),
                connected_to: bridge.connections(port_name),
            }
        })
        .collect()
}

/// Densely assign the fixed tap slots (`webui:in1..inMAX_TAPS`) to the
/// currently present capture devices in ascending numeric capture-index order.
///
/// Capture indices are unstable across hotplug (jackd's rawmidi driver hands
/// out fresh, ever-growing numbers), so the rest of the system must map taps
/// through this table rather than assuming "tap N = capture N".
pub fn tap_slots(devices: &[MidiDevice]) -> Vec<(u8, &MidiDevice)> {
    let mut usable: Vec<&MidiDevice> = devices
        .iter()
        .filter(|d| d.index > 0 && d.index <= u8::MAX as u32)
        .collect();
    usable.sort_by_key(|d| d.index);
    usable
        .into_iter()
        .take(MAX_TAPS)
        .enumerate()
        .map(|(i, d)| ((i + 1) as u8, d))
        .collect()
}

/// Which `ZynMidiRouter:devN_in` slot our virtual device ended up in, if any.
/// Zynthian assigns it (see `wire`).
pub fn current_slot(bridge: &JackBridge) -> Option<String> {
    let (midi_out, _dev_out, _midi_in) = bridge.port_names();
    bridge
        .connections(&midi_out)
        .into_iter()
        .find(|c| c.starts_with("ZynMidiRouter:dev"))
}

/// Make sure `webui:midi_out` reaches the router slot zynthian assigned to our
/// virtual device (`ZynMidiRouter:dev{zmip}_in`).
///
/// Zynthian's autoconnect normally does this, but not when the UI restarts
/// while we are already running.  Doing it here (serialized, with our own
/// jack client) is safe; doing it from the Python driver's thread is not -
/// that wedged jackd.  Also drops stale `ZynMidiRouter:dev*_in` connections
/// left behind by an earlier WebUI slot or hotplug.
pub fn ensure_router_slot(bridge: &Arc<JackBridge>, zmip: u32) {
    let (midi_out, _dev_out, _midi_in) = bridge.port_names();
    let dst = format!("ZynMidiRouter:dev{zmip}_in");
    for c in bridge.connections(&midi_out) {
        if c.starts_with("ZynMidiRouter:dev") && c != dst {
            if bridge.disconnect(&midi_out, &c) {
                println!("unwired stale router slot {midi_out} -> {c}");
            }
        }
    }
    if !bridge.connections(&midi_out).iter().any(|c| c == &dst) && bridge.connect(&midi_out, &dst) {
        println!("wired {midi_out} -> {dst}");
    }
}

/// MPK mini play generation from a device name (see docs/mpk-mini-play.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MpkKind {
    Gen1,
    Mk3,
}

/// MPK mini play family from a device name: `MPK mini play` -> gen1, and
/// `MPK mini play mk3` -> mk3.  Plain `MPK mini mk3` (no "play") and every
/// other controller are not MPK mini play devices.
pub fn mpk_kind(name: &str) -> Option<MpkKind> {
    let lower = name.to_lowercase();
    if !lower.contains("mpk mini play") {
        return None;
    }
    if lower.contains("mk3") {
        Some(MpkKind::Mk3)
    } else {
        Some(MpkKind::Gen1)
    }
}

/// Launchpad family from a device name: `Launchpad X` -> LPX, any other
/// Launchpad -> original MK1 (see docs/launchpad.md).
pub fn launchpad_kind(name: &str) -> DeviceKind {
    let lower = name.to_lowercase();
    if !lower.contains("launchpad") {
        DeviceKind::None
    } else if lower.contains("launchpad x") {
        DeviceKind::LaunchpadX
    } else {
        DeviceKind::LaunchpadMk1
    }
}

/// Wire the parts of the graph that are ours to wire, idempotently.
///
/// `midi_out` is a *physical* JACK MIDI port, so zynthian's own autoconnect
/// gives it a devN_in slot, a device entry and our ctrldev driver.  We must
/// NOT connect it ourselves: doing that when zynthian is restarting creates a
/// phantom second slot (webui -> dev23_in while zynthian uses dev3_in) and the
/// driver stops seeing our SysEx.  Everything else (capture taps and the
/// Launchpad LED output) is ours.  Called at startup and periodically by the
/// Launchpad service so a late-enumerated or replugged device is picked up and
/// stale tap/playback wires from old capture indices are removed.
pub fn ensure_device_wiring(bridge: &Arc<JackBridge>, devices: &[MidiDevice]) {
    let tap_ports = bridge.tap_port_names();
    let slots = tap_slots(devices);
    for (i, tap_name) in tap_ports.iter().enumerate() {
        let want = slots.get(i).map(|(_, d)| d.capture_port.as_str());
        let existing = bridge.connections(tap_name);
        for src in &existing {
            if Some(src.as_str()) != want && bridge.disconnect(src, tap_name) {
                println!("unwired stale tap {src} -> {tap_name}");
            }
        }
        if let Some(src) = want {
            if !existing.iter().any(|c| c == src) && bridge.connect(src, tap_name) {
                println!("wired {src} -> {tap_name}");
            }
        }
    }

    // LED/Programmer SysEx output: `dev_out` -> every Launchpad playback port.
    let (_midi_out, dev_out, _midi_in) = bridge.port_names();
    let want_playbacks: Vec<String> = devices
        .iter()
        .filter(|d| launchpad_kind(&d.name) != DeviceKind::None)
        .map(|d| d.playback_port.clone())
        .collect();
    for dest in bridge.connections(&dev_out) {
        if dest.starts_with("system:midi_playback_") && !want_playbacks.contains(&dest) {
            if bridge.disconnect(&dev_out, &dest) {
                println!("unwired stale {dev_out} -> {dest}");
            }
        }
    }
    for playback in &want_playbacks {
        if !bridge.connections(playback).contains(&dev_out) && bridge.connect(&dev_out, playback) {
            println!("wired {dev_out} -> {playback}");
        }
    }
}

/// Wire the parts of the graph that are ours to wire (startup entry point).
pub fn wire(bridge: &Arc<JackBridge>) -> Result<(), String> {
    let devices = devices(bridge);
    ensure_device_wiring(bridge, &devices);
    Ok(())
}

/// Per-connection record of browser-played notes (`/ws/midi` `0x01` frames).
///
/// A browser socket can close while a key or touch is still down; the server
/// then releases exactly the notes that connection left sounding (note-off per
/// tracked note plus CC 123/120 on every used channel).
#[derive(Debug, Default)]
pub struct ActiveNotes {
    channels: BTreeMap<u8, BTreeSet<u8>>,
}

impl ActiveNotes {
    pub fn new() -> Self {
        Self::default()
    }

    /// Track the channel messages in one `0x01` payload (note-on, note-on with
    /// velocity 0, note-off; other channel messages are passed through).
    pub fn observe(&mut self, bytes: &[u8]) {
        let mut i = 0;
        while i < bytes.len() {
            let status = bytes[i];
            if status >= 0xF8 {
                i += 1; // system realtime: single byte, interleavable
                continue;
            }
            if status >= 0xF0 {
                break; // sysex / system common: not note data
            }
            let kind = status & 0xF0;
            let len = match kind {
                0xC0 | 0xD0 => 2,
                _ => 3,
            };
            if i + len > bytes.len() {
                break;
            }
            let chan = status & 0x0F;
            match kind {
                0x90 => {
                    let note = bytes[i + 1] & 0x7F;
                    let velocity = bytes[i + 2] & 0x7F;
                    if velocity == 0 {
                        self.note_off(chan, note);
                    } else {
                        self.note_on(chan, note);
                    }
                }
                0x80 => {
                    let note = bytes[i + 1] & 0x7F;
                    self.note_off(chan, note);
                }
                _ => {}
            }
            i += len;
        }
    }

    fn note_on(&mut self, chan: u8, note: u8) {
        self.channels.entry(chan & 0x0F).or_default().insert(note & 0x7F);
    }

    fn note_off(&mut self, chan: u8, note: u8) {
        let chan = chan & 0x0F;
        let note = note & 0x7F;
        if let Some(notes) = self.channels.get_mut(&chan) {
            notes.remove(&note);
            if notes.is_empty() {
                self.channels.remove(&chan);
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.channels.is_empty()
    }

    /// Messages releasing every still-held note: note-off per tracked note,
    /// then CC 123 (All Notes Off) and CC 120 (All Sound Off), in ascending
    /// channel/note order.  Empties the tracker.
    pub fn drain_release(&mut self) -> Vec<[u8; 3]> {
        let mut out = Vec::new();
        for (chan, notes) in std::mem::take(&mut self.channels) {
            for note in notes {
                out.push([0x80 | chan, note, 0]);
            }
            out.push([0xB0 | chan, 123, 0]);
            out.push([0xB0 | chan, 120, 0]);
        }
        out
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    fn dev(index: u32, name: &str) -> MidiDevice {
        MidiDevice {
            index,
            name: name.to_string(),
            aliases: Vec::new(),
            capture_port: format!("system:midi_capture_{index}"),
            playback_port: format!("system:midi_playback_{index}"),
            connected_to: Vec::new(),
        }
    }

    #[test]
    fn tap_slots_are_dense_numeric_and_capped() {
        // lexicographic order would be 1, 11, 12, 2 — must be numeric 1, 2, 11, 12
        let devices = vec![
            dev(12, "Launchpad X 2"),
            dev(1, "USB HOST"),
            dev(11, "Launchpad X 1"),
            dev(2, "LPK25"),
        ];
        let slots = tap_slots(&devices);
        let pairs: Vec<(u8, u32)> = slots.iter().map(|(t, d)| (*t, d.index)).collect();
        assert_eq!(pairs, vec![(1, 1), (2, 2), (3, 11), (4, 12)]);
    }

    #[test]
    fn tap_slots_skip_invalid_and_cap_at_max_taps() {
        let mut devices = vec![dev(0, "zero"), dev(256, "too big")];
        for i in 1..=12u32 {
            devices.push(dev(i, "d"));
        }
        let slots = tap_slots(&devices);
        assert_eq!(slots.len(), MAX_TAPS);
        assert_eq!(slots.first().map(|(t, d)| (*t, d.index)), Some((1, 1)));
        assert_eq!(slots.last().map(|(t, d)| (*t, d.index)), Some((8, 8)));
    }

    #[test]
    fn active_notes_tracks_note_on_off_and_vel_zero() {
        let mut notes = ActiveNotes::new();
        notes.observe(&[0x90, 60, 100]); // ch0 note-on
        notes.observe(&[0x91, 64, 90]); // ch1 note-on
        notes.observe(&[0x90, 67, 100]);
        notes.observe(&[0x90, 67, 0]); // note-on velocity 0 = note-off
        notes.observe(&[0x81, 64, 0]); // note-off ch1
        notes.observe(&[0xB0, 7, 100]); // CC: ignored
        assert_eq!(
            notes.drain_release(),
            vec![
                [0x80, 60, 0],
                [0xB0, 123, 0],
                [0xB0, 120, 0],
            ]
        );
        assert!(notes.is_empty());
        assert!(notes.drain_release().is_empty());
    }

    #[test]
    fn active_notes_release_is_sorted_by_channel_and_note() {
        let mut notes = ActiveNotes::new();
        notes.observe(&[0x92, 70, 100]);
        notes.observe(&[0x90, 48, 100]);
        notes.observe(&[0x92, 60, 80]);
        assert_eq!(
            notes.drain_release(),
            vec![
                [0x80, 48, 0],
                [0xB0, 123, 0],
                [0xB0, 120, 0],
                [0x82, 60, 0],
                [0x82, 70, 0],
                [0xB2, 123, 0],
                [0xB2, 120, 0],
            ]
        );
    }

    #[test]
    fn launchpad_kind_detection() {
        assert_eq!(launchpad_kind("Launchpad X LPX DAW"), DeviceKind::LaunchpadX);
        assert_eq!(launchpad_kind("Launchpad"), DeviceKind::LaunchpadMk1);
        assert_eq!(launchpad_kind("LPK25 MIDI 1"), DeviceKind::None);
    }

    #[test]
    fn mpk_kind_detection() {
        assert_eq!(mpk_kind("MPK mini play MIDI 1"), Some(MpkKind::Gen1));
        assert_eq!(mpk_kind("MPK mini play"), Some(MpkKind::Gen1));
        assert_eq!(mpk_kind("mpk MINI play"), Some(MpkKind::Gen1));
        assert_eq!(mpk_kind("MPK mini play mk3"), Some(MpkKind::Mk3));
        assert_eq!(mpk_kind("AKAI MPK Mini Play MK3 MIDI 1"), Some(MpkKind::Mk3));
        // Plain MPK mini mk3 has no "play"; other devices never match.
        assert_eq!(mpk_kind("MPK mini mk3"), None);
        assert_eq!(mpk_kind("LPK25 MIDI 1"), None);
        assert_eq!(mpk_kind("Launchpad X LPX DAW"), None);
        assert_eq!(mpk_kind("generic MIDI"), None);
    }

    #[test]
    fn device_names_come_from_jack_aliases_not_capture_order() {
        let lpk = vec![
            "USB:1.1.4/LPK25 IN 1".to_string(),
            "LPK25".to_string(),
        ];
        assert_eq!(name_from_aliases(&lpk, 3), "LPK25");
        let fmidi = vec![
            "USB:f_midi OUT 1 IN 1".to_string(),
            "USB HOST".to_string(),
        ];
        assert_eq!(name_from_aliases(&fmidi, 2), "USB HOST");
        // Only an ALSA identifier: strip USB:/path/direction markers.
        assert_eq!(
            name_from_aliases(&["USB:1.1.4/LPK25 IN 1".to_string()], 3),
            "LPK25"
        );
        assert_eq!(
            name_from_aliases(&["USB:1.1.4/Launchpad X LPX DAW Out".to_string()], 5),
            "Launchpad X LPX DAW"
        );
        // Direction markers are case-insensitive and a trailing marker without
        // a numeric index (`... Out`) is stripped too.
        assert_eq!(
            name_from_aliases(&["USB:1.1.4/LPK25 In 1".to_string()], 3),
            "LPK25"
        );
        assert_eq!(
            name_from_aliases(&["USB:1.1.4/Launchpad X LPX DAW OUT".to_string()], 5),
            "Launchpad X LPX DAW"
        );
        // No aliases at all -> deterministic fallback.
        assert_eq!(name_from_aliases(&[], 11), "midi device 11");
    }
}
