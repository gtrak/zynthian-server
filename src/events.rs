//! Server->browser push event bus plus per-phrase watch registry.
//!
//! Everything that used to be polled by the SPA or by background Rust tasks
//! publishes here instead:
//!
//! * `{"type":"state","state": <raw /api/state reply>}` — Zynthian state file
//!   or JACK device graph changed (the state file watcher and JACK callbacks).
//! * `{"type":"lp","state": <raw /api/lp/state>}` / `{"type":"mpk",...}` —
//!   Launchpad / MPK view changed.
//! * `{"type":"seq","phrase":N,"state": <raw SeqStateView>|"error":...}` —
//!   engine mutation (from the bridge `subscribe` stream) recomputed once for
//!   every watched phrase.
//! * `{"type":"playhead","phrase":N,"view": <raw SeqPlayheadView>}` — transport
//!   anchor pushed on changes and at 4 Hz while playing.
//! * `{"type":"record","status": <raw /api/seq/record reply>}` — take status
//!   changed (start/stop/cancel or a captured note event).
//! * `{"type":"arrangement","view": <raw arrangement view>}` — arrangement
//!   save/play/stop and runner scene advances.
//! * `{"type":"scenes"}` — scene metadata file changed.
//!
//! The bus is process-global: `events::publish` works from any module without
//! threading an `Arc` through every existing helper signature, and tests that
//! never subscribe simply drop the values.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::Value;
use tokio::sync::{Notify, broadcast};

pub struct EventBus {
    tx: broadcast::Sender<Value>,
    /// Phrase rows that have at least one consumer.  Phrase 0 is always
    /// watched internally (Launchpad engine/playhead cache and the default
    /// browser scene).
    watches: Mutex<HashMap<u8, usize>>,
    seq_refresh: Notify,
    playhead_refresh: Notify,
}

impl EventBus {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        let mut watches = HashMap::new();
        watches.insert(0u8, 1);
        Self {
            tx,
            watches: Mutex::new(watches),
            seq_refresh: Notify::new(),
            playhead_refresh: Notify::new(),
        }
    }

    pub fn publish(&self, value: Value) {
        let _ = self.tx.send(value);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.tx.subscribe()
    }

    /// Add a browser subscription for `phrase`; returns true when it was not
    /// watched before (the caller can trigger an initial push if desired).
    pub fn add_watch(&self, phrase: u8) -> bool {
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        let count = watches.entry(phrase).or_insert(0);
        let first = *count == 0;
        *count = count.saturating_add(1);
        first
    }

    /// Drop one browser subscription for `phrase`.  The internal watch on
    /// phrase 0 is permanent.
    pub fn remove_watch(&self, phrase: u8) {
        if phrase == 0 {
            return;
        }
        let mut watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = watches.get_mut(&phrase) {
            if *count > 1 {
                *count -= 1;
            } else {
                watches.remove(&phrase);
            }
        }
    }

    pub fn watched_phrases(&self) -> Vec<u8> {
        let watches = self.watches.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<u8> = watches.keys().copied().collect();
        out.sort_unstable();
        out
    }

    pub fn request_seq_refresh(&self) {
        self.seq_refresh.notify_one();
    }

    pub fn request_playhead_refresh(&self) {
        self.playhead_refresh.notify_one();
    }

    pub async fn seq_refresh_notified(&self) {
        self.seq_refresh.notified().await;
    }

    pub async fn playhead_refresh_notified(&self) {
        self.playhead_refresh.notified().await;
    }
}

static BUS: OnceLock<EventBus> = OnceLock::new();

pub fn bus() -> &'static EventBus {
    BUS.get_or_init(EventBus::new)
}

pub fn publish(value: Value) {
    bus().publish(value);
}

pub fn subscribe() -> broadcast::Receiver<Value> {
    bus().subscribe()
}

pub fn add_watch(phrase: u8) -> bool {
    bus().add_watch(phrase)
}

pub fn remove_watch(phrase: u8) {
    bus().remove_watch(phrase)
}

pub fn watched_phrases() -> Vec<u8> {
    bus().watched_phrases()
}

pub fn request_seq_refresh() {
    bus().request_seq_refresh();
}

pub fn request_playhead_refresh() {
    bus().request_playhead_refresh();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn watch_registry_keeps_phrase_zero_permanently() {
        let bus = EventBus::new();
        assert_eq!(bus.watched_phrases(), vec![0]);
        assert!(bus.add_watch(3));
        assert!(!bus.add_watch(3));
        assert_eq!(bus.watched_phrases(), vec![0, 3]);
        bus.remove_watch(3);
        assert_eq!(bus.watched_phrases(), vec![0, 3]);
        bus.remove_watch(3);
        assert_eq!(bus.watched_phrases(), vec![0]);
        bus.remove_watch(0);
        assert_eq!(bus.watched_phrases(), vec![0]);
    }

    #[tokio::test]
    async fn subscribers_receive_published_events() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        bus.publish(json!({"type": "lp"}));
        assert_eq!(rx.recv().await.unwrap(), json!({"type": "lp"}));
    }
}
