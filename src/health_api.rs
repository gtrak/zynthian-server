//! `GET /api/health`: one bounded, trustworthy snapshot of the box's runtime
//! health.  Every probe that can block on JACK, the bridge socket or a child
//! process runs in `spawn_blocking` under a `tokio::time::timeout`, so the
//! handler answers in under a second even when one of them is wedged.

use std::collections::BTreeSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::RouteRule;
use crate::midi::{self, MidiDevice};

/// Per-probe bounds; all probes run concurrently, so the slowest (JACK) bounds
/// the whole response.
pub const JACK_TIMEOUT_MS: u64 = 700;
pub const BRIDGE_TIMEOUT_MS: u64 = 500;
pub const STATE_TIMEOUT_MS: u64 = 300;
pub const POWER_TIMEOUT_MS: u64 = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Ok,
    Warn,
    Fail,
}

#[derive(Clone, Debug, Serialize)]
pub struct Check {
    pub id: &'static str,
    pub label: &'static str,
    pub level: Level,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct HealthReport {
    pub ok: bool,
    pub summary: String,
    pub ts: u64,
    pub checks: Vec<Check>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// `ok` is true iff no check failed; warnings stay healthy.  The summary names
/// the offending check ids so the compact UI is useful without opening details.
pub fn summarize(checks: &[Check]) -> (bool, String) {
    let failed: Vec<&str> = checks
        .iter()
        .filter(|c| c.level == Level::Fail)
        .map(|c| c.id)
        .collect();
    let warned: Vec<&str> = checks
        .iter()
        .filter(|c| c.level == Level::Warn)
        .map(|c| c.id)
        .collect();
    if !failed.is_empty() {
        let noun = if failed.len() == 1 { "check" } else { "checks" };
        (false, format!("{} {noun} failed: {}", failed.len(), failed.join(", ")))
    } else if !warned.is_empty() {
        let noun = if warned.len() == 1 { "warning" } else { "warnings" };
        (true, format!("ok with {} {noun}: {}", warned.len(), warned.join(", ")))
    } else {
        (true, "all systems ok".to_string())
    }
}

// ---------------------------------------------------------------------------
// JACK probe

struct JackProbe {
    level: Level,
    detail: String,
    devices: Vec<MidiDevice>,
    /// True when the port query actually completed (even if our own client
    /// port was missing); route verification needs a real device list.
    available: bool,
}

async fn probe_jack(bridge: Arc<crate::jack::JackBridge>) -> JackProbe {
    let work = tokio::task::spawn_blocking(move || {
        let ports = bridge.list_midi_ports();
        let devices = midi::devices(&bridge);
        let own_port = bridge.port_names().0;
        let client_present = ports.iter().any(|p| p.name == own_port);
        (ports.len(), devices, client_present)
    });
    match tokio::time::timeout(Duration::from_millis(JACK_TIMEOUT_MS), work).await {
        Ok(Ok((port_count, devices, client_present))) => {
            let detail = format!(
                "{} device(s), {} port(s), webui client {}",
                devices.len(),
                port_count,
                if client_present { "present" } else { "missing" }
            );
            JackProbe {
                level: if client_present { Level::Ok } else { Level::Fail },
                detail,
                devices,
                available: true,
            }
        }
        Ok(Err(e)) => JackProbe {
            level: Level::Fail,
            detail: format!("JACK probe failed: {e}"),
            devices: Vec::new(),
            available: false,
        },
        Err(_) => JackProbe {
            level: Level::Fail,
            detail: format!("JACK probe timed out after {JACK_TIMEOUT_MS} ms"),
            devices: Vec::new(),
            available: false,
        },
    }
}

// ---------------------------------------------------------------------------
// Bridge probe

async fn probe_bridge(seq: Arc<crate::seq_rpc::SeqRpc>) -> (Level, String) {
    match tokio::time::timeout(Duration::from_millis(BRIDGE_TIMEOUT_MS), seq.ping()).await {
        Ok(Ok(())) => (Level::Ok, "zynthian-bridge ping ok".to_string()),
        Ok(Err(e)) => (Level::Fail, format!("bridge ping failed: {e}")),
        Err(_) => (
            Level::Fail,
            format!("bridge ping timed out after {BRIDGE_TIMEOUT_MS} ms"),
        ),
    }
}

// ---------------------------------------------------------------------------
// ctrldev state file probe

#[derive(Debug, Default)]
pub struct StateProbe {
    pub exists: bool,
    pub parsed: Option<Value>,
    pub read_error: Option<String>,
    pub age_secs: Option<u64>,
}

fn read_state_probe() -> StateProbe {
    let path = crate::ZSTATE_FILE;
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return StateProbe::default();
        }
        Err(e) => {
            return StateProbe {
                read_error: Some(e.to_string()),
                ..StateProbe::default()
            };
        }
    };
    let age_secs = meta
        .modified()
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map(|d| d.as_secs());
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(parsed) => StateProbe {
                exists: true,
                parsed: Some(parsed),
                read_error: None,
                age_secs,
            },
            Err(e) => StateProbe {
                exists: true,
                parsed: None,
                read_error: Some(format!("invalid JSON: {e}")),
                age_secs,
            },
        },
        Err(e) => StateProbe {
            exists: true,
            parsed: None,
            read_error: Some(e.to_string()),
            age_secs,
        },
    }
}

async fn probe_state_file() -> StateProbe {
    let work = tokio::task::spawn_blocking(read_state_probe);
    match tokio::time::timeout(Duration::from_millis(STATE_TIMEOUT_MS), work).await {
        Ok(Ok(probe)) => probe,
        Ok(Err(e)) => StateProbe {
            read_error: Some(format!("state probe failed: {e}")),
            ..StateProbe::default()
        },
        Err(_) => StateProbe {
            read_error: Some(format!("state probe timed out after {STATE_TIMEOUT_MS} ms")),
            ..StateProbe::default()
        },
    }
}

/// `ctrldev` check: the state snapshot exists, parses and advertises the
/// driver's own `zmip` plus at least one detected input device.
pub fn ctrldev_check(probe: &StateProbe) -> (Level, String) {
    if !probe.exists {
        return match &probe.read_error {
            Some(e) => (Level::Fail, format!("state file unavailable: {e}")),
            None => (
                Level::Fail,
                format!("state file missing ({})", crate::ZSTATE_FILE),
            ),
        };
    }
    if let Some(err) = &probe.read_error {
        return (Level::Fail, format!("state file invalid: {err}"));
    }
    let Some(state) = probe.parsed.as_ref() else {
        return (Level::Fail, "state file is empty".to_string());
    };
    if !state.is_object() {
        return (Level::Fail, "state file is not a JSON object".to_string());
    }
    let Some(zmip) = state.get("zmip").and_then(Value::as_u64) else {
        return (Level::Fail, "state file has no zmip".to_string());
    };
    let devices = state
        .get("devices")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    if devices == 0 {
        return (Level::Fail, "state file has no devices".to_string());
    }
    let age = probe
        .age_secs
        .map(|a| format!("{a}s"))
        .unwrap_or_else(|| "unknown".to_string());
    (Level::Ok, format!("age {age}, {devices} device(s), zmip {zmip}"))
}

/// `decks` check: non-main chains in the ctrldev state, with duplicate MIDI
/// channels flagged (two decks on one channel double-trigger notes).
pub fn deck_check(state: Option<&Value>) -> (Level, String) {
    let Some(state) = state else {
        return (
            Level::Fail,
            "no deck state (ctrldev state unavailable)".to_string(),
        );
    };
    let Some(chains) = state.get("chains").and_then(Value::as_array) else {
        return (Level::Fail, "no decks configured (state has no chains)".to_string());
    };
    let mut decks: Vec<(String, Option<i64>)> = Vec::new();
    for chain in chains {
        let id = chain.get("id").and_then(Value::as_i64).unwrap_or(0);
        if id == 0 {
            continue; // Main chain
        }
        let title = chain
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("Deck {id}"));
        let chan = chain.get("midi_chan").and_then(Value::as_i64);
        decks.push((title, chan));
    }
    if decks.is_empty() {
        return (Level::Fail, "no non-main decks configured".to_string());
    }
    let list = decks
        .iter()
        .map(|(title, chan)| match chan {
            Some(c) => format!("{title} ch{c}"),
            None => format!("{title} no-channel"),
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut seen = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    for (_, chan) in &decks {
        if let Some(c) = chan {
            if !seen.insert(*c) {
                duplicates.insert(*c);
            }
        }
    }
    if duplicates.is_empty() {
        (Level::Ok, format!("{} deck(s): {list}", decks.len()))
    } else {
        let dupes = duplicates
            .iter()
            .map(|c| c.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        (
            Level::Warn,
            format!(
                "{} deck(s), duplicate midi_chan: {dupes} — {list}",
                decks.len()
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// Routes check

/// Every configured route rule must still resolve to a current JACK device
/// (by its stable label/alias, or by capture index for label-less old rules).
pub fn route_check(rules: &[RouteRule], devices: &[MidiDevice], jack_available: bool) -> (Level, String) {
    if rules.is_empty() {
        return (
            Level::Warn,
            "no device routes (native MIDI channel routing)".to_string(),
        );
    }
    if !jack_available {
        return (
            Level::Warn,
            format!("{} route(s) not verified: JACK probe failed", rules.len()),
        );
    }
    let mut unresolved: Vec<String> = Vec::new();
    for rule in rules {
        let label = rule
            .device
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let resolved = match label {
            Some(label) => devices.iter().any(|d| {
                d.name.eq_ignore_ascii_case(label)
                    || d.aliases.iter().any(|a| a.eq_ignore_ascii_case(label))
            }),
            None => devices.iter().any(|d| d.index == u32::from(rule.dev)),
        };
        if !resolved {
            unresolved.push(
                label
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("capture {}", rule.dev)),
            );
        }
    }
    if unresolved.is_empty() {
        (Level::Ok, format!("{} route(s) resolved", rules.len()))
    } else {
        (
            Level::Fail,
            format!(
                "{} route(s) unresolved: {}",
                unresolved.len(),
                unresolved.join(", ")
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// Power probe (`vcgencmd get_throttled`)

pub fn parse_throttled(output: &str) -> Option<u64> {
    for token in output.split_whitespace() {
        let Some(value) = token.strip_prefix("throttled=") else {
            continue;
        };
        let hex = value
            .strip_prefix("0x")
            .or_else(|| value.strip_prefix("0X"))?;
        return u64::from_str_radix(hex.trim(), 16).ok();
    }
    None
}

const THROTTLE_BITS: [(u32, &str); 8] = [
    (0, "under-voltage now"),
    (1, "frequency capped now"),
    (2, "throttled now"),
    (3, "soft temperature limit now"),
    (16, "under-voltage occurred"),
    (17, "frequency capped occurred"),
    (18, "throttled occurred"),
    (19, "soft temperature limit occurred"),
];

pub fn throttle_detail(bits: u64) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut known: u64 = 0;
    for (bit, label) in THROTTLE_BITS {
        known |= 1u64 << bit;
        if bits & (1u64 << bit) != 0 {
            parts.push(label);
        }
    }
    let unknown = bits & !known;
    if parts.is_empty() {
        format!("bits 0x{bits:x}")
    } else if unknown != 0 {
        format!("{}, other bits 0x{unknown:x}", parts.join(", "))
    } else {
        parts.join(", ")
    }
}

async fn probe_power() -> (Level, String) {
    let work = tokio::task::spawn_blocking(|| {
        std::process::Command::new("vcgencmd")
            .args(["get_throttled"])
            .output()
    });
    match tokio::time::timeout(Duration::from_millis(POWER_TIMEOUT_MS), work).await {
        Ok(Ok(Ok(out))) => {
            if !out.status.success() {
                let code = out
                    .status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "signal".to_string());
                return (Level::Warn, format!("vcgencmd exited {code}"));
            }
            let text = String::from_utf8_lossy(&out.stdout);
            match parse_throttled(&text) {
                Some(0) => (Level::Ok, "throttled=0x0".to_string()),
                Some(bits) => (
                    Level::Warn,
                    format!("throttled=0x{bits:x} ({})", throttle_detail(bits)),
                ),
                None => (
                    Level::Warn,
                    format!("unrecognized vcgencmd output: {}", text.trim()),
                ),
            }
        }
        Ok(Ok(Err(e))) if e.kind() == std::io::ErrorKind::NotFound => {
            (Level::Warn, "vcgencmd unavailable".to_string())
        }
        Ok(Ok(Err(e))) => (Level::Warn, format!("vcgencmd failed: {e}")),
        Ok(Err(e)) => (Level::Warn, format!("vcgencmd probe failed: {e}")),
        Err(_) => (
            Level::Warn,
            format!("vcgencmd timed out after {POWER_TIMEOUT_MS} ms"),
        ),
    }
}

// ---------------------------------------------------------------------------
// Aggregate

pub async fn report(state: &Arc<crate::AppState>) -> HealthReport {
    // Clone everything needed before the first await: no lock is ever held
    // across an await point.
    let rules = {
        let guard = state.routes.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    };
    let listeners = state.audio_listeners.load(Ordering::SeqCst);
    let jack_fut = probe_jack(state.bridge.clone());
    let bridge_fut = probe_bridge(state.seq.clone());
    let state_fut = probe_state_file();
    let power_fut = probe_power();
    let (jack, (bridge_level, bridge_detail), state_probe, (power_level, power_detail)) =
        tokio::join!(jack_fut, bridge_fut, state_fut, power_fut);
    let (ctrldev_level, ctrldev_detail) = ctrldev_check(&state_probe);
    let (decks_level, decks_detail) = deck_check(state_probe.parsed.as_ref());
    let (routes_level, routes_detail) = route_check(&rules, &jack.devices, jack.available);
    let checks = vec![
        Check {
            id: "jack",
            label: "JACK",
            level: jack.level,
            detail: jack.detail,
        },
        Check {
            id: "bridge",
            label: "Bridge",
            level: bridge_level,
            detail: bridge_detail,
        },
        Check {
            id: "ctrldev",
            label: "Controller",
            level: ctrldev_level,
            detail: ctrldev_detail,
        },
        Check {
            id: "decks",
            label: "Decks",
            level: decks_level,
            detail: decks_detail,
        },
        Check {
            id: "routes",
            label: "Routes",
            level: routes_level,
            detail: routes_detail,
        },
        Check {
            id: "audio",
            label: "Audio",
            level: Level::Ok,
            detail: format!("{listeners} listener(s)"),
        },
        Check {
            id: "power",
            label: "Power",
            level: power_level,
            detail: power_detail,
        },
    ];
    let (ok, summary) = summarize(&checks);
    HealthReport {
        ok,
        summary,
        ts: now_secs(),
        checks,
    }
}

/// Convenience wrapper used by the `/api/health` route.
pub async fn report_json(state: &Arc<crate::AppState>) -> Value {
    serde_json::to_value(report(state).await).unwrap_or_else(|_| json!({"ok": false}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(id: &'static str, level: Level) -> Check {
        Check {
            id,
            label: id,
            level,
            detail: String::new(),
        }
    }

    fn device(index: u32, name: &str, aliases: &[&str]) -> MidiDevice {
        MidiDevice {
            index,
            name: name.to_string(),
            aliases: aliases.iter().map(|s| s.to_string()).collect(),
            capture_port: format!("system:midi_capture_{index}"),
            playback_port: format!("system:midi_playback_{index}"),
            connected_to: Vec::new(),
        }
    }

    fn rule(dev: u8, chan: i32, device: Option<&str>) -> RouteRule {
        RouteRule {
            dev,
            lo: 0,
            hi: 127,
            chan,
            device: device.map(str::to_string),
        }
    }

    #[test]
    fn summarize_ok_warn_and_fail() {
        let ok = vec![check("jack", Level::Ok), check("power", Level::Ok)];
        assert_eq!(summarize(&ok), (true, "all systems ok".to_string()));
        let warn = vec![check("jack", Level::Ok), check("power", Level::Warn)];
        assert_eq!(
            summarize(&warn),
            (true, "ok with 1 warning: power".to_string())
        );
        let fail = vec![
            check("jack", Level::Fail),
            check("routes", Level::Warn),
            check("power", Level::Fail),
        ];
        assert_eq!(
            summarize(&fail),
            (false, "2 checks failed: jack, power".to_string())
        );
    }

    #[test]
    fn throttled_output_is_parsed_and_labelled() {
        assert_eq!(parse_throttled("throttled=0x0\n"), Some(0));
        assert_eq!(parse_throttled("throttled=0x50005\n"), Some(0x50005));
        assert_eq!(parse_throttled("garbage\n"), None);
        assert_eq!(parse_throttled(""), None);
        assert_eq!(throttle_detail(0), "bits 0x0");
        let detail = throttle_detail(0x50000);
        assert!(detail.contains("under-voltage occurred"), "{detail}");
        assert!(detail.contains("throttled occurred"), "{detail}");
        let capped = throttle_detail(0x20000);
        assert!(capped.contains("frequency capped occurred"), "{capped}");
        let now = throttle_detail(0x5);
        assert!(now.contains("under-voltage now"), "{now}");
        assert!(now.contains("throttled now"), "{now}");
    }

    #[test]
    fn ctrldev_check_requires_file_zmip_and_devices() {
        let missing = StateProbe::default();
        assert_eq!(ctrldev_check(&missing).0, Level::Fail);

        let invalid = StateProbe {
            exists: true,
            read_error: Some("invalid JSON".to_string()),
            ..StateProbe::default()
        };
        assert_eq!(ctrldev_check(&invalid).0, Level::Fail);

        let no_zmip = StateProbe {
            exists: true,
            parsed: Some(json!({"devices": [{"zmip": 0}], "chains": []})),
            age_secs: Some(1),
            ..StateProbe::default()
        };
        assert_eq!(ctrldev_check(&no_zmip).0, Level::Fail);

        let no_devices = StateProbe {
            exists: true,
            parsed: Some(json!({"zmip": 0, "devices": [], "chains": []})),
            age_secs: Some(1),
            ..StateProbe::default()
        };
        assert_eq!(ctrldev_check(&no_devices).0, Level::Fail);

        let good = StateProbe {
            exists: true,
            parsed: Some(json!({"zmip": 3, "devices": [{"zmip": 0}], "chains": []})),
            age_secs: Some(4),
            read_error: None,
        };
        let (level, detail) = ctrldev_check(&good);
        assert_eq!(level, Level::Ok);
        assert!(detail.contains("age 4s"), "{detail}");
        assert!(detail.contains("1 device(s)"), "{detail}");
        assert!(detail.contains("zmip 3"), "{detail}");
    }

    #[test]
    fn deck_check_fails_empty_warns_duplicates_and_names_decks() {
        assert_eq!(deck_check(None).0, Level::Fail);
        let main_only = json!({"chains": [{"id": 0, "title": "Main", "midi_chan": null}]});
        assert_eq!(deck_check(Some(&main_only)).0, Level::Fail);

        let dupes = json!({"chains": [
            {"id": 0, "title": "Main", "midi_chan": null},
            {"id": 2, "title": "Bells", "midi_chan": 1},
            {"id": 3, "title": "Lead", "midi_chan": 1},
        ]});
        let (level, detail) = deck_check(Some(&dupes));
        assert_eq!(level, Level::Warn);
        assert!(detail.contains("duplicate midi_chan: 1"), "{detail}");
        assert!(detail.contains("Bells ch1"), "{detail}");
        assert!(detail.contains("Lead ch1"), "{detail}");

        let good = json!({"chains": [
            {"id": 0, "title": "Main", "midi_chan": null},
            {"id": 2, "title": "Bells", "midi_chan": 1},
            {"id": 3, "title": "Lead", "midi_chan": 2},
        ]});
        let (level, detail) = deck_check(Some(&good));
        assert_eq!(level, Level::Ok);
        assert!(detail.contains("2 deck(s)"), "{detail}");
        assert!(detail.contains("Bells ch1"), "{detail}");
        assert!(detail.contains("Lead ch2"), "{detail}");
    }

    #[test]
    fn route_check_resolves_alias_name_and_index() {
        let devices = vec![
            device(7, "LPK25", &["USB:1.1.4/LPK25 IN 1", "LPK25"]),
            device(9, "Launchpad X", &[]),
        ];
        // No routes = warn (native routing).
        assert_eq!(route_check(&[], &devices, true).0, Level::Warn);
        // Rule follows stable label through an alias.
        let by_alias = vec![rule(1, 0, Some("LPK25"))];
        assert_eq!(route_check(&by_alias, &devices, true).0, Level::Ok);
        // Label-less rule resolves by capture index.
        let by_index = vec![rule(9, 1, None)];
        assert_eq!(route_check(&by_index, &devices, true).0, Level::Ok);
        // A vanished device fails with its label in the detail.
        let broken = vec![rule(1, 0, Some("LPK25")), rule(2, 1, Some("Keystep"))];
        let (level, detail) = route_check(&broken, &devices, true);
        assert_eq!(level, Level::Fail);
        assert!(detail.contains("Keystep"), "{detail}");
        // A failed JACK probe cannot verify routes (warn; JACK itself fails).
        assert_eq!(route_check(&broken, &devices, false).0, Level::Warn);
    }
}
