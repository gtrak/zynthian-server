# Issue 05 — Watcher and bridge reconnect hardening

**Status:** open
**Depends on:** 03 (coordinate while touching `seq_events`/`main` watchers)

## Objective

Make the push pipeline resilient to inotify overflow and long bridge outages
without noisy logs or redundant file-event work.

## Key decisions

- **inotify overflow/coalescing** (`src/file_watch.rs`):
  - Handle `IN_Q_OVERFLOW` (mask bit, `wd == -1`, empty name): call `on_change`
    so the state/scenes watcher falls back to a full refresh instead of silently
    missing a change.
  - Add a small debounce/coalescer helper or wrapper for metadata/setlist/
    snapshot directory watchers (30–50 ms) so a temp-file + rename sequence and
    multiple directory events publish one `scenes`/`setlist` event. Do not
    debounce `state.json` past the existing state publisher coalescing (30 ms)
    unnecessarily; either centralize coalescing in one helper and test.
  - Keep retry behavior for missing directories but ensure no busy spin; use
    bounded sleep. Tests: existing atomic replace test + tests for debounce
    coalescing and overflow handling hook (inject synthetic event through a
    pure parser helper; avoid needing kernel overflow in test).
- **Bridge subscriber reconnect** (`src/seq_events.rs`):
  - Exponential backoff (e.g. 250 ms → 5 s cap) with jitter optional; reset on
    successful subscribe.
  - Log once on failure-state entry and once on recovery, not every attempt.
  - Keep resync request after reconnect.
- **WS close/lag polish** (`src/main.rs` `ws_events`): treat `Message::Close`
  explicitly, keep watch cleanup in all exit paths, avoid busy loop on malformed
  text frames; verify Ping/Pong behavior with topcoat.
- **AsyncFd deprecation**: check pinned Tokio API for `AsyncFd::register` (the
  current `#[allow(deprecated)]` wrapper is acceptable only if migration is not
  available/stable); record outcome.

## Files

| file | change |
|---|---|
| `src/file_watch.rs` | overflow handling, pure event parser helper, optional debounce helper, tests |
| `src/main.rs` | use debounced watchers; ws_events close/parse polish |
| `src/seq_events.rs` | backoff + state-transition logging; retain resync trigger |
| `docs/ARCHITECTURE.md` / `docs/API.md` | note overflow/debounce/backoff behavior if user-visible in ops |

## Steps

1. Refactor inotify buffer parsing into a pure function `parse_inotify_events` /
   `handle_events(bytes) -> Vec<Action>` so overflow, name matching, `IN_IGNORED`
   and `IN_MOVE_SELF`/`IN_DELETE_SELF` behavior can be unit-tested without
   causing a real kernel overflow. Apply actual overflow trigger in both file and
   dir watchers.
2. Add optional `Debounce` wrapper for callbacks (shared `Arc<Mutex<...>>` or a
   channel/thread coalescer); use for metadata/setlist/snapshots publish events;
   verify no lost trailing event (use `Instant`/timer or periodic thread wake
   model carefully; simpler: watcher thread itself can coalesce reads/events
   over a short window before invoking callback). Keep state watcher semantics
   (state publisher already coalesces 30 ms).
3. Implement reconnect backoff + single-transition logging in `seq_events`;
   expose pure `next_backoff(attempt)` helper for test.
4. Review ws_events message handling; add explicit Close/Ping handling without
   changing watch refcounting.
5. Tests: unit tests for inotify parser/overflow/debounce/reconnect backoff;
   `cargo check --tests`; simulator suite; deploy webui (no bridge change needed);
   live check journal has no reconnect spam after a controlled bridge restart
   (coordinate using issue 06 script if available, otherwise local test);
   verify push recovers after bridge restart and state intact.
6. Update docs/STATUS evidence.

## Verification

- Pure unit tests for parser overflow/name match/debounce/backoff compile and
  their behavior is demonstrated (host `cargo check --tests`; execute via box or
  test harness where possible; record limitation honestly if host linking blocks).
- Live: induce bridge socket unavailable briefly (or use issue 06 test cycle);
  logs show bounded retry/recovery lines; after recovery browser receives push
  events and seq state resyncs.
- No idle polling requests reappear in browser probe; simulator suite passes.
