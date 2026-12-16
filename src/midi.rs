//! Fits the JACK bridge into Zynthian's MIDI fabric:
//!
//!   * `webui:midi_out` -> a free `ZynMidiRouter:devN_in`  (play the synth)
//!   * `webui:midi_in`  <- every `system:midi_capture_N`   (tap hardware input)
//!
//! JACK's rawmidi driver names its ports generically (`system:midi_capture_N`)
//! and **changes N on every replug** (rawmidi capture indices only grow).  Tap
//! slots are therefore assigned densely per detected device (tap 1..8), and
//! the slot->capture mapping is published in the realtime `TransformTable`.
//! Human names come from `amidi -l` (same devices, same order as JACK's
//! rawmidi captures once sorted numerically).

use std::process::Command;
use std::sync::Arc;

use serde::Serialize;

use crate::jack::{DeviceKind, JackBridge, MAX_TAPS};

#[derive(Clone, Debug, Serialize)]
pub struct MidiDevice {
    /// N in `system:midi_capture_N` / `system:midi_playback_N`.
    pub index: u32,
    pub name: String,
    pub capture_port: String,
    pub playback_port: String,
    /// Ports a MIDI device is *currently* connected to (for the device panel).
    pub connected_to: Vec<String>,
}

/// `amidi -l` in order: each line is `IO  hw:c,d,s  <name>`.
fn alsa_rawmidi_names() -> Vec<String> {
    let out = match Command::new("amidi").arg("-l").output() {
        Ok(o) if o.status.success() => o,
        _ => return Vec::new(),
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .skip(1) // header line
        .filter_map(|line| {
            // "IO  hw:5,0,0  Launchpad X LPX DAW Out"
            let mut it = line.split_whitespace();
            let _dir = it.next()?;
            let hw = it.next()?;
            if !hw.starts_with("hw:") {
                return None;
            }
            let name: Vec<&str> = it.collect();
            if name.is_empty() {
                None
            } else {
                Some(name.join(" "))
            }
        })
        .collect()
}

/// The devices JACK exposes, sorted numerically by capture index.
///
/// `system:midi_capture_N` ports are sorted numerically (never lexicographically:
/// after hotplugs indices are 1, 2, 11, 12, ...) before pairing them with the
/// `amidi -l` names, which enumerate in ALSA device order.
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
    let names = alsa_rawmidi_names();

    captures
        .iter()
        .enumerate()
        .map(|(pos, (index, port_name))| {
            let name = names
                .get(pos)
                .cloned()
                .unwrap_or_else(|| format!("midi device {index}"));
            MidiDevice {
                index: *index,
                name: name.trim_end_matches(" Out").to_string(),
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


#[cfg(test)]
mod tests {
    use super::*;

    fn dev(index: u32, name: &str) -> MidiDevice {
        MidiDevice {
            index,
            name: name.to_string(),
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
    fn launchpad_kind_detection() {
        assert_eq!(launchpad_kind("Launchpad X LPX DAW"), DeviceKind::LaunchpadX);
        assert_eq!(launchpad_kind("Launchpad"), DeviceKind::LaunchpadMk1);
        assert_eq!(launchpad_kind("LPK25 MIDI 1"), DeviceKind::None);
    }
}
