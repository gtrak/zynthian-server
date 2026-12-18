// SPDX-License-Identifier: GPL-3.0-or-later
//
// Copyright (C) 2026 the zynthian-webui contributors
//
// zynthian-bridge — the GPL addon for the zynthian-webui instrument.
//
// This binary is a **separate process** and is never linked into the MIT
// zynthian-webui server: it is the only place where GPL native code (the
// zynseq sequencer engine, later zynmixer/zyncore) is linked, which keeps the
// main crate's MIT licence boundary intact.  See ../../NOTICE and README.md.
//
// Issue 02: the daemon owns Zynthian's `zynseq` engine (JACK client `zynseq`)
// and serves the documented Unix-socket RPC (PROTOCOL.md) that the native UI
// shim (issue 03) and the MIT web client (issue 04) drive it through.

mod ffi;
mod protocol;
mod server;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use tokio::net::UnixListener;

/// JACK client name of the engine.  Zynthian's `zynautoconnect` wires
/// `zynseq:output` to `ZynMidiRouter:step_in` by that name, so it must stay
/// exactly `zynseq` and no other process may register it.
const ENGINE_CLIENT: &str = "zynseq";

const SOCK_DIR: &str = "/run/zynthian-bridge";
const SOCK_PATH: &str = "/run/zynthian-bridge/seq.sock";

#[tokio::main]
async fn main() {
    // The engine, once, before serving anything: libzynseq is C++ with global
    // state, and its `init()` registers the JACK client the whole box keys on.
    match ffi::init_engine(ENGINE_CLIENT) {
        Ok(ports) => println!(
            "zynseq: init(\"{ENGINE_CLIENT}\") ok — JACK ports: {}",
            ports.join(" ")
        ),
        Err(e) => {
            // Fail fast: systemd (BindsTo=jack2.service, Restart=always) will
            // bring us back once jackd is there.
            eprintln!("zynseq: {e}");
            std::process::exit(1);
        }
    }

    // ZYNTHIAN_BRIDGE_SOCK lets the tests (and a second instance on a private
    // socket) run without systemd's RuntimeDirectory.
    let path =
        std::env::var("ZYNTHIAN_BRIDGE_SOCK").unwrap_or_else(|_| SOCK_PATH.to_string());
    let listener = match bind_socket(&path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("bridge: cannot listen on {path}: {e}");
            std::process::exit(1);
        }
    };

    let server = server::Server::new();
    server::spawn_pump(server.clone());
    server::spawn_notifier(server.clone());
    println!(
        "zynthian-bridge {} listening on {path}",
        env!("CARGO_PKG_VERSION")
    );

    tokio::select! {
        _ = server::accept_loop(server.clone(), listener) => {}
        _ = shutdown_signal() => println!("bridge: signal received, shutting down"),
    }

    // systemd's RuntimeDirectory removes /run/zynthian-bridge on stop; when run
    // by hand, do not leave a stale socket behind.
    let _ = std::fs::remove_file(&path);
}

/// Create the socket directory if needed, drop a stale socket left by a crash
/// and bind with the documented permissions (dir 0755, socket 0660).
fn bind_socket(path: &str) -> std::io::Result<UnixListener> {
    let p = Path::new(path);
    if let Some(dir) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
        if !dir.exists() {
            std::fs::create_dir_all(dir)?;
        }
        // Only our own /run directory is ours to tighten: a test override like
        // ZYNTHIAN_BRIDGE_SOCK=/tmp/seq.sock must not chmod a shared directory.
        if dir == Path::new(SOCK_DIR) {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    if p.exists() {
        std::fs::remove_file(p)?;
    }
    let listener = UnixListener::bind(p)?;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o660))?;
    Ok(listener)
}

/// SIGTERM (systemd stop) or SIGINT (^C when run by hand).
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    match signal(SignalKind::terminate()) {
        Ok(mut term) => {
            tokio::select! {
                _ = term.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
        }
        Err(e) => eprintln!("bridge: cannot install SIGTERM handler: {e}"),
    }
}
