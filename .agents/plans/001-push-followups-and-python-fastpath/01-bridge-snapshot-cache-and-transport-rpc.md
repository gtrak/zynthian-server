# Issue 01 — Bridge snapshot cache + `getTransportSnapshot` RPC

**Status:** open
**Depends on:** none
**Blocks:** 02, 03, 06

## Objective

Make engine state reads cheap and give the native Python transport loop one
composite RPC instead of two 100 Hz scalar calls.

## Key decisions

- Cache the **serialized `getState()` JSON bytes** in the bridge process, not the
  parsed JSON. `getState` callers receive a blob; returning cached bytes avoids
  `getState()` serialization + `cstring` allocation + base64 source changes on
  every hit. Cache size is bounded by the current engine state (~50–100 KB).
- Invalidate synchronously **before** executing any mutating dispatch call so a
  concurrent `getState` connection cannot observe a stale cache in the window
  between dispatch return and notifier mark. Also invalidate in the 10 ms pump
  when it drains non-empty state-change words (`n > 0`).
- Keep `getState()` + `freeState()` server-side behavior unchanged on cache miss;
  do not expose C pointers to clients.
- Add one custom composite RPC, `getTransportSnapshot` (no args), returning:
  `{"beat": <u32>, "progress": [<f32>; 33]}` read under one `ffi::call`.
  Existing `getBeat` / `getProgress` RPCs remain byte-for-byte compatible for
  other clients. No new `libzynseq.so` symbols are needed (`ffi::getBeat`,
  `ffi::getProgress` already exist; `PROGRESS_LEN = 33`).
- Keep the Python shim (`zynseq_remote.py`) protocol-compatible: add
  `"getTransportSnapshot": ""` to `_PARAMS`; result is a JSON object and needs no
  blob conversion in `_post`.

## Files

| file | change |
|---|---|
| `addons/zynthian-bridge/src/server.rs` | add cache struct/field on `Server` (or module state), invalidate before mutations and on pump drain, serve `getState` from cache, add `getTransportSnapshot` dispatch, add pure cache/classifier tests |
| `addons/zynthian-bridge/zynseq_remote.py` | `_PARAMS` entry + any `_post` handling needed for the composite result dict |
| `addons/zynthian-bridge/PROTOCOL.md` / `README.md` | document cache semantics and `getTransportSnapshot` shape |
| `addons/zynthian-bridge/tests/rpc_smoke.py` | include `getTransportSnapshot` (when run on the box) |
| `docs/API.md` (only if bridge protocol is referenced there) | keep references consistent |

## Steps

1. Add a small `StateCache` type (`Mutex<Option<Vec<u8>>>` plus pure
   `invalidate`/`get`/`put` helpers) to the bridge server; unit-test the pure
   helper with a small fake loader.
2. In `serve_conn`, compute `let mutating = is_mutating(&req.func)` before
   dispatch; call cache invalidation before dispatch for mutating functions;
   (existing `mark_changed()` stays for push notification coalescing). Verify
   `setState`/`reset`/`clearPattern`/`addNote`/`setTempo`/`transportStart`/scene
   mutations all invalidate.
3. In `spawn_pump`, invalidate cache whenever `pump_once` returns `n > 0`.
4. Update `getState` dispatch: under cache lock, return cached bytes if present;
   otherwise call `ffi::getState()` + copy + `freeState()` as today, store bytes,
   return them. Keep `result` as byte length and `blobs[0]` as base64 exactly as
   before.
5. Add `getTransportSnapshot` dispatch before unknown-function fallback:
   single `ffi::call` closure reads `ffi::getProgress()` slice of 33 floats and
   `ffi::getBeat()`; return `serde_json::json!({"beat": beat, "progress": vals})`.
   Ensure it is classified read-only in `is_mutating`.
6. Add `getTransportSnapshot` to `zynseq_remote.py` parameter table and confirm
   proxy returns the dict unchanged; add protocol tests/docs.
7. Compile check bridge (`cargo check --tests`), cross-build aarch64, and deploy
   using the state-preserving procedure (or issue 06 script if already landed).
8. Live-verify on the box: direct socket timing for repeated `getState` (cold
   vs warm), byte-length/hash equality between warm cached and POST-mutation
   readings, mutation matrix visibility checks, and `getTransportSnapshot`
   values against `getBeat`/`getProgress` while stopped and playing. Record
   outputs in the tracker evidence.

## Verification

- `cd addons/zynthian-bridge && cargo check --tests` passes.
- Pure cache unit test proves put/hit/invalidate/reload behavior (compile check
  on host; run on box or via bridge test binary if available).
- Live: warm `getState` latency < 5 ms; after every mutation category the next
  `getState` reflects the change (test tempo/note/scene/transport at minimum);
  no state loss after deploy (hash/pattern/scene checks).
- Live: `getTransportSnapshot` matches `getBeat` and 33 `getProgress` values;
  native UI and browser API remain healthy; no XRUN regression.
- Update `docs/ARCHITECTURE.md` / `docs/DEPLOYMENT.md` where the bridge cache
  behavior is operationally relevant, and flip STATUS row evidence.
