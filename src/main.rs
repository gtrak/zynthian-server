use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use topcoat::{
    Result,
    context::{Cx, context},
    router::{
        RouterBuilderDirectoryExt, RouterBuilderDiscoverExt, StatusCode,
        content::{Json, websocket::{Message, WebSocketUpgrade}},
        module_router, page, response::Response, route,
    },
    view::{View, view},
};

mod health_api;
mod jack;
mod launchpad;
mod midi;
mod seq_api;
mod seq_rpc;
mod seq_scenes;
mod setlist_api;
mod snapshot_api;
mod tls;
mod vnc;

/// Shared process state.  Stored in the router context (`.with(state)`), read
/// in handlers with `context::<Arc<AppState>>(cx)`.
/// One routing rule: MIDI from capture device `dev` (1-based) is rewritten to
/// `chan` (the target deck's MIDI channel) and injected through our bridge.
/// `lo..=hi` limits the rule to a note range (keyboard split).
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct RouteRule {
    pub dev: u8,
    pub lo: u8,
    pub hi: u8,
    /// Target MIDI channel 0..15, or -1 to pass the device through untouched.
    pub chan: i32,
    /// Stable device label (JACK alias/card name, e.g. `LPK25`) so a rule can
    /// follow the device when a replug/reboot changes rawmidi capture indices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
}

pub struct AppState {
    pub bridge: Arc<jack::JackBridge>,
    /// Client for the GPL addon's `zynseq` RPC socket (`seq_rpc.rs`, MIT).
    pub seq: Arc<seq_rpc::SeqRpc>,
    /// Shared request-id counter for the ctrldev SysEx channel (also used by
    /// the Launchpad surface's idempotent maintenance commands).
    pub cmd_seq: Arc<AtomicUsize>,
    /// Hardware-first Launchpad surface (`launchpad.rs`).
    pub lp: Arc<launchpad::LpHandle>,
    pub audio_tx: tokio::sync::broadcast::Sender<Arc<jack::AudioBlock>>,
    pub audio_listeners: AtomicUsize,
    pub tap_tx: tokio::sync::broadcast::Sender<jack::TapEvent>,
    pub routes: std::sync::Mutex<Vec<RouteRule>>,
    /// Serializes setlist file read-modify-write cycles; never held across a
    /// ctrldev round trip (the restore can take up to 30 s).
    pub setlist: tokio::sync::Mutex<()>,
}

const ROUTES_FILE: &str = "/zynthian/zynthian-my-data/webui-routes.json";

fn load_routes() -> Vec<RouteRule> {
    std::fs::read_to_string(ROUTES_FILE)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_routes(routes: &[RouteRule]) {
    if let Ok(s) = serde_json::to_string_pretty(routes) {
        let _ = std::fs::write(ROUTES_FILE, s);
    }
}

/// Keep persisted route rules attached to the same physical device when JACK's
/// rawmidi capture index changes (hotplug/reboot).  Older rule files have no
/// `device` label; adopt the current device at `dev` once, then follow it by
/// name/alias.
fn reconcile_route_devices(rules: &mut [RouteRule], devices: &[midi::MidiDevice]) -> bool {
    let mut changed = false;
    for r in rules.iter_mut() {
        if r.device.is_none() {
            if let Some(d) = devices.iter().find(|d| d.index == u32::from(r.dev)) {
                r.device = Some(d.name.clone());
                changed = true;
            }
        }
        let Some(name) = r.device.clone() else { continue };
        if let Some(d) = devices.iter().find(|d| {
            d.name.eq_ignore_ascii_case(&name) || d.aliases.iter().any(|a| a.eq_ignore_ascii_case(&name))
        }) {
            let idx = d.index.min(255) as u8;
            if idx != 0 && r.dev != idx {
                r.dev = idx;
                changed = true;
            }
        }
    }
    changed
}

fn rt_route_table(rules: &[RouteRule]) -> jack::RtRouteTable {
    let mut table = jack::RtRouteTable::default();
    for r in rules {
        if r.chan >= 0 && r.chan <= 15 {
            table.set(r.dev, r.chan as u8, r.lo, r.hi);
        }
    }
    table
}

fn reconcile_routes_now(state: &Arc<AppState>) -> bool {
    // No routes => nothing to follow; avoid touching libjack's client socket
    // from the periodic pump task when the native router owns everything.
    if state.routes.lock().unwrap().is_empty() {
        return false;
    }
    let devices = midi::devices(&state.bridge);
    let mut rules = state.routes.lock().unwrap();
    let changed = reconcile_route_devices(&mut rules, &devices);
    if changed {
        save_routes(&rules);
        state.bridge.set_rt_routes(rt_route_table(&rules));
    }
    changed
}

/// Re-assert server-owned input routing with the ctrldev driver: a persisted
/// deck/follow rule means the realtime callback owns that input, so the native
/// Zynthian router must not also forward it (double notes / wrong deck after a
/// Zynthian UI restart or snapshot restore resets `route_chains`).
pub(crate) async fn reapply_device_routes(state: &Arc<AppState>) {
    let devices = midi::devices(&state.bridge);
    let rules = {
        let mut rules = state.routes.lock().unwrap();
        let changed = reconcile_route_devices(&mut rules, &devices);
        let out = rules.clone();
        if changed {
            save_routes(&rules);
        }
        state.bridge.set_rt_routes(rt_route_table(&out));
        out
    };
    if rules.is_empty() {
        return;
    }
    let z = read_zynthian_state();
    let zdevs = z
        .get("devices")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut seen: Vec<u64> = Vec::new();
    for r in rules.iter().filter(|r| r.chan >= 0) {
        let Some(bd) = devices.iter().find(|d| d.index == u32::from(r.dev)) else {
            continue;
        };
        if midi::launchpad_kind(&bd.name) != jack::DeviceKind::None {
            continue;
        }
        let mut zmip: Option<u64> = None;
        for zd in &zdevs {
            let uid = zd.get("uid").and_then(|v| v.as_str()).unwrap_or("");
            let name = zd.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let alias_match = !uid.is_empty() && bd.aliases.iter().any(|a| a == uid);
            if alias_match || name.eq_ignore_ascii_case(&bd.name) {
                zmip = zd.get("zmip").and_then(|v| v.as_u64());
                if zmip.is_some() {
                    break;
                }
            }
        }
        let Some(zmip) = zmip else { continue };
        if seen.contains(&zmip) {
            continue;
        }
        seen.push(zmip);
        let _ = send_ctrl_wait(
            &state.bridge,
            &state.cmd_seq,
            serde_json::json!({"cmd": "unroute", "zmip": zmip, "route": false}),
        )
        .await;
    }
}

impl AppState {
    fn next_cmd_id(&self) -> u64 {
        next_cmd_id(&self.cmd_seq)
    }

    fn listener_added(&self) {
        self.audio_listeners.fetch_add(1, Ordering::SeqCst);
        self.bridge.set_audio_wanted(true);
    }
    fn listener_removed(&self) {
        let prev = self.audio_listeners.fetch_sub(1, Ordering::SeqCst);
        if prev <= 1 {
            self.audio_listeners.store(0, Ordering::SeqCst);
            self.bridge.set_audio_wanted(false);
        }
    }
}

/// Allocate the next ctrldev request id (shared by `/api/cmd`, the deck
/// restore path and the Launchpad surface).
pub(crate) fn next_cmd_id(cmd_seq: &AtomicUsize) -> u64 {
    cmd_seq.fetch_add(1, Ordering::SeqCst) as u64 + 1
}

#[tokio::main]
async fn main() {
    let bridge = match jack::JackBridge::open("webui") {
        Ok(b) => b,
        Err(e) => {
            eprintln!("jack: {e} (is jackd running?)");
            std::process::exit(1);
        }
    };

    if let Err(e) = midi::wire(&bridge) {
        eprintln!("midi wiring: {e}");
        std::process::exit(1);
    }
    if !bridge.ensure_audio_taps() {
        eprintln!("warning: could not tap zynmixer_bus:output_00a/b for monitoring");
    }

    let (audio_tx, _) = tokio::sync::broadcast::channel::<Arc<jack::AudioBlock>>(64);
    let (tap_tx, _) = tokio::sync::broadcast::channel::<jack::TapEvent>(256);
    let initial_routes = load_routes();
    bridge.set_rt_routes(rt_route_table(&initial_routes));
    // The driver echoes the request id back in state.json; after a restart the
    // counter must not reuse ids the stale file still carries.
    let last_id = read_zynthian_state()
        .get("id")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;
    let cmd_seq = Arc::new(AtomicUsize::new(last_id + 1));
    let seq = Arc::new(seq_rpc::SeqRpc::from_env());
    let lp = launchpad::spawn(bridge.clone(), seq.clone(), cmd_seq.clone());
    let state = Arc::new(AppState {
        bridge: bridge.clone(),
        seq,
        cmd_seq,
        lp,
        audio_tx: audio_tx.clone(),
        audio_listeners: AtomicUsize::new(0),
        tap_tx: tap_tx.clone(),
        routes: std::sync::Mutex::new(initial_routes),
        setlist: tokio::sync::Mutex::new(()),
    });
    // Late attach: the Launchpad task is spawned before `AppState` exists and
    // keeps only a `Weak` reference (see `launchpad::LpHandle::attach`), so
    // setlist loads reuse `setlist_api` without a circular ownership cycle.
    state.lp.attach(&state);

    // Pump captured audio from the RT queue into the broadcast channel.
    tokio::spawn({
        let bridge = bridge.clone();
        let tx = audio_tx.clone();
        let state = state.clone();
        async move {
            let mut taps_check = tokio::time::interval(std::time::Duration::from_secs(2));
            // nudge the driver once it has had time to come up (restores decks)
            let _ = tokio::spawn({
                let bridge = bridge.clone();
                async move {
                    for _ in 0..10 {
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        if bridge.send_ctrl("{\"cmd\":\"state\"}") {
                            break;
                        }
                    }
                }
            });
            loop {
                // keep the master-bus taps alive across zynthian restarts
                tokio::select! {
                    _ = taps_check.tick() => {
                        bridge.ensure_audio_taps();
                        let z = read_zynthian_state();
                        if let Some(zmip) = z.get("zmip").and_then(|v| v.as_u64()) {
                            midi::ensure_router_slot(&bridge, zmip as u32);
                        }
                        if reconcile_routes_now(&state) {
                            let s = state.clone();
                            tokio::spawn(async move { reapply_device_routes(&s).await; });
                        }
                        continue;
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_millis(1)) => {}
                }
                // Drain everything the RT thread produced this tick so a
                // scheduling hiccup never becomes a latency backlog.
                let mut any = false;
                while let Some(block) = bridge.poll_audio() {
                    any = true;
                    let _ = tx.send(Arc::new(block));
                }
                if !any {
                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                }
            }
        }
    });

    // Hardware MIDI taps: broadcast to browsers (visual feedback) and apply
    // our routing rules (device/region -> deck channel).
    tokio::spawn({
        let state = state.clone();
        let bridge = bridge.clone();
        async move {
            loop {
                let mut any = false;
                while let Some(ev) = bridge.poll_tap() {
                    any = true;
                    let _ = state.tap_tx.send(ev);
                    state.lp.on_tap(ev);
                }
                if !any {
                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                }
            }
        }
    });

    let public = std::env::var("WEBUI_PUBLIC").unwrap_or_else(|_| "./public".to_string());
    // Keep decks alive across Zynthian UI restarts: whenever the UI comes up
    // empty (only chain 0 = Main) and we have a saved deck list, recreate it.
    tokio::spawn({
        let state = state.clone();
        async move {
            let mut last_try = std::time::Instant::now() - std::time::Duration::from_secs(120);
            // Zynthian's own session restore also runs after a UI start; wait
            // until the UI has stayed empty for a while before we step in.
            let mut empty_since: Option<std::time::Instant> = None;
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                let z = read_zynthian_state();
                if d_count(&z) > 0 {
                    empty_since = None;
                    continue;
                }
                let since = *empty_since.get_or_insert_with(std::time::Instant::now);
                if since.elapsed() < std::time::Duration::from_secs(12) {
                    continue;
                }
                if last_try.elapsed() > std::time::Duration::from_secs(30) {
                    last_try = std::time::Instant::now();
                    restore_decks_once(&state).await;
                    empty_since = None;
                }
            }
        }
    });

    // Re-assert saved device routes once the driver is answering after boot:
    // the native router resets `route_chains` on UI start, and a deck rule
    // must own the input exclusively (our RT callback translates the channel).
    // Only runs when rules exist: don't send SysEx to the driver during an
    // unrelated Zynthian start-up.
    if !state.routes.lock().unwrap().is_empty() {
        tokio::spawn({
            let state = state.clone();
            async move {
                let mut ready = false;
                for _ in 0..45 {
                    // Wait for a populated state snapshot before probing (a
                    // stale file after a webui-only restart still needs the
                    // tagged reply to prove the driver is alive).
                    let z = read_zynthian_state();
                    let has_devs = z
                        .get("devices")
                        .and_then(|d| d.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false);
                    if has_devs && z.get("zmip").is_some() {
                        let z2 = send_cmd_wait(&state, serde_json::json!({"cmd": "state"})).await;
                        if !z2.is_null() {
                            ready = true;
                            break;
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
                if ready {
                    reapply_device_routes(&state).await;
                }
            }
        });
    }

    // Graceful shutdown: hand the Launchpad back to Live mode and let the RT
    // callback flush the SysEx before exiting (systemd sends SIGTERM).
    tokio::spawn({
        let lp = state.lp.clone();
        async move {
            let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
            let term = async {
                match sigterm.as_mut() {
                    Some(sig) => {
                        sig.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term => {}
            }
            eprintln!("launchpad: shutdown signal received");
            // Hard exit bound: if the runtime or a libjack call wedges during
            // teardown, systemd would otherwise SIGKILL us after 90 s (which
            // can leave jackd wedged).  Give the Live-mode SysEx 600 ms.
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(600));
                std::process::exit(0);
            });
            lp.shutdown().await;
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            eprintln!("launchpad: exit (Live mode sent)");
            std::process::exit(0);
        }
    });

    let router = module_router!()
        .discover()
        .public_dir(public)
        .with(state)
        .build();

    let addr = std::env::var("WEBUI_ADDR").unwrap_or_else(|_| "0.0.0.0:8088".to_string());
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| panic!("cannot bind {addr}: {e}"));
    println!("listening on http://{addr}");
    // Same app over HTTPS, when a certificate is available.  A secure context
    // is what enables AudioWorklet + the monitor output-device picker.
    let cert = std::env::var("WEBUI_TLS_CERT")
        .unwrap_or_else(|_| "/zynthian/zynthian-webconf/cert/cert.pem".to_string());
    let key = std::env::var("WEBUI_TLS_KEY")
        .unwrap_or_else(|_| "/zynthian/zynthian-webconf/cert/key.pem".to_string());
    let tls_addr = std::env::var("WEBUI_TLS_ADDR").unwrap_or_else(|_| "0.0.0.0:8443".to_string());
    if std::env::var("WEBUI_TLS").unwrap_or_else(|_| "1".to_string()) != "0" {
        if let (Ok(cert_pem), Ok(key_pem)) = (std::fs::read(&cert), std::fs::read(&key)) {
            match tokio::net::TcpListener::bind(&tls_addr).await {
                Ok(tcp) => match tls::TlsListener::new(tcp, &cert_pem, &key_pem) {
                    Ok(tl) => {
                        println!("listening on https://{tls_addr} (self-signed: accept the warning once)");
                        let router_tls = router.clone();
                        tokio::spawn(async move {
                            let _ = topcoat::serve(tl, router_tls).await;
                        });
                    }
                    Err(e) => eprintln!("tls: {e} (serving plain http only)"),
                },
                Err(e) => eprintln!("tls bind {tls_addr}: {e}"),
            }
        }
    }

    topcoat::serve(listener, router).await.unwrap();
}

// ---------------------------------------------------------------------------
// Pages

#[page]
async fn home(cx: &Cx) -> Result<impl View> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(view! {
        <!DOCTYPE html>
        <html lang="en">
            <head>
                <meta charset="utf-8"/>
                <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/>
                <title>"zynthian webui"</title>
                <link rel="icon" href="data:,"/>
                <link rel="stylesheet" href="/style.css"/>
            </head>
            <body>
                <div id="app">
                    <header id="m-header">
                        <button id="m-deck-pill" type="button" aria-label="Switch deck">
                            <span id="m-deck-dot" class="dot"></span>
                            <span id="m-deck-label" class="m-deck-label">"no deck"</span>
                            <span class="m-chev" aria-hidden="true">"▾"</span>
                        </button>
                        <button id="m-monitor-pill" type="button" aria-label="Monitor settings">
                            <span id="m-mon-icon" aria-hidden="true">"🔇"</span>
                            <span id="m-mon-text" class="m-mon-text">"off"</span>
                        </button>
                        <span id="m-conn-dot" class="m-conn-dot" title="connecting…"></span>
                        <button id="m-fullscreen" class="btn m-icon-btn" type="button" aria-label="Toggle fullscreen" title="Fullscreen">"⛶"</button>
                        <button id="m-panic" class="btn danger" type="button" aria-label="All notes off">"panic"</button>
                    </header>
                    <nav id="m-nav" role="tablist" aria-label="Screens">
                        <button type="button" role="tab" data-mtab="play" aria-selected="true" aria-label="Play">
                            <span class="ico" aria-hidden="true">"▶"</span><span class="lbl">"Play"</span>
                        </button>
                        <button type="button" role="tab" data-mtab="sound" aria-selected="false" aria-label="Sound">
                            <span class="ico" aria-hidden="true">"♪"</span><span class="lbl">"Sound"</span>
                        </button>
                        <button type="button" role="tab" data-mtab="seq" aria-selected="false" aria-label="Sequencer">
                            <span class="ico" aria-hidden="true">"▦"</span><span class="lbl">"Seq"</span>
                        </button>
                        <button type="button" role="tab" data-mtab="mix" aria-selected="false" aria-label="Mixer">
                            <span class="ico" aria-hidden="true">"🎚"</span><span class="lbl">"Mix"</span>
                        </button>
                        <button type="button" role="tab" data-mtab="more" aria-selected="false" aria-label="More">
                            <span class="ico" aria-hidden="true">"⋯"</span><span class="lbl">"More"</span>
                        </button>
                    </nav>
                    <header id="topbar">
                        <span class="brand">"zynthian"</span>
                        <span id="status" class="status">"connecting…"</span>
                        <button id="health-btn" class="btn" type="button" title="system health">"health"</button>
                        <span id="inputs" class="inputs"></span>
                        <span class="spacer"></span>
                        <select id="outdev" class="btn" title="monitor output device" style="display:none"></select>
                        <button id="monitor" class="btn" title="listen to the box output">"🔇 monitor"</button>
                        <span id="latency" class="latency"></span>
                        <select id="bufmode" class="btn" title="monitor jitter buffer">
                            <option value="auto">"auto"</option>
                            <option value="low">"low"</option>
                            <option value="balanced">"balanced"</option>
                            <option value="safe">"safe"</option>
                        </select>
                        <button id="mixer-btn" class="btn" title="mixer">"mixer"</button>
                        <button id="seq-btn" class="btn" title="step sequencer">"steps"</button>
                        <button id="snap-btn" class="btn" title="snapshots and ZS3">"snapshots"</button>
                        <button id="setlist-btn" class="btn" title="performance setlist">"setlist"</button>
                        <button id="screen-btn" class="btn" title="zynthian UI over VNC">"screen"</button>
                        <button id="fullscreen-btn" class="btn" title="Toggle fullscreen" aria-label="Toggle fullscreen">"⛶"</button>
                        <button id="panic" class="btn danger" title="all notes off">"panic"</button>
                    </header>
                    <main id="main">
                        <aside id="decks"></aside>
                        <section id="center">
                            <div id="surface-bar">
                                <div class="surface-tabs">
                                    <button id="surface-keys" class="tab on" title="piano keyboard">"keys"</button>
                                    <button id="surface-pads" class="tab" title="8x8 pads (Launchpad mirror)">"pads"</button>
                                </div>
                                <span id="pad-opts" class="pad-opts"></span>
                                <span id="lp-armed" class="lp-armed"></span>
                                <span class="spacer"></span>
                                <button id="follow-btn" class="tab" title="hardware inputs play the focused deck">"follow focus"</button>
                            </div>
                            <canvas id="surface"></canvas>
                            <div id="rack"></div>
                        </section>
                        <aside id="screen-pane" class="hidden"></aside>
                    </main>
                    <section id="seq" class="panel">
                        <div class="seq-head">
                            <button id="seq-play" class="btn" title="play/stop">"▶"</button>
                            <label class="bpm">"bpm "
                                <input id="seq-bpm" type="number" min="30" max="300" value="120"/>
                            </label>
                            <label class="bpm">"steps "
                                <select id="seq-len">
                                    <option value="16">"16"</option>
                                    <option value="32">"32"</option>
                                    <option value="48">"48"</option>
                                    <option value="64">"64"</option>
                                </select>
                            </label>
                            <div class="seg seq-views" role="tablist" aria-label="Sequencer view">
                                <button id="seq-steps-btn" class="tab on" type="button" role="tab" aria-selected="true">"Steps"</button>
                                <button id="seq-roll-btn" class="tab" type="button" role="tab" aria-selected="false" title="piano roll (focused deck)">"Roll"</button>
                            </div>
                            <button id="seq-clear" class="btn" title="clear pattern">"clear"</button>
                            <span class="spacer"></span>
                            <span id="seq-hint" class="hint">"one row per deck — tap steps to build a pattern"</span>
                        </div>
                        <div id="seq-grid" class="seq-grid"></div>
                    </section>
                    <section id="m-sound" class="m-screen" aria-label="Sound">
                        <div class="m-subtabs" role="tablist" aria-label="Sound sections">
                            <button type="button" role="tab" data-soundtab="presets" aria-selected="true">"Presets"</button>
                            <button type="button" role="tab" data-soundtab="params" aria-selected="false">"Params"</button>
                            <button type="button" role="tab" data-soundtab="fx" aria-selected="false">"FX"</button>
                        </div>
                        <div class="m-screen-body">
                            <div id="m-sound-presets" class="m-pane" role="tabpanel"></div>
                            <div id="m-sound-params" class="m-pane hidden" role="tabpanel"></div>
                            <div id="m-sound-fx" class="m-pane hidden" role="tabpanel"></div>
                        </div>
                    </section>
                    <section id="m-mix" class="m-screen" aria-label="Mixer">
                        <div id="m-mix-body" class="m-screen-body m-mix-body"></div>
                    </section>
                    <section id="m-more" class="m-screen" aria-label="More">
                        <div id="m-more-head" class="m-page-head">
                            <button id="m-more-back" class="btn m-back hidden" type="button" aria-label="Back">"‹"</button>
                            <span id="m-more-title" class="m-page-title">"More"</span>
                        </div>
                        <div id="m-more-body" class="m-screen-body m-more-body"></div>
                    </section>
                    <div id="m-sheet" class="m-sheet hidden" role="dialog" aria-modal="true" aria-labelledby="m-sheet-title">
                        <div id="m-sheet-scrim" class="m-sheet-scrim"></div>
                        <div class="m-sheet-panel">
                            <div class="m-sheet-grip" aria-hidden="true"></div>
                            <div class="m-sheet-head">
                                <b id="m-sheet-title">"Deck"</b>
                                <span class="spacer"></span>
                                <button id="m-sheet-close" class="btn tiny" type="button" aria-label="Close">"✕"</button>
                            </div>
                            <div id="m-sheet-body" class="m-sheet-body"></div>
                        </div>
                    </div>
                    <button id="m-vnc-close" class="btn m-vnc-close" type="button" aria-label="Close screen">"← back"</button>
                    <div id="mixer-overlay" class="overlay hidden"></div>
                    <div id="browser-overlay" class="overlay hidden"></div>
                    <div id="snap-overlay" class="overlay hidden"></div>
                    <div id="setlist-overlay" class="overlay hidden"></div>
                    <div id="health-overlay" class="overlay hidden"></div>
                </div>
                <script type="module" src="/app.js"></script>
            </body>
        </html>
    })
}

// ---------------------------------------------------------------------------
// Audio monitoring: /ws/audio

#[route(GET "/ws/audio")]
async fn ws_audio(cx: &Cx, upgrade: WebSocketUpgrade) -> Result<Response> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    upgrade.on_upgrade(move |mut socket| async move {
        let mut rx = state.audio_tx.subscribe();
        state.listener_added();
        let mut buf: Vec<u8> = Vec::with_capacity(8 + jack::AUDIO_BLOCK * 4);
        loop {
            tokio::select! {
                block = rx.recv() => match block {
                    Ok(blk) => {
                        blk.encode(&mut buf);
                        if socket.send(Message::binary(buf.clone())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                },
                incoming = socket.recv() => match incoming {
                    None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                },
            }
        }
        state.listener_removed();
    })
}

// ---------------------------------------------------------------------------
// MIDI bridge: /ws/midi
//
// Browser -> server (binary):
//   0x01 <midi...>   play the synth (routed to ZynMidiRouter)
//   0x02 <midi...>   send to the MIDI devices (LED feedback, etc.)
//   0x03             panic: all notes off on all channels
// Server -> browser (binary):
//   0x10 <dev:u8> <midi...>   tapped hardware input

fn release_tracked_notes(bridge: &Arc<jack::JackBridge>, notes: &mut midi::ActiveNotes) {
    if notes.is_empty() {
        return;
    }
    for msg in notes.drain_release() {
        bridge.send_synth(&msg);
    }
}

#[route(GET "/ws/midi")]
async fn ws_midi(cx: &Cx, upgrade: WebSocketUpgrade) -> Result<Response> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    upgrade.on_upgrade(move |mut socket| async move {
        let bridge = state.bridge.clone();
        let mut taps = state.tap_tx.subscribe();
        let mut notes = midi::ActiveNotes::new();
        loop {
            tokio::select! {
                incoming = socket.recv() => {
                    match incoming {
                        Some(Ok(Message::Binary(data))) => {
                            if data.is_empty() { continue; }
                            match data[0] {
                                0x01 => {
                                    let payload = &data[1..];
                                    notes.observe(payload);
                                    bridge.send_synth(payload);
                                }
                                0x02 => { bridge.send_dev(&data[1..]); }
                                0x03 => {
                                    release_tracked_notes(&bridge, &mut notes);
                                    panic_all(&bridge);
                                }
                                0x04 => { bridge.send_dev_sysex(&data[1..]); }
                                _ => {}
                            }
                        }
                        Some(Ok(Message::Text(t))) => {
                            if t.contains("panic") {
                                release_tracked_notes(&bridge, &mut notes);
                                panic_all(&bridge);
                            }
                        }
                        Some(Ok(_)) => {}
                        _ => break,
                    }
                }
                ev = taps.recv() => match ev {
                    Ok(ev) => {
                        let mut msg = Vec::with_capacity(2 + ev.pkt.len as usize);
                        msg.push(0x10);
                        msg.push(ev.dev);
                        msg.extend_from_slice(ev.pkt.as_slice());
                        if socket.send(Message::binary(msg)).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                },
            }
        }
        // Every exit path (close, error, failed send) releases tracked notes
        // before the blanket panic, so no browser note can stick.
        release_tracked_notes(&bridge, &mut notes);
        panic_all(&bridge);
    })
}

fn panic_all(bridge: &Arc<jack::JackBridge>) {
    for ch in 0..16u8 {
        bridge.send_synth(&[0xB0 | ch, 123, 0]); // all notes off
        bridge.send_synth(&[0xB0 | ch, 120, 0]); // all sound off
        bridge.send_dev(&[0xB0 | ch, 123, 0]);
    }
}

/// Send CC 123/120 on one deck channel (used when a route stops feeding it).
fn panic_channel(bridge: &Arc<jack::JackBridge>, chan: u8) {
    let chan = chan & 0x0F;
    bridge.send_synth(&[0xB0 | chan, 123, 0]); // all notes off
    bridge.send_synth(&[0xB0 | chan, 120, 0]); // all sound off
}

/// Existing rules on `dev` whose deck channel disappears or changes when the
/// rule is replaced by `new_chan` (`None` = rule removed / pass-through).
fn old_route_channels(rules: &[RouteRule], dev: u8, new_chan: Option<i32>) -> Vec<u8> {
    let mut out = Vec::new();
    for rule in rules.iter().filter(|r| r.dev == dev) {
        if !(0..=15).contains(&rule.chan) || new_chan == Some(rule.chan) {
            continue;
        }
        let chan = rule.chan as u8;
        if !out.contains(&chan) {
            out.push(chan);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Built-in VNC: /ws/vnc  (RFB proxy, auth handled server-side)

#[route(GET "/ws/vnc")]
async fn ws_vnc(cx: &Cx, upgrade: WebSocketUpgrade) -> Result<Response> {
    let _ = cx;
    upgrade.on_upgrade(|socket| async move {
        vnc::serve_client(socket).await;
    })
}

// ---------------------------------------------------------------------------
// Zynthian state + control RPC
//
// The ctrldev driver (running inside the Zynthian UI process) writes a state
// snapshot to ZSTATE_FILE after every command; commands go out as SysEx on our
// virtual MIDI device.

pub(crate) const ZSTATE_FILE: &str = "/tmp/zynthian-webui/state.json";
const DECKS_FILE: &str = "/zynthian/zynthian-my-data/webui-decks.json";

pub(crate) fn read_zynthian_state() -> serde_json::Value {
    match std::fs::read_to_string(ZSTATE_FILE) {
        Ok(s) => serde_json::from_str(&s).unwrap_or(serde_json::Value::Null),
        Err(_) => serde_json::Value::Null,
    }
}

/// Send one command to the driver and wait for its id-tagged state reply.
async fn send_cmd_wait(state: &Arc<AppState>, cmd: serde_json::Value) -> serde_json::Value {
    send_ctrl_wait(&state.bridge, &state.cmd_seq, cmd).await
}

/// Send one ctrldev command (SysEx on our virtual MIDI device, no HTTP) and
/// wait for the state reply tagged with its request id.  Shared with the
/// Launchpad mixer actions in `launchpad.rs`.
pub(crate) async fn send_ctrl_wait(
    bridge: &Arc<jack::JackBridge>,
    cmd_seq: &AtomicUsize,
    cmd: serde_json::Value,
) -> serde_json::Value {
    let id = next_cmd_id(cmd_seq);
    let mut cmd = cmd;
    if let Some(o) = cmd.as_object_mut() {
        o.insert("id".into(), serde_json::json!(id));
    }
    let text = serde_json::to_string(&cmd).unwrap_or_default();
    if !bridge.send_ctrl(&text) {
        return serde_json::Value::Null;
    }
    for _ in 0..150 {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let z = read_zynthian_state();
        if z.get("id").and_then(|v| v.as_u64()) == Some(id) {
            return z;
        }
    }
    serde_json::Value::Null
}

/// Recreate the saved decks on the box.
///
/// Done here (not inside the Zynthian UI process) because each command then
/// takes the same safe path the browser uses: one command at a time, each
/// clearing the busy splash.  Zynthian's own last-state restore is broken on
/// this box (zynseq UTF-8 bug), so we own this little persistence layer.
async fn restore_decks_once(state: &Arc<AppState>) {
    // The deck file is the source of truth.  If it is unreadable/corrupt
    // (but not an explicit empty list), fall back to the previous good copy.
    let mut saved = read_json_file(DECKS_FILE);
    if saved.get("decks").and_then(|d| d.as_array()).is_none() {
        saved = read_json_file(&format!("{}.bak", DECKS_FILE));
    }
    let decks = match saved.get("decks").and_then(|d| d.as_array()) {
        Some(d) if !d.is_empty() => d.clone(),
        _ => return,
    };
    // Wait until the driver answers at all (the UI takes ~15 s to start).
    let mut alive = false;
    for _ in 0..40 {
        let z = send_cmd_wait(state, serde_json::json!({"cmd": "state"})).await;
        if !z.is_null() {
            alive = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
    if !alive {
        return;
    }

    // Never create a duplicate lane: Zynthian's own (partial) session restore
    // may already have restored some channels, and repeated restores can race
    // it.  One deck per MIDI channel; skip channels that exist already.
    let mut present = deck_channels(&send_cmd_wait(state, serde_json::json!({"cmd": "state"})).await);
    let mut seen = Vec::new();
    for d in decks {
        let Some(want) = d.get("midi_chan").and_then(|v| v.as_i64()) else {
            continue;
        };
        if seen.contains(&want) {
            continue; // duplicate entry in the saved file
        }
        seen.push(want);
        if present.contains(&want) {
            continue; // restored by Zynthian or a previous pass
        }
        let engine = d.get("engine").and_then(|v| v.as_str()).unwrap_or("ZY");
        let mut cmd = serde_json::json!({"cmd": "add_chain", "engine": engine, "restore": true});
        cmd["midi_chan"] = serde_json::json!(want);
        if let Some(t) = d.get("title").and_then(|v| v.as_str()) {
            cmd["title"] = serde_json::json!(t);
        }
        let z = send_cmd_wait(state, cmd).await;
        present = deck_channels(&z);
        // find the chain with that midi channel
        let chain_id = z
            .get("chains")
            .and_then(|c| c.as_array())
            .and_then(|cs| {
                cs.iter()
                    .find(|c| c.get("midi_chan").and_then(|v| v.as_i64()) == Some(want)
                        && c.get("id").and_then(|v| v.as_i64()).unwrap_or(0) != 0)
                    .and_then(|c| c.get("id"))
                    .and_then(|v| v.as_i64())
            });
        let Some(chain_id) = chain_id else { continue };
        let ok = z
            .get("chains")
            .and_then(|c| c.as_array())
            .and_then(|cs| {
                cs.iter().find(|c| c.get("id").and_then(|v| v.as_i64()) == Some(chain_id))
            })
            .map(|c| {
                c.get("processors")
                    .and_then(|p| p.as_array())
                    .map(|ps| ps.iter().any(|p| p.get("kind").and_then(|k| k.as_str()) == Some("synth")))
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        if !ok {
            println!("restore: deck {chain_id} has no instrument, removing it");
            send_cmd_wait(
                state,
                serde_json::json!({"cmd": "remove_chain", "chain_id": chain_id, "restore": true}),
            )
            .await;
            continue;
        }
        // A record with a real preset name gets recalled; engines like
        // ZynAddSubFX store preset_index=0 with preset_name=null, where
        // set_preset would fail (unresolved preset path).
        let preset_name = d.get("preset_name").and_then(|v| v.as_str()).unwrap_or("");
        if !preset_name.is_empty() && d.get("preset_index").and_then(|v| v.as_i64()).is_some() {
            let idx = d.get("preset_index").and_then(|v| v.as_i64()).unwrap_or(0);
            let bank = d.get("bank").and_then(|v| v.as_i64()).unwrap_or(0);
            send_cmd_wait(
                state,
                serde_json::json!({
                    "cmd": "set_preset", "chain_id": chain_id, "bank": bank, "index": idx,
                    "restore": true
                }),
            )
            .await;
        }
        let mut mix = serde_json::json!({"cmd": "mixer", "chain_id": chain_id, "restore": true});
        let mut any = false;
        for k in ["level", "balance"] {
            if let Some(v) = d.get(k).and_then(|v| v.as_f64()) {
                mix[k] = serde_json::json!(v);
                any = true;
            }
        }
        if let Some(v) = d.get("mute").and_then(|v| v.as_bool()) {
            mix["mute"] = serde_json::json!(v);
            any = true;
        }
        if any {
            send_cmd_wait(state, mix).await;
        }
    }
    println!("restored {} deck(s)", d_count(&read_zynthian_state()));
}

/// MIDI channels that already have a (non-main) chain in the ctrldev state.
fn deck_channels(z: &serde_json::Value) -> Vec<i64> {
    z.get("chains")
        .and_then(|c| c.as_array())
        .map(|cs| {
            cs.iter()
                .filter(|c| c.get("id").and_then(|v| v.as_i64()).unwrap_or(0) != 0)
                .filter_map(|c| c.get("midi_chan").and_then(|v| v.as_i64()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

fn d_count(z: &serde_json::Value) -> usize {
    z.get("chains")
        .and_then(|c| c.as_array())
        .map(|a| a.iter().filter(|c| c.get("id").and_then(|v| v.as_i64()).unwrap_or(0) != 0).count())
        .unwrap_or(0)
}

#[route(POST "/api/cmd")]
async fn api_cmd(
    cx: &Cx,
    topcoat::router::content::Json(cmd): topcoat::router::content::Json<serde_json::Value>,
) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let id = state.next_cmd_id();
    let mut cmd = cmd;
    if let Some(obj) = cmd.as_object_mut() {
        obj.insert("id".into(), serde_json::json!(id));
    }
    let text = serde_json::to_string(&cmd).unwrap_or_default();
    let sent = state.bridge.send_ctrl(&text);

    // The driver rewrites state.json after the command, tagged with our id.
    // Poll for it: some commands (adding an engine) take a few hundred ms.
    let mut z = serde_json::Value::Null;
    for _ in 0..150 {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        z = read_zynthian_state();
        if z.get("id").and_then(|v| v.as_u64()) == Some(id) {
            break;
        }
    }
    Ok(topcoat::router::content::Json(serde_json::json!({
        "sent": sent,
        "id": id,
        "zynthian": z,
    })))
}

fn read_json_file(path: &str) -> serde_json::Value {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).unwrap_or(serde_json::Value::Null),
        Err(_) => serde_json::Value::Null,
    }
}

/// Catalog files written by the ctrldev driver on request:
///   /api/engines   engine catalogue
///   /api/banks     banks of the focused chain's synth
///   /api/presets   presets of the requested bank
topcoat::router::path_param!(kind);

#[route(GET "/api/catalog/{kind}")]
async fn api_catalog(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let kind: &str = kind(cx);
    let path = match kind {
        "engines" => "/tmp/zynthian-webui/engines.json",
        "banks" => "/tmp/zynthian-webui/banks.json",
        "presets" => "/tmp/zynthian-webui/presets.json",
        _ => "",
    };
    if path.is_empty() {
        return Ok(topcoat::router::content::Json(serde_json::Value::Null));
    }
    Ok(topcoat::router::content::Json(read_json_file(path)))
}

// ---------------------------------------------------------------------------
// Device routing API (assign a physical device / note region to a deck)

#[route(GET "/api/routes")]
async fn api_routes_get(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let rules = state.routes.lock().unwrap().clone();
    Ok(topcoat::router::content::Json(serde_json::json!({ "routes": rules })))
}

#[derive(serde::Deserialize)]
struct RouteReq {
    dev: u8,
    #[serde(default)]
    lo: Option<u8>,
    #[serde(default)]
    hi: Option<u8>,
    #[serde(default)]
    chan: Option<i32>,
    #[serde(default)]
    clear: bool,
}

#[route(POST "/api/routes")]
async fn api_routes_set(
    cx: &Cx,
    topcoat::router::content::Json(req): topcoat::router::content::Json<RouteReq>,
) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    // Resolve the stable device label before taking the rules lock (JACK port
    // queries block and must not run under our state mutex).
    let device_label = if !req.clear && req.chan.is_some() {
        let devices = midi::devices(&state.bridge);
        devices
            .iter()
            .find(|d| d.index == u32::from(req.dev))
            .map(|d| d.name.clone())
    } else {
        None
    };
    let (out, panic_chans) = {
        let mut rules = state.routes.lock().unwrap_or_else(|e| e.into_inner());
        let new_chan = if req.clear { None } else { req.chan };
        let panic_chans = if req.clear || req.chan.is_some() {
            old_route_channels(&rules, req.dev, new_chan)
        } else {
            Vec::new()
        };
        if req.clear {
            rules.retain(|r| r.dev != req.dev);
        } else if let Some(chan) = req.chan {
            rules.retain(|r| r.dev != req.dev);
            rules.push(RouteRule {
                dev: req.dev,
                lo: req.lo.unwrap_or(0),
                hi: req.hi.unwrap_or(127),
                chan,
                device: device_label,
            });
        }
        save_routes(&rules);
        state.bridge.set_rt_routes(rt_route_table(&rules));
        (rules.clone(), panic_chans)
    };
    for chan in panic_chans {
        panic_channel(&state.bridge, chan);
    }
    reapply_device_routes(&state).await;
    Ok(topcoat::router::content::Json(serde_json::json!({ "routes": out })))
}

// ---------------------------------------------------------------------------
// Launchpad surface mirror/remote (hardware-first: the Rust service owns the
// Launchpad; the browser pads view reads this state and posts actions).

#[route(GET "/api/lp/state")]
async fn api_lp_state(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(topcoat::router::content::Json(state.lp.view()))
}

#[route(POST "/api/lp/action")]
async fn api_lp_action(
    cx: &Cx,
    Json(action): Json<serde_json::Value>,
) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(topcoat::router::content::Json(state.lp.action(action).await))
}

// ---------------------------------------------------------------------------
// Health / panic API

#[route(GET "/api/health")]
async fn api_health(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(topcoat::router::content::Json(
        health_api::report_json(&state).await,
    ))
}

#[route(POST "/api/panic")]
async fn api_panic(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    panic_all(&state.bridge);
    Ok(topcoat::router::content::Json(serde_json::json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// State/inspection API

#[route(GET "/api/state")]
async fn api_state(cx: &Cx) -> Result<topcoat::router::content::Json<serde_json::Value>> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let devices = midi::devices(&state.bridge);
    let ports: Vec<String> = state
        .bridge
        .list_midi_ports()
        .into_iter()
        .map(|p| p.name)
        .collect();
    Ok(topcoat::router::content::Json(serde_json::json!({
        "midi_slot": midi::current_slot(&state.bridge),
        "audio_listeners": state.audio_listeners.load(Ordering::SeqCst),
        "devices": devices,
        "ports": ports,
        "zynthian": read_zynthian_state(),
    })))
}

// ---------------------------------------------------------------------------
// Sequencer API: engine-backed view + edits over the zynthian-bridge RPC.
//
// Deck -> engine mapping (scene 0 / phrase = scene row / sequence = midi_chan /
// track 0 / position 0); request bodies, scene metadata and response shapes are
// documented in `seq_api.rs`, `seq_scenes.rs`, `seq_rpc.rs` and `docs/API.md`.

type JsonReply = (StatusCode, Json<serde_json::Value>);

// Snapshots + ZS3, orchestrated by Zynthian's state_manager through the
// ctrldev driver.  Request/response shapes, timeouts and error mapping are
// documented in `snapshot_api.rs`.

#[route(GET "/api/snapshots")]
async fn api_snapshots(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::list(&state).await))
}

#[route(POST "/api/snapshots/save")]
async fn api_snapshot_save(
    cx: &Cx,
    Json(body): Json<serde_json::Value>,
) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::save(&state, body).await))
}

#[route(POST "/api/snapshots/load")]
async fn api_snapshot_load(
    cx: &Cx,
    Json(body): Json<serde_json::Value>,
) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::load(&state, body).await))
}

#[route(POST "/api/zs3/save")]
async fn api_zs3_save(
    cx: &Cx,
    Json(body): Json<serde_json::Value>,
) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::zs3_save(&state, body).await))
}

#[route(POST "/api/zs3/load")]
async fn api_zs3_load(
    cx: &Cx,
    Json(body): Json<serde_json::Value>,
) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::zs3_load(&state, body).await))
}

#[route(POST "/api/zs3/next")]
async fn api_zs3_next(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::zs3_step(&state, true).await))
}

#[route(POST "/api/zs3/prev")]
async fn api_zs3_prev(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(snapshot_api::reply(snapshot_api::zs3_step(&state, false).await))
}

// Setlist: ordered snapshots/ZS3 for performance recall, persisted in
// `/zynthian/zynthian-my-data/webui-setlist.json`.  Request/response shapes,
// persistence rules and error mapping are documented in `setlist_api.rs`.
// POST bodies are read as text so malformed JSON answers a JSON 400 instead of
// the extractor's plain-text rejection.

#[route(GET "/api/setlist")]
async fn api_setlist(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::get(&state).await))
}

#[route(POST "/api/setlist/add")]
async fn api_setlist_add(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::add(&state, &body).await))
}

#[route(POST "/api/setlist/remove")]
async fn api_setlist_remove(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::remove(&state, &body).await))
}

#[route(POST "/api/setlist/move")]
async fn api_setlist_move(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::move_entry(&state, &body).await))
}

#[route(POST "/api/setlist/load")]
async fn api_setlist_load(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::load(&state, &body).await))
}

#[route(POST "/api/setlist/next")]
async fn api_setlist_next(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::step(&state, true).await))
}

#[route(POST "/api/setlist/prev")]
async fn api_setlist_prev(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(setlist_api::reply(setlist_api::step(&state, false).await))
}

#[route(GET "/api/seq/state")]
async fn api_seq_state(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::state(&state.seq).await))
}

#[route(GET "/api/seq/playhead")]
async fn api_seq_playhead(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let query = topcoat::router::request::uri(cx).query();
    let result = match seq_api::parse_phrase_query(query) {
        Ok(None) => seq_api::playhead(&state.seq).await,
        Ok(Some(phrase)) => seq_api::playhead_for_phrase(&state.seq, phrase).await,
        Err(err) => Err(err),
    };
    Ok(seq_api::reply(result))
}

#[route(POST "/api/seq/tempo")]
async fn api_seq_tempo(cx: &Cx, Json(req): Json<seq_api::TempoReq>) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::set_tempo(&state.seq, req.bpm).await))
}

#[route(POST "/api/seq/transport")]
async fn api_seq_transport(cx: &Cx, Json(req): Json<seq_api::TransportReq>) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::transport(&state.seq, &req.action).await))
}

#[route(POST "/api/seq/note")]
async fn api_seq_note(cx: &Cx, Json(req): Json<seq_api::NoteReq>) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::note(&state.seq, &req).await))
}

#[route(POST "/api/seq/clear")]
async fn api_seq_clear(cx: &Cx, Json(req): Json<seq_api::ClearReq>) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::clear(&state.seq, &req).await))
}

#[route(POST "/api/seq/length")]
async fn api_seq_length(cx: &Cx, Json(req): Json<seq_api::LengthReq>) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::length(&state.seq, &req).await))
}

// Scenes (phrase rows): CRUD, launch/stop, undo/redo and timing controls.
// Request/response shapes and engine semantics are documented in
// `seq_scenes.rs`, `seq_api.rs` and `docs/API.md`.

#[route(GET "/api/seq/scenes")]
async fn api_seq_scenes(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::scenes(&state.seq).await))
}

topcoat::router::path_param!(index);

#[route(GET "/api/seq/scene/{index}")]
async fn api_seq_scene(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let result = match seq_scenes::parse_index_str(index(cx)) {
        Ok(index) => seq_scenes::scene_state(&state.seq, index).await,
        Err(err) => Err(err),
    };
    Ok(seq_api::reply(result))
}

#[route(POST "/api/seq/scene/add")]
async fn api_seq_scene_add(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::add(&state.seq, &body).await))
}

#[route(POST "/api/seq/scene/duplicate")]
async fn api_seq_scene_duplicate(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::duplicate(&state.seq, &body).await))
}

#[route(POST "/api/seq/scene/remove")]
async fn api_seq_scene_remove(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::remove(&state.seq, &body).await))
}

#[route(POST "/api/seq/scene/rename")]
async fn api_seq_scene_rename(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::rename(&state.seq, &body).await))
}

#[route(POST "/api/seq/scene/play")]
async fn api_seq_scene_play(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::play(&state.seq, &body).await))
}

#[route(POST "/api/seq/scene/stop")]
async fn api_seq_scene_stop(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_scenes::stop(&state.seq).await))
}

#[route(POST "/api/seq/undo")]
async fn api_seq_undo(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::undo(&state.seq, &body).await))
}

#[route(POST "/api/seq/redo")]
async fn api_seq_redo(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::redo(&state.seq, &body).await))
}

#[route(GET "/api/seq/timing")]
async fn api_seq_timing(cx: &Cx) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::timing(&state.seq).await))
}

#[route(POST "/api/seq/timing")]
async fn api_seq_set_timing(cx: &Cx, body: String) -> Result<JsonReply> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    Ok(seq_api::reply(seq_api::set_timing(&state.seq, &body).await))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(dev: u8, chan: i32) -> RouteRule {
        RouteRule {
            dev,
            lo: 0,
            hi: 127,
            chan,
            device: None,
        }
    }

    #[test]
    fn old_route_channels_cover_removed_and_changed_deck_rules() {
        let rules = vec![rule(1, 2)];
        assert_eq!(old_route_channels(&rules, 1, Some(2)), Vec::<u8>::new());
        assert_eq!(old_route_channels(&rules, 1, Some(3)), vec![2]);
        assert_eq!(old_route_channels(&rules, 1, None), vec![2]);
        assert_eq!(old_route_channels(&rules, 2, None), Vec::<u8>::new());
        // Pass-through rules (chan -1) never owned a deck channel.
        let passthrough = vec![rule(1, -1)];
        assert_eq!(old_route_channels(&passthrough, 1, Some(3)), Vec::<u8>::new());
    }
}
