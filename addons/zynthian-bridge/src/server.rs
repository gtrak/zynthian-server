// SPDX-License-Identifier: GPL-3.0-or-later
//
// Copyright (C) 2026 the zynthian-webui contributors
//
// The Unix-socket RPC server: per-connection tasks, one dispatch table over
// the libzynseq surface `zynseq.py` uses, and the state-change fan-out.
//
// State-change fan-out
// --------------------
// `getStateChange()` is destructive: it reports sequences whose "changed" flag
// is set and clears the flags as it goes, so there is exactly one consumer --
// this server.  A 10 ms pump drains the library into a bounded per-connection
// queue (`crossbeam_queue::ArrayQueue`, 1024 words, oldest dropped with a
// warning); each connected client pops its own copy with the `getStateChange`
// RPC.  No client can drain another's queue.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crossbeam_queue::ArrayQueue;
use serde_json::{Number, Value, json};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Notify, broadcast};

use crate::ffi;
use crate::protocol;

/// Pending state-change words buffered per connection before the oldest are
/// dropped (and a warning logged).
pub const MAX_QUEUE: usize = 1024;

/// Scratch buffer for one `getStateChange()` drain: a scene with 100 phrases
/// × 33 records fits; anything left over stays flagged in the library and is
/// picked up by the next 10 ms pump.
const STATE_CHANGE_BUF: usize = 4096;

/// `getProgress()` points at `float SequenceManager::m_aGroupProgress[33]`
/// (sequencemanager.h): 32 sequence groups + index 32 for the phrase bar.
const PROGRESS_LEN: usize = 33;

/// Upper bound for a caller's `getPatternSelectionKeys` output buffer.
const MAX_SELECTION_KEYS: u32 = 65536;

// ---------------------------------------------------------------------------
// JSON <-> C argument coercion
// ---------------------------------------------------------------------------

fn json_int(v: &Value, what: &str) -> Result<i64, String> {
    if let Some(i) = v.as_i64() {
        return Ok(i);
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && f >= i64::MIN as f64 && f <= i64::MAX as f64 {
            return Ok(f as i64);
        }
    }
    Err(format!("{what}: expected an integer, got {v}"))
}

/// Cursor over one request's scalar `args` and raw `blobs`.  The two are
/// consumed independently: the k-th scalar argument comes from `args[k]`, the
/// k-th pointer/string/buffer argument from `blobs[k]`.
pub struct Args<'a> {
    json: &'a [Value],
    blobs: &'a [Vec<u8>],
    j: usize,
    b: usize,
}

impl<'a> Args<'a> {
    fn new(json: &'a [Value], blobs: &'a [Vec<u8>]) -> Self {
        Args {
            json,
            blobs,
            j: 0,
            b: 0,
        }
    }

    fn next_json(&mut self) -> Option<&'a Value> {
        let v = self.json.get(self.j)?;
        self.j += 1;
        Some(v)
    }

    fn has_json(&self) -> bool {
        self.j < self.json.len()
    }

    fn next_blob(&mut self) -> Option<&'a [u8]> {
        let b = self.blobs.get(self.b)?;
        self.b += 1;
        Some(b.as_slice())
    }

    fn expect_blob(&mut self, what: &str) -> Result<&'a [u8], String> {
        self.next_blob()
            .ok_or_else(|| format!("{what}: missing blob argument"))
    }
}

/// A JSON scalar converted to the C type `zynseq.h` declares, with any
/// backing storage kept alive until the call has been made.
pub trait CArg: Sized {
    type C;
    fn extract(a: &mut Args) -> Result<Self, String>;
    fn cval(&mut self) -> Self::C;
}

macro_rules! int_arg {
    ($($t:ty),* $(,)?) => {$(
        impl CArg for $t {
            type C = $t;
            fn extract(a: &mut Args) -> Result<Self, String> {
                let v = a
                    .next_json()
                    .ok_or_else(|| format!("missing argument ({})", stringify!($t)))?;
                let n = json_int(v, stringify!($t))?;
                <$t>::try_from(n)
                    .map_err(|_| format!("{n} is out of range for {}", stringify!($t)))
            }
            fn cval(&mut self) -> $t {
                *self
            }
        }
    )*};
}
int_arg!(u8, u16, u32, i8, i16, i32);

impl CArg for f32 {
    type C = f32;
    fn extract(a: &mut Args) -> Result<Self, String> {
        let v = a
            .next_json()
            .ok_or_else(|| "missing argument (f32)".to_string())?;
        let f = v
            .as_f64()
            .ok_or_else(|| format!("expected a number, got {v}"))?;
        Ok(f as f32)
    }
    fn cval(&mut self) -> f32 {
        *self
    }
}

impl CArg for f64 {
    type C = f64;
    fn extract(a: &mut Args) -> Result<Self, String> {
        let v = a
            .next_json()
            .ok_or_else(|| "missing argument (f64)".to_string())?;
        v.as_f64().ok_or_else(|| format!("expected a number, got {v}"))
    }
    fn cval(&mut self) -> f64 {
        *self
    }
}

impl CArg for bool {
    type C = bool;
    fn extract(a: &mut Args) -> Result<Self, String> {
        let v = a
            .next_json()
            .ok_or_else(|| "missing argument (bool)".to_string())?;
        match v {
            Value::Bool(b) => Ok(*b),
            Value::Number(n) if n.as_i64() == Some(0) => Ok(false),
            Value::Number(n) if n.as_i64() == Some(1) => Ok(true),
            _ => Err(format!("expected a boolean, got {v}")),
        }
    }
    fn cval(&mut self) -> bool {
        *self
    }
}

/// A `const char*` argument: the raw bytes of the next blob, NUL-terminated.
/// The bytes are passed through unchanged, so non-ASCII UTF-8 (the state JSON,
/// sequence names) survives.  An interior NUL cannot be represented as a C
/// string and is rejected instead of silently truncating.
pub struct CStr {
    buf: Vec<u8>,
}

impl CArg for CStr {
    type C = *const std::ffi::c_char;
    fn extract(a: &mut Args) -> Result<Self, String> {
        let b = a.expect_blob("string argument")?;
        if b.contains(&0) {
            return Err("string blob contains an interior NUL byte".to_string());
        }
        let mut buf = Vec::with_capacity(b.len() + 1);
        buf.extend_from_slice(b);
        buf.push(0);
        Ok(CStr { buf })
    }
    fn cval(&mut self) -> *const std::ffi::c_char {
        self.buf.as_ptr() as *const std::ffi::c_char
    }
}

/// A `StepEvent*` argument: exactly `sizeof(StepEvent)` bytes from the next
/// blob, or a zeroed struct when the caller sent no blob (the `get*` calls
/// only write into it).  The bytes after the call are returned to the caller.
pub struct EventBuf {
    ev: ffi::StepEvent,
}

impl EventBuf {
    fn from_args(a: &mut Args, required: bool) -> Result<Self, String> {
        let ev = match a.next_blob() {
            Some(b) => ffi::StepEvent::from_bytes(b).ok_or_else(|| {
                format!(
                    "StepEvent blob must be {} bytes, got {}",
                    ffi::STEP_EVENT_SIZE,
                    b.len()
                )
            })?,
            None if required => {
                return Err(format!(
                    "missing StepEvent blob ({} bytes)",
                    ffi::STEP_EVENT_SIZE
                ));
            }
            None => ffi::StepEvent::zeroed(),
        };
        Ok(EventBuf { ev })
    }

    fn bytes(&self) -> [u8; ffi::STEP_EVENT_SIZE] {
        self.ev.to_bytes()
    }
}

impl CArg for EventBuf {
    type C = *mut ffi::StepEvent;
    fn extract(a: &mut Args) -> Result<Self, String> {
        EventBuf::from_args(a, false)
    }
    fn cval(&mut self) -> *mut ffi::StepEvent {
        &mut self.ev
    }
}

/// Extract an optional trailing scalar argument.
fn opt_arg<T: CArg>(a: &mut Args) -> Result<Option<T>, String> {
    if a.has_json() {
        T::extract(a).map(Some)
    } else {
        Ok(None)
    }
}

/// C return value -> JSON scalar.
pub trait IntoJson {
    fn into_json(self) -> Value;
}

impl IntoJson for () {
    fn into_json(self) -> Value {
        Value::Null
    }
}

impl IntoJson for bool {
    fn into_json(self) -> Value {
        Value::Bool(self)
    }
}

impl IntoJson for f32 {
    fn into_json(self) -> Value {
        // Non-finite floats have no JSON representation.
        match Number::from_f64(self as f64) {
            Some(n) => Value::Number(n),
            None => Value::Null,
        }
    }
}

impl IntoJson for f64 {
    fn into_json(self) -> Value {
        match Number::from_f64(self) {
            Some(n) => Value::Number(n),
            None => Value::Null,
        }
    }
}

macro_rules! int_json {
    ($($t:ty),* $(,)?) => {$(
        impl IntoJson for $t {
            fn into_json(self) -> Value {
                Value::from(self as i64)
            }
        }
    )*};
}
int_json!(u8, u16, u32, i8, i16, i32, usize);

fn to_json<T: IntoJson>(v: T) -> Value {
    v.into_json()
}

/// Call a libzynseq function with typed coercion of its arguments, under the
/// engine lock.  Arity is fixed to what `zynseq.h` declares (C default
/// arguments are still passed by the caller).
macro_rules! sfn {
    ($a:expr, $f:ident) => { ffi::call(|| unsafe { ffi::$f() }) };
    ($a:expr, $f:ident, $t0:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        ffi::call(|| unsafe { ffi::$f(a0.cval()) })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        ffi::call(|| unsafe { ffi::$f(a0.cval(), a1.cval()) })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty, $t2:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        let mut a2 = <$t2 as CArg>::extract($a)?;
        ffi::call(|| unsafe { ffi::$f(a0.cval(), a1.cval(), a2.cval()) })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty, $t2:ty, $t3:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        let mut a2 = <$t2 as CArg>::extract($a)?;
        let mut a3 = <$t3 as CArg>::extract($a)?;
        ffi::call(|| unsafe { ffi::$f(a0.cval(), a1.cval(), a2.cval(), a3.cval()) })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty, $t2:ty, $t3:ty, $t4:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        let mut a2 = <$t2 as CArg>::extract($a)?;
        let mut a3 = <$t3 as CArg>::extract($a)?;
        let mut a4 = <$t4 as CArg>::extract($a)?;
        ffi::call(|| unsafe {
            ffi::$f(
                a0.cval(),
                a1.cval(),
                a2.cval(),
                a3.cval(),
                a4.cval(),
            )
        })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty, $t2:ty, $t3:ty, $t4:ty, $t5:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        let mut a2 = <$t2 as CArg>::extract($a)?;
        let mut a3 = <$t3 as CArg>::extract($a)?;
        let mut a4 = <$t4 as CArg>::extract($a)?;
        let mut a5 = <$t5 as CArg>::extract($a)?;
        ffi::call(|| unsafe {
            ffi::$f(
                a0.cval(),
                a1.cval(),
                a2.cval(),
                a3.cval(),
                a4.cval(),
                a5.cval(),
            )
        })
    }};
    ($a:expr, $f:ident, $t0:ty, $t1:ty, $t2:ty, $t3:ty, $t4:ty, $t5:ty, $t6:ty) => {{
        let mut a0 = <$t0 as CArg>::extract($a)?;
        let mut a1 = <$t1 as CArg>::extract($a)?;
        let mut a2 = <$t2 as CArg>::extract($a)?;
        let mut a3 = <$t3 as CArg>::extract($a)?;
        let mut a4 = <$t4 as CArg>::extract($a)?;
        let mut a5 = <$t5 as CArg>::extract($a)?;
        let mut a6 = <$t6 as CArg>::extract($a)?;
        ffi::call(|| unsafe {
            ffi::$f(
                a0.cval(),
                a1.cval(),
                a2.cval(),
                a3.cval(),
                a4.cval(),
                a5.cval(),
                a6.cval(),
            )
        })
    }};
}

/// Security: `getBufferEventDataAt` and `getNoteData(..., cp_buffer=true)`
/// dereference `g_pPatternBuffer` without a NULL check in `zynseq.cpp`; the
/// buffer is only allocated by `copyPatternBuffer`.  Track whether a copy has
/// actually allocated it so the daemon answers an RPC error instead of
/// SIGSEGV.  A `copyPatternBuffer` result of 0 could mean the pattern did not
/// exist (buffer unchanged, possibly still NULL), so only a count > 0 arms it.
static PATTERN_BUFFER_READY: AtomicBool = AtomicBool::new(false);

fn pattern_buffer_ready() -> bool {
    PATTERN_BUFFER_READY.load(Ordering::Relaxed)
}

fn note_pattern_buffer_result(count: u32) -> u32 {
    if count > 0 {
        PATTERN_BUFFER_READY.store(true, Ordering::Relaxed);
    }
    count
}

fn require_pattern_buffer(func: &str) -> Result<(), String> {
    if pattern_buffer_ready() {
        Ok(())
    } else {
        Err(format!(
            "{func}: pattern buffer is not allocated (call copyPatternBuffer first)"
        ))
    }
}

// ---------------------------------------------------------------------------
// Per-connection state-change queue + server
// ---------------------------------------------------------------------------

/// Pending `getStateChange` words for one connection.
pub struct ConnQueue {
    words: ArrayQueue<u32>,
    dropped: AtomicU64,
}

impl ConnQueue {
    pub fn new() -> Self {
        ConnQueue {
            words: ArrayQueue::new(MAX_QUEUE),
            dropped: AtomicU64::new(0),
        }
    }

    /// Append a batch; when the queue is full the oldest words are dropped.
    pub fn push_batch(&self, words: &[u32]) {
        for &w in words {
            if self.words.force_push(w).is_some() {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Pop up to `max` pending words, oldest first.
    pub fn take(&self, max: usize) -> Vec<u32> {
        let mut out = Vec::new();
        while out.len() < max {
            match self.words.pop() {
                Some(w) => out.push(w),
                None => break,
            }
        }
        out
    }

    pub fn len(&self) -> usize {
        self.words.len()
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl Default for ConnQueue {
    fn default() -> Self {
        ConnQueue::new()
    }
}

pub struct Server {
    conns: Mutex<Vec<Arc<ConnQueue>>>,
    /// Unsolicited push frames (`{"event":"change"|"playhead",...}`) for
    /// `subscribe` connections.  Receivers that fall behind coalesce on the
    /// next event; nothing here touches libzynseq.
    events: broadcast::Sender<Value>,
    dirty: AtomicBool,
    changed: Notify,
    rev: AtomicU64,
}

impl Server {
    pub fn new() -> Arc<Self> {
        let (events, _) = broadcast::channel(64);
        Arc::new(Server {
            conns: Mutex::new(Vec::new()),
            events,
            dirty: AtomicBool::new(false),
            changed: Notify::new(),
            rev: AtomicU64::new(0),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    pub fn has_subscribers(&self) -> bool {
        self.events.receiver_count() > 0
    }

    pub fn revision(&self) -> u64 {
        self.rev.load(Ordering::SeqCst)
    }

    pub fn publish(&self, event: Value) {
        let _ = self.events.send(event);
    }

    /// Flag an engine mutation; the notifier task coalesces a short burst
    /// (paint batches, multi-call edits) into one `change` event.
    pub fn mark_changed(&self) {
        self.dirty.store(true, Ordering::SeqCst);
        self.changed.notify_one();
    }

    fn lock_conns(&self) -> std::sync::MutexGuard<'_, Vec<Arc<ConnQueue>>> {
        self.conns.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn register(&self, q: &Arc<ConnQueue>) {
        self.lock_conns().push(q.clone());
    }

    pub fn unregister(&self, q: &Arc<ConnQueue>) {
        self.lock_conns().retain(|c| !Arc::ptr_eq(c, q));
    }

    /// Deliver one drained batch to every connected client, each into its own
    /// queue (so one client reading never consumes another's copy).
    pub fn fanout(&self, words: &[u32]) -> usize {
        let conns = self.lock_conns();
        for c in conns.iter() {
            let before = c.dropped();
            c.push_batch(words);
            let after = c.dropped();
            if after > before {
                eprintln!(
                    "zynseq: client state-change queue full ({} words); dropped {} oldest",
                    c.len(),
                    after - before
                );
            }
        }
        conns.len()
    }
}

/// One pump iteration: drain the destructive libzynseq queue exactly once and
/// fan the words out to every connected client.
fn pump_once(server: &Server, buf: &mut [u32], drain: impl FnOnce(&mut [u32]) -> usize) -> usize {
    let n = drain(buf).min(buf.len());
    if n > 0 {
        server.fanout(&buf[..n]);
    }
    n
}

fn drain_state_changes(buf: &mut [u32]) -> usize {
    ffi::call(|| unsafe { ffi::getStateChange(buf.as_mut_ptr(), buf.len() as u32) as usize })
}

/// Coalesce mutation notifications into one `change` event per burst.
pub fn spawn_notifier(server: Arc<Server>) {
    tokio::spawn(async move {
        loop {
            server.changed.notified().await;
            tokio::time::sleep(Duration::from_millis(15)).await;
            if server.dirty.swap(false, Ordering::SeqCst) {
                let rev = server.rev.fetch_add(1, Ordering::SeqCst) + 1;
                server.publish(json!({"event": "change", "rev": rev}));
            }
        }
    });
}

/// Start the 10 ms state-change pump (the server is libzynseq's only consumer).
/// Mutations seen by the pump wake push subscribers; while any subscriber is
/// connected and the transport is running, a 4 Hz `playhead` tick keeps
/// clients' free-running clocks aligned without client polling.
pub fn spawn_pump(server: Arc<Server>) {
    tokio::spawn(async move {
        let mut buf = vec![0u32; STATE_CHANGE_BUF];
        let mut tick = tokio::time::interval(Duration::from_millis(10));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut ticks: u32 = 0;
        loop {
            tick.tick().await;
            let n = pump_once(&server, &mut buf, drain_state_changes);
            if n > 0 {
                server.mark_changed();
            }
            ticks = ticks.wrapping_add(1);
            if ticks % 12 == 0 && server.has_subscribers() {
                let playing = ffi::call(|| unsafe { ffi::getPlayingSequences() });
                if playing > 0 {
                    server.publish(json!({"event": "playhead", "rev": server.revision()}));
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/// Domain error for a function the native UI references but `libzynseq.so`
/// does not export.
fn missing_fn_error(func: &str) -> String {
    match func {
        "load" => {
            "load: declared in zynseq.h but not defined in libzynseq.so (no such symbol)"
                .to_string()
        }
        "enableMidiLearn" => {
            "enableMidiLearn: not part of libzynseq.so (removed upstream; it took a Python callback)"
                .to_string()
        }
        _ => format!("{func}: not exported by libzynseq.so (stale zyngui/zyngine call)"),
    }
}

/// Call one libzynseq function.  `Ok((result, blobs))` becomes
/// `{"ok":true,...}`, `Err` becomes `{"ok":false,"err":...}`.
pub fn dispatch(
    conn: &ConnQueue,
    func: &str,
    args: &[Value],
    blobs: &[Vec<u8>],
) -> Result<(Value, Vec<Vec<u8>>), String> {
    let mut a = Args::new(args, blobs);

    // Health check for ops/tests.
    if func == "ping" {
        return Ok((Value::from("pong"), vec![]));
    }

    // Names the native UI references but libzynseq.so does not export: report a
    // domain error instead of pretending to work (see ffi::MISSING_FNS).
    if ffi::MISSING_FNS.contains(&func) {
        return Err(missing_fn_error(func));
    }

    // C strings, pointer arguments, C-string results and server-side state.
    match func {
        "init" => {
            // The daemon called init("zynseq") at start-up before serving;
            // `zynseq.py` calls it again from its constructor.
            return Ok((Value::from(0), vec![]));
        }
        "freeState" => {
            // getState/convertPattern/convertToJson copy the C buffer and free
            // it inside the server; there is nothing left for a client to free.
            return Ok((Value::Null, vec![]));
        }
        "getState" => {
            let bytes = ffi::call(|| unsafe {
                let b = ffi::cstr_bytes(ffi::getState());
                ffi::freeState();
                b
            })
            .unwrap_or_default();
            let len = bytes.len();
            return Ok((Value::from(len), vec![bytes]));
        }
        "setState" => {
            let mut s = CStr::extract(&mut a)?;
            let ok = ffi::call(|| unsafe {
                let ok = ffi::setState(s.cval());
                // setState() deletes every pattern: g_pPattern would dangle.
                ffi::selectPattern(0);
                ok
            });
            return Ok((to_json(ok), vec![]));
        }
        "reset" => {
            ffi::call(|| unsafe {
                ffi::reset();
                // reset() deletes every pattern: g_pPattern would dangle.
                ffi::selectPattern(0);
            });
            return Ok((Value::Null, vec![]));
        }
        "setPattern" => {
            let mut id = u32::extract(&mut a)?;
            let mut s = CStr::extract(&mut a)?;
            ffi::call(|| unsafe { ffi::setPattern(id.cval(), s.cval()) });
            return Ok((Value::Null, vec![]));
        }
        "convertPattern" | "convertToJson" => {
            let mut file = CStr::extract(&mut a)?;
            let is_pattern = func == "convertPattern";
            let bytes = ffi::call(|| unsafe {
                let p = if is_pattern {
                    ffi::convertPattern(file.cval())
                } else {
                    ffi::convertToJson(file.cval())
                };
                let b = ffi::cstr_bytes(p);
                // Both return the library's single state buffer (g_pState).
                ffi::freeState();
                b
            });
            return Ok(match bytes {
                Some(b) => {
                    let len = b.len();
                    (Value::from(len), vec![b])
                }
                // NULL from the library: tell the caller with -1 and no blob.
                None => (Value::from(-1), vec![]),
            });
        }
        "getSequenceName" => {
            let mut scene = u8::extract(&mut a)?;
            let mut phrase = u8::extract(&mut a)?;
            let mut seq = u8::extract(&mut a)?;
            let bytes = ffi::call(|| unsafe {
                ffi::cstr_bytes(ffi::getSequenceName(
                    scene.cval(),
                    phrase.cval(),
                    seq.cval(),
                ))
            })
            .unwrap_or_default();
            let len = bytes.len();
            return Ok((Value::from(len), vec![bytes]));
        }
        "getStateChange" => {
            let max = u32::extract(&mut a)? as usize;
            let words = conn.take(max);
            let arr = words.into_iter().map(Value::from).collect();
            return Ok((Value::Array(arr), vec![]));
        }
        "getProgress" => {
            let vals = ffi::call(|| unsafe {
                let p = ffi::getProgress();
                if p.is_null() {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(p, PROGRESS_LEN).to_vec()
                }
            });
            return Ok((Value::Array(vals.into_iter().map(to_json).collect()), vec![]));
        }
        "getEventDataAt" | "getBufferEventDataAt" => {
            let mut index = u32::extract(&mut a)?;
            let mut buf = EventBuf::from_args(&mut a, false)?;
            let is_pattern = func == "getEventDataAt";
            if !is_pattern {
                // g_pPatternBuffer is NULL until copyPatternBuffer allocates it;
                // zynseq.cpp dereferences it without a check.
                require_pattern_buffer(func)?;
            }
            let rv = ffi::call(|| unsafe {
                if is_pattern {
                    ffi::getEventDataAt(index.cval(), buf.cval())
                } else {
                    ffi::getBufferEventDataAt(index.cval(), buf.cval())
                }
            });
            return Ok((to_json(rv), vec![buf.bytes().to_vec()]));
        }
        "getNoteData" => {
            let mut step = u32::extract(&mut a)?;
            let mut note = u8::extract(&mut a)?;
            let mut buf = EventBuf::from_args(&mut a, false)?;
            // `bool cp_buffer = false` is optional in the header: accept both
            // the 3- and the 4-argument call.
            let mut cp = opt_arg::<bool>(&mut a)?.unwrap_or(false);
            if cp.cval() {
                // cp_buffer=true reads g_pPatternBuffer (NULL until allocated).
                require_pattern_buffer(func)?;
            }
            let rv = ffi::call(|| unsafe {
                ffi::getNoteData(step.cval(), note.cval(), buf.cval(), cp.cval())
            });
            return Ok((to_json(rv), vec![buf.bytes().to_vec()]));
        }
        "setNoteData" => {
            let mut step = u32::extract(&mut a)?;
            let mut note = u8::extract(&mut a)?;
            let mut buf = EventBuf::from_args(&mut a, true)?;
            let rv =
                ffi::call(|| unsafe { ffi::setNoteData(step.cval(), note.cval(), buf.cval()) });
            // The C call does not modify the struct, but the buffer is echoed
            // back so every StepEvent call has the same response shape.
            return Ok((to_json(rv), vec![buf.bytes().to_vec()]));
        }
        "getPatternSelectionKeys" => {
            let mut pattern = u32::extract(&mut a)?;
            let limit = u32::extract(&mut a)?.min(MAX_SELECTION_KEYS);
            let mut step1 = opt_arg::<u32>(&mut a)?.unwrap_or(0);
            let mut step2 = opt_arg::<u32>(&mut a)?.unwrap_or(u32::MAX);
            let mut note1 = opt_arg::<u8>(&mut a)?.unwrap_or(0);
            let mut note2 = opt_arg::<u8>(&mut a)?.unwrap_or(127);
            // zynseq stores ev_keys[0] before it checks `limit`, so the buffer
            // needs at least one slot even when the caller asks for none.
            let mut keys = vec![0u32; (limit as usize).max(1)];
            let count = ffi::call(|| unsafe {
                ffi::getPatternSelectionKeys(
                    pattern.cval(),
                    keys.as_mut_ptr(),
                    limit,
                    step1.cval(),
                    step2.cval(),
                    note1.cval(),
                    note2.cval(),
                )
            });
            keys.truncate((count as usize).min(keys.len()));
            let mut bytes = Vec::with_capacity(keys.len() * 4);
            for k in &keys {
                bytes.extend_from_slice(&k.to_ne_bytes());
            }
            return Ok((to_json(count), vec![bytes]));
        }
        "changeDurationList" | "changeVelocityList" => {
            let mut value = f32::extract(&mut a)?;
            let n = u32::extract(&mut a)?;
            let blob = a.expect_blob(func)?;
            let want = n as usize * 4;
            if blob.len() < want {
                return Err(format!(
                    "{func}: blob holds {} bytes, need {want} for n={n} keys",
                    blob.len()
                ));
            }
            let mut keys: Vec<u32> = blob[..want]
                .chunks_exact(4)
                .map(|c| u32::from_ne_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            let is_duration = func == "changeDurationList";
            ffi::call(|| unsafe {
                if is_duration {
                    ffi::changeDurationList(value.cval(), keys.as_mut_ptr(), n)
                } else {
                    ffi::changeVelocityList(value.cval(), keys.as_mut_ptr(), n)
                }
            });
            return Ok((Value::Null, vec![]));
        }
        // Referenced by zynseq.py, absent from libzynseq.so itself.
        _ => {}
    }

    // Scalar functions: every argument is a JSON number/bool, the result is a
    // JSON number/bool/null.  `setSequenceName` is here too -- its `name`
    // argument is a `CStr` extracted from the next blob.
    let (result, out) = match func {
        // -- library / pattern state --
        "getPPQN" => (to_json(sfn!(&mut a, getPPQN)), vec![]),
        "selectPattern" => (to_json(sfn!(&mut a, selectPattern, u32)), vec![]),
        "isPatternEmpty" => (to_json(sfn!(&mut a, isPatternEmpty, u32)), vec![]),
        "getPattern" => (
            to_json(sfn!(&mut a, getPattern, u8, u8, u8, u32, u32)),
            vec![],
        ),
        "getPatternAt" => (
            to_json(sfn!(&mut a, getPatternAt, u8, u8, u8, u32, u32)),
            vec![],
        ),
        "pastePatternBuffer" => (
            to_json(sfn!(
                &mut a,
                pastePatternBuffer,
                u32,
                i32,
                f32,
                i8,
                bool
            )),
            vec![],
        ),
        // Not referenced by zynseq.py; allocated the buffer
        // `getBufferEventDataAt` (which is) reads -- see `ffi::USED_FNS`.
        "copyPatternBuffer" => {
            let n = sfn!(
                &mut a,
                copyPatternBuffer,
                u32,
                u32,
                u32,
                u8,
                u8,
                bool
            );
            (to_json(note_pattern_buffer_result(n)), vec![])
        }

        // -- program changes / transpose --
        "addProgramChange" => (
            to_json(sfn!(&mut a, addProgramChange, u32, u8)),
            vec![],
        ),
        "removeProgramChange" => (
            to_json(sfn!(&mut a, removeProgramChange, u32)),
            vec![],
        ),
        "getProgramChange" => (
            to_json(sfn!(&mut a, getProgramChange, u32)),
            vec![],
        ),
        "transpose" => (to_json(sfn!(&mut a, transpose, i8)), vec![]),

        // -- pattern editing / snapshots --
        "createPattern" => (to_json(sfn!(&mut a, createPattern)), vec![]),
        "copyPattern" => (to_json(sfn!(&mut a, copyPattern, u32, u32)), vec![]),
        "clearPattern" => (to_json(sfn!(&mut a, clearPattern, u32)), vec![]),
        "removeNote" => (to_json(sfn!(&mut a, removeNote, u32, u8)), vec![]),
        "clearNotes" => (to_json(sfn!(&mut a, clearNotes)), vec![]),
        "removeControl" => (
            to_json(sfn!(&mut a, removeControl, u32, u8)),
            vec![],
        ),
        "clearControl" => (to_json(sfn!(&mut a, clearControl, u8)), vec![]),
        "getControlValue" => (
            to_json(sfn!(&mut a, getControlValue, u32, u8)),
            vec![],
        ),
        "getControlValueEnd" => (
            to_json(sfn!(&mut a, getControlValueEnd, u32, u8)),
            vec![],
        ),
        "setControlValue" => (
            to_json(sfn!(&mut a, setControlValue, u32, u8, u8, u8)),
            vec![],
        ),
        "getNoteIndex" => (to_json(sfn!(&mut a, getNoteIndex, u32, u8)), vec![]),
        "getNoteStart" => (to_json(sfn!(&mut a, getNoteStart, u32, u8)), vec![]),
        "getNoteVelocity" => (
            to_json(sfn!(&mut a, getNoteVelocity, u32, u8)),
            vec![],
        ),
        "setNoteVelocity" => (
            to_json(sfn!(&mut a, setNoteVelocity, u32, u8, u8)),
            vec![],
        ),
        "getNoteStutterSpeed" => (
            to_json(sfn!(&mut a, getNoteStutterSpeed, u32, u8)),
            vec![],
        ),
        "setNoteStutterSpeed" => (
            to_json(sfn!(&mut a, setNoteStutterSpeed, u32, u8, u8)),
            vec![],
        ),
        "getNoteStutterVelfx" => (
            to_json(sfn!(&mut a, getNoteStutterVelfx, u32, u8)),
            vec![],
        ),
        "setNoteStutterVelfx" => (
            to_json(sfn!(&mut a, setNoteStutterVelfx, u32, u8, u8)),
            vec![],
        ),
        "setNoteStutterRamp" => (
            to_json(sfn!(&mut a, setNoteStutterRamp, u32, u8, u8)),
            vec![],
        ),
        "setNotePlayFreq" => (
            to_json(sfn!(&mut a, setNotePlayFreq, u32, u8, u8)),
            vec![],
        ),
        "setNoteStutterFreq" => (
            to_json(sfn!(&mut a, setNoteStutterFreq, u32, u8, u8)),
            vec![],
        ),
        "isPatternModified" => (to_json(sfn!(&mut a, isPatternModified)), vec![]),
        "getPatternPlayhead" => (to_json(sfn!(&mut a, getPatternPlayhead)), vec![]),
        "getPatternIndex" => (to_json(sfn!(&mut a, getPatternIndex)), vec![]),
        "getPatternLength" => (
            to_json(sfn!(&mut a, getPatternLength, u32)),
            vec![],
        ),
        "getClocksPerStep" => (
            to_json(sfn!(&mut a, getClocksPerStep, u32)),
            vec![],
        ),
        "getBeatsInPattern" => (
            to_json(sfn!(&mut a, getBeatsInPattern, u32)),
            vec![],
        ),
        "setBeatsInPattern" => (
            to_json(sfn!(&mut a, setBeatsInPattern, u32, u32)),
            vec![],
        ),
        "getPatternZoom" => (to_json(sfn!(&mut a, getPatternZoom)), vec![]),
        "setPatternZoom" => (to_json(sfn!(&mut a, setPatternZoom, i16)), vec![]),
        "savePatternSnapshot" => (to_json(sfn!(&mut a, savePatternSnapshot)), vec![]),
        "resetPatternSnapshots" => (
            to_json(sfn!(&mut a, resetPatternSnapshots)),
            vec![],
        ),
        "undoPattern" => (to_json(sfn!(&mut a, undoPattern)), vec![]),
        "redoPattern" => (to_json(sfn!(&mut a, redoPattern)), vec![]),
        "undoPatternAll" => (to_json(sfn!(&mut a, undoPatternAll)), vec![]),
        "redoPatternAll" => (to_json(sfn!(&mut a, redoPatternAll)), vec![]),
        "playNote" => {
            let mut note = u8::extract(&mut a)?;
            let mut velocity = u8::extract(&mut a)?;
            let mut channel = u8::extract(&mut a)?;
            // `uint32_t duration = 0` is optional in the header.
            let mut duration = opt_arg::<u32>(&mut a)?.unwrap_or(0);
            (
                to_json(ffi::call(|| unsafe {
                    ffi::playNote(
                        note.cval(),
                        velocity.cval(),
                        channel.cval(),
                        duration.cval(),
                    )
                })),
                vec![],
            )
        }
        "sendMidiCommand" => (
            to_json(sfn!(&mut a, sendMidiCommand, u8, u8, u8)),
            vec![],
        ),
        "enableMidiRecord" => (
            to_json(sfn!(&mut a, enableMidiRecord, bool)),
            vec![],
        ),
        "isMidiRecord" => (to_json(sfn!(&mut a, isMidiRecord)), vec![]),
        "getSteps" => (to_json(sfn!(&mut a, getSteps)), vec![]),
        "getStepsPerBeat" => (to_json(sfn!(&mut a, getStepsPerBeat)), vec![]),
        "setStepsPerBeat" => (to_json(sfn!(&mut a, setStepsPerBeat, u32)), vec![]),
        "getLastStep" => (to_json(sfn!(&mut a, getLastStep)), vec![]),
        "getInputRest" => (to_json(sfn!(&mut a, getInputRest)), vec![]),
        "setInputRest" => (to_json(sfn!(&mut a, setInputRest, u8)), vec![]),
        "getScale" => (to_json(sfn!(&mut a, getScale)), vec![]),
        "setScale" => (to_json(sfn!(&mut a, setScale, u32)), vec![]),
        "getTonic" => (to_json(sfn!(&mut a, getTonic)), vec![]),
        "setTonic" => (to_json(sfn!(&mut a, setTonic, u8)), vec![]),
        "getRefNote" => (to_json(sfn!(&mut a, getRefNote)), vec![]),
        "setRefNote" => (to_json(sfn!(&mut a, setRefNote, u8)), vec![]),
        "getQuantizeNotes" => (to_json(sfn!(&mut a, getQuantizeNotes)), vec![]),
        "setQuantizeNotes" => (to_json(sfn!(&mut a, setQuantizeNotes, u8)), vec![]),
        "getInterpolateCC" => (
            to_json(sfn!(&mut a, getInterpolateCC, u8)),
            vec![],
        ),
        "setInterpolateCC" => (
            to_json(sfn!(&mut a, setInterpolateCC, u8, bool)),
            vec![],
        ),

        // -- scenes / sequences / tracks --
        "setScene" => (to_json(sfn!(&mut a, setScene, u8)), vec![]),
        "selectSequence" => (
            to_json(sfn!(&mut a, selectSequence, u8, u8, u8)),
            vec![],
        ),
        "getChannel" => (
            to_json(sfn!(&mut a, getChannel, u8, u8, u8, u32)),
            vec![],
        ),
        "getTracksInSequence" => (
            to_json(sfn!(&mut a, getTracksInSequence, u8, u8, u8)),
            vec![],
        ),
        "getPatternsInTrack" => (
            to_json(sfn!(&mut a, getPatternsInTrack, u8, u8, u8, u32)),
            vec![],
        ),
        "getSequenceLength" => (
            to_json(sfn!(&mut a, getSequenceLength, u8, u8, u8)),
            vec![],
        ),
        "setSequenceLength" => (
            to_json(sfn!(&mut a, setSequenceLength, u8, u8, u8, u32)),
            vec![],
        ),
        "clearSequence" => (
            to_json(sfn!(&mut a, clearSequence, u8, u8, u8)),
            vec![],
        ),
        "addTrackToSequence" => {
            let mut scene = u8::extract(&mut a)?;
            let mut phrase = u8::extract(&mut a)?;
            let mut sequence = u8::extract(&mut a)?;
            // `uint32_t track = -1` is optional in the header.
            let mut track = opt_arg::<u32>(&mut a)?.unwrap_or(u32::MAX);
            (
                to_json(ffi::call(|| unsafe {
                    ffi::addTrackToSequence(
                        scene.cval(),
                        phrase.cval(),
                        sequence.cval(),
                        track.cval(),
                    )
                })),
                vec![],
            )
        }
        "removeTrackFromSequence" => (
            to_json(sfn!(&mut a, removeTrackFromSequence, u8, u8, u8, u32)),
            vec![],
        ),
        "toggleMute" => (
            to_json(sfn!(&mut a, toggleMute, u8, u8, u8, u32)),
            vec![],
        ),
        "isMuted" => (to_json(sfn!(&mut a, isMuted, u8, u8, u8, u32)), vec![]),
        "isEmpty" => (to_json(sfn!(&mut a, isEmpty, u8, u8, u8)), vec![]),
        "getPlayState" => (
            to_json(sfn!(&mut a, getPlayState, u8, u8, u8)),
            vec![],
        ),
        "setPlayState" => (
            to_json(sfn!(&mut a, setPlayState, u8, u8, u8, u8)),
            vec![],
        ),
        "togglePlayState" => (
            to_json(sfn!(&mut a, togglePlayState, u8, u8, u8)),
            vec![],
        ),
        "getSequenceState" => (
            to_json(sfn!(&mut a, getSequenceState, u8, u8, u8)),
            vec![],
        ),
        "getSequencePlayPosition" => (
            to_json(sfn!(&mut a, getSequencePlayPosition, u8, u8, u8)),
            vec![],
        ),
        "setSequencePlayPosition" => (
            to_json(sfn!(&mut a, setSequencePlayPosition, u8, u8, u8, u32)),
            vec![],
        ),
        "updateSequenceInfo" => (to_json(sfn!(&mut a, updateSequenceInfo)), vec![]),
        "updateJackPosition" => (to_json(sfn!(&mut a, updateJackPosition)), vec![]),
        "stop" => (to_json(sfn!(&mut a, stop)), vec![]),
        "print_mimalloc_stats" => (to_json(sfn!(&mut a, print_mimalloc_stats)), vec![]),
        "setPhraseBPB" => (
            to_json(sfn!(&mut a, setPhraseBPB, u8, u8, u8)),
            vec![],
        ),

        // -- notes / controls in the selected pattern --
        "addNote" => (
            to_json(sfn!(&mut a, addNote, u32, u8, u8, f32, f32)),
            vec![],
        ),
        "getNoteDuration" => (to_json(sfn!(&mut a, getNoteDuration, u32, u8)), vec![]),
        "getNoteOffset" => (to_json(sfn!(&mut a, getNoteOffset, u32, u8)), vec![]),
        "setNoteOffset" => (
            to_json(sfn!(&mut a, setNoteOffset, u32, u8, f32)),
            vec![],
        ),
        "getNotePlayChance" => (
            to_json(sfn!(&mut a, getNotePlayChance, u32, u8)),
            vec![],
        ),
        "setNotePlayChance" => (
            to_json(sfn!(&mut a, setNotePlayChance, u32, u8, f32)),
            vec![],
        ),
        "getNoteStutterChance" => (
            to_json(sfn!(&mut a, getNoteStutterChance, u32, u8)),
            vec![],
        ),
        "setNoteStutterChance" => (
            to_json(sfn!(&mut a, setNoteStutterChance, u32, u8, f32)),
            vec![],
        ),
        "addControl" => (
            to_json(sfn!(
                &mut a,
                addControl,
                u32,
                u8,
                u8,
                u8,
                f32,
                f32
            )),
            vec![],
        ),
        "getControlDuration" => (
            to_json(sfn!(&mut a, getControlDuration, u32, u8)),
            vec![],
        ),
        "getControlOffset" => (
            to_json(sfn!(&mut a, getControlOffset, u32, u8)),
            vec![],
        ),
        "setControlOffset" => (
            to_json(sfn!(&mut a, setControlOffset, u32, u8, f32)),
            vec![],
        ),
        "changeVelocityAll" => (to_json(sfn!(&mut a, changeVelocityAll, i32)), vec![]),
        "changeDurationAll" => (to_json(sfn!(&mut a, changeDurationAll, f32)), vec![]),

        // -- pattern expression --
        "getSwingDiv" => (to_json(sfn!(&mut a, getSwingDiv)), vec![]),
        "setSwingDiv" => (to_json(sfn!(&mut a, setSwingDiv, u32)), vec![]),
        "getSwingAmount" => (to_json(sfn!(&mut a, getSwingAmount)), vec![]),
        "setSwingAmount" => (to_json(sfn!(&mut a, setSwingAmount, f32)), vec![]),
        "getHumanTime" => (to_json(sfn!(&mut a, getHumanTime)), vec![]),
        "setHumanTime" => (to_json(sfn!(&mut a, setHumanTime, f32)), vec![]),
        "getHumanVelo" => (to_json(sfn!(&mut a, getHumanVelo)), vec![]),
        "setHumanVelo" => (to_json(sfn!(&mut a, setHumanVelo, f32)), vec![]),
        "getPlayChance" => (to_json(sfn!(&mut a, getPlayChance)), vec![]),
        "setPlayChance" => (to_json(sfn!(&mut a, setPlayChance, f32)), vec![]),

        // -- scenes / sequences / tracks --
        "addPattern" => (
            to_json(sfn!(
                &mut a, addPattern, u8, u8, u8, u32, u32, u32, bool
            )),
            vec![],
        ),
        "removePattern" => (
            to_json(sfn!(&mut a, removePattern, u8, u8, u8, u32, u32)),
            vec![],
        ),
        "setChannel" => (
            to_json(sfn!(&mut a, setChannel, u8, u8, u8, u32, u8)),
            vec![],
        ),
        "setSequenceMode" => (
            to_json(sfn!(&mut a, setSequenceMode, u8, u8, u8, u8)),
            vec![],
        ),
        "setSequenceGroup" => (
            to_json(sfn!(&mut a, setSequenceGroup, u8, u8, u8, u8)),
            vec![],
        ),
        "setSequenceName" => (
            to_json(sfn!(&mut a, setSequenceName, u8, u8, u8, CStr)),
            vec![],
        ),
        "setSequenceRepeat" => (
            to_json(sfn!(&mut a, setSequenceRepeat, u8, u8, u8, u8)),
            vec![],
        ),
        "setSequenceTempo" => (
            to_json(sfn!(&mut a, setSequenceTempo, u8, u8, u8, f32)),
            vec![],
        ),
        "getSequenceTempo" => (
            to_json(sfn!(&mut a, getSequenceTempo, u8, u8, u8)),
            vec![],
        ),
        "setSequenceBpb" => (
            to_json(sfn!(&mut a, setSequenceBpb, u8, u8, u8, u8)),
            vec![],
        ),
        "getSequenceBpb" => (to_json(sfn!(&mut a, getSequenceBpb, u8, u8, u8)), vec![]),
        "setSequenceFollowAction" => (
            to_json(sfn!(&mut a, setSequenceFollowAction, u8, u8, u8, u8)),
            vec![],
        ),
        "getSequenceFollowAction" => (
            to_json(sfn!(&mut a, getSequenceFollowAction, u8, u8, u8)),
            vec![],
        ),
        "setSequenceFollowParam" => (
            to_json(sfn!(
                &mut a,
                setSequenceFollowParam,
                u8,
                u8,
                u8,
                i16
            )),
            vec![],
        ),
        "getSequenceFollowParam" => (
            to_json(sfn!(&mut a, getSequenceFollowParam, u8, u8, u8)),
            vec![],
        ),
        "setSequenceFollowRepeat" => (
            to_json(sfn!(
                &mut a,
                setSequenceFollowRepeat,
                u8,
                u8,
                u8,
                u8
            )),
            vec![],
        ),
        "getSequenceFollowRepeat" => (
            to_json(sfn!(&mut a, getSequenceFollowRepeat, u8, u8, u8)),
            vec![],
        ),
        "setSequencePlayFlags" => (
            to_json(sfn!(&mut a, setSequencePlayFlags, u8, u8, u8, u32)),
            vec![],
        ),
        "getSequencePlayFlags" => (
            to_json(sfn!(&mut a, getSequencePlayFlags, u8, u8, u8)),
            vec![],
        ),
        "addTempoEvent" => (
            to_json(sfn!(&mut a, addTempoEvent, u8, u8, u8, f32, u16, u16)),
            vec![],
        ),
        "getTempoAt" => (
            to_json(sfn!(&mut a, getTempoAt, u8, u8, u8, u16, u16)),
            vec![],
        ),

        // -- transport / clock / metronome --
        "getBeat" => (to_json(sfn!(&mut a, getBeat)), vec![]),
        "getPlayingSequences" => (to_json(sfn!(&mut a, getPlayingSequences)), vec![]),
        "transportStart" => (to_json(sfn!(&mut a, transportStart, u8)), vec![]),
        "transportStop" => (to_json(sfn!(&mut a, transportStop, u8)), vec![]),
        "transportToggle" => (to_json(sfn!(&mut a, transportToggle, u8)), vec![]),
        "getTempo" => (to_json(sfn!(&mut a, getTempo)), vec![]),
        "setTempo" => (to_json(sfn!(&mut a, setTempo, f64)), vec![]),
        "getBpb" => (to_json(sfn!(&mut a, getBpb)), vec![]),
        "setBpb" => (to_json(sfn!(&mut a, setBpb, u8)), vec![]),
        "getMetronomeMode" => (to_json(sfn!(&mut a, getMetronomeMode)), vec![]),
        "setMetronomeMode" => (to_json(sfn!(&mut a, setMetronomeMode, u8)), vec![]),
        "getMetronomeVolume" => (to_json(sfn!(&mut a, getMetronomeVolume)), vec![]),
        "setMetronomeVolume" => (to_json(sfn!(&mut a, setMetronomeVolume, f32)), vec![]),
        "getExtClockPPQN" => (to_json(sfn!(&mut a, getExtClockPPQN)), vec![]),
        "setExtClockPPQN" => (to_json(sfn!(&mut a, setExtClockPPQN, u8)), vec![]),
        "tapTempo" => (to_json(sfn!(&mut a, tapTempo)), vec![]),
        "enableChannel" => (to_json(sfn!(&mut a, enableChannel, u8, bool)), vec![]),

        // -- phrases --
        "insertPhrase" => (to_json(sfn!(&mut a, insertPhrase, u8, u8)), vec![]),
        "duplicatePhrase" => (to_json(sfn!(&mut a, duplicatePhrase, u8, u8)), vec![]),
        "removePhrase" => (to_json(sfn!(&mut a, removePhrase, u8, u8)), vec![]),
        "nudgePhrase" => (to_json(sfn!(&mut a, nudgePhrase, u8, u8, bool)), vec![]),

        _ => return Err(format!("unknown function '{func}'")),
    };
    Ok((result, out))
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

/// Accept connections until the listener fails; one task per connection.
/// Requests on one connection are handled in order; different connections run
/// concurrently and meet only at the engine lock inside `ffi::call`.
pub async fn accept_loop(server: Arc<Server>, listener: UnixListener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let server = server.clone();
                tokio::spawn(async move { serve_conn(server, stream).await });
            }
            Err(e) => {
                eprintln!("zynseq: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Read-only RPCs never trigger a push `change` event.  Everything else
/// (pattern/sequence/transport/timing edits) does.
pub fn is_mutating(func: &str) -> bool {
    if func.starts_with("get") || func.starts_with("is") {
        return false;
    }
    !matches!(
        func,
        "ping"
            | "init"
            | "freeState"
            | "convertPattern"
            | "convertToJson"
            | "subscribe"
            | "selectPattern"
            | "updateJackPosition"
            | "print_mimalloc_stats"
    )
}

/// Push frames on a connection that sent `subscribe`: seeded with a `change`
/// event, then every coalesced mutation and playhead tick until disconnect.
async fn serve_events(
    server: Arc<Server>,
    mut rd: OwnedReadHalf,
    mut wr: OwnedWriteHalf,
) {
    let mut rx = server.subscribe();
    let initial = format!(
        "{{\"event\":\"change\",\"rev\":{},\"initial\":true}}",
        server.revision()
    );
    if protocol::write_frame(&mut wr, initial.as_bytes()).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(value) => {
                    let Ok(payload) = serde_json::to_vec(&value) else {
                        continue;
                    };
                    if protocol::write_frame(&mut wr, &payload).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            },
            frame = protocol::read_frame(&mut rd) => match frame {
                Ok(None) | Err(_) => break,
                Ok(Some(_)) => {}
            },
        }
    }
}

async fn serve_conn(server: Arc<Server>, stream: UnixStream) {
    let queue = Arc::new(ConnQueue::new());
    server.register(&queue);
    let (mut rd, mut wr) = stream.into_split();
    loop {
        let payload = match protocol::read_frame(&mut rd).await {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(e) => {
                eprintln!("zynseq: closing connection: {e}");
                break;
            }
        };
        let mut subscribed = false;
        let mut mutating = false;
        let resp = match serde_json::from_slice::<protocol::Request>(&payload) {
            Ok(req) => {
                let id = req.id.clone();
                if req.func == "subscribe" {
                    subscribed = true;
                    protocol::Response::ok(id, json!(true), vec![])
                } else {
                    mutating = is_mutating(&req.func);
                    match req.decoded_blobs() {
                        Err(e) => protocol::Response::err(id, e),
                        Ok(blobs) => match dispatch(&queue, &req.func, &req.args, &blobs) {
                            Ok((result, out)) => protocol::Response::ok(id, result, out),
                            Err(e) => protocol::Response::err(id, e),
                        },
                    }
                }
            }
            Err(e) => protocol::Response::err(Value::Null, format!("bad request: {e}")),
        };
        if mutating {
            server.mark_changed();
        }
        if write_response(&mut wr, &resp).await.is_err() {
            break;
        }
        if subscribed {
            serve_events(server.clone(), rd, wr).await;
            break;
        }
    }
    server.unregister(&queue);
}

async fn write_response<W: tokio::io::AsyncWrite + Unpin>(
    w: &mut W,
    resp: &protocol::Response,
) -> std::io::Result<()> {
    let payload = serde_json::to_vec(resp)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    protocol::write_frame(w, &payload).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mutation_classifier_separates_readers_from_writers() {
        for name in ["getState", "getTempo", "isPatternEmpty", "isMuted", "ping", "subscribe", "selectPattern"] {
            assert!(!is_mutating(name), "{name} should be read-only");
        }
        for name in ["addNote", "removeNote", "setTempo", "transportStart", "insertPhrase", "setState"] {
            assert!(is_mutating(name), "{name} should be mutating");
        }
    }

    #[tokio::test]
    async fn coalesces_mutations_into_change_events() {
        let srv = Server::new();
        let mut rx = srv.subscribe();
        spawn_notifier(srv.clone());
        srv.mark_changed();
        srv.mark_changed();
        srv.mark_changed();
        let ev = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ev["event"], "change");
        let rev = ev["rev"].as_u64().unwrap();
        // The burst coalesced into one event (no second rev queued by it).
        srv.mark_changed();
        let ev2 = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ev2["event"], "change");
        assert!(ev2["rev"].as_u64().unwrap() > rev);
    }

    #[test]
    fn progress_length_is_the_engine_array_size() {
        // sequencemanager.h: `float m_aGroupProgress[33]`.
        assert_eq!(PROGRESS_LEN, 33);
    }

    /// The state-change source is drained exactly once per pump tick, and each
    /// subscriber gets its own copy of the words.
    #[test]
    fn pump_drains_source_once_and_fans_out_to_each_subscriber() {
        let srv = Server::new();
        let a = Arc::new(ConnQueue::new());
        let b = Arc::new(ConnQueue::new());
        srv.register(&a);
        srv.register(&b);

        let mut calls = 0;
        let mut buf = vec![0u32; 8];
        let n = pump_once(&srv, &mut buf, |buf| {
            calls += 1;
            buf[0] = (1 << 24) | (3 << 16) | 1;
            buf[1] = (2 << 24) | (32 << 16) | 2;
            2
        });
        assert_eq!(n, 2);
        assert_eq!(calls, 1, "the destructive source is drained once");
        let want = vec![(1 << 24) | (3 << 16) | 1, (2 << 24) | (32 << 16) | 2];
        assert_eq!(a.take(8), want);
        assert_eq!(b.take(8), want);

        // Reading on `a` never touches `b`: one word each, still identical.
        let mut buf = vec![0u32; 8];
        pump_once(&srv, &mut buf, |buf| {
            buf[0] = 42;
            1
        });
        assert_eq!(a.take(1), vec![42]);
        assert_eq!(b.len(), 1);
        assert_eq!(b.take(8), vec![42]);
        assert!(a.take(8).is_empty());
    }

    #[test]
    fn queue_drops_oldest_when_full_and_counts_it() {
        let q = ConnQueue::new();
        for w in 0..(MAX_QUEUE as u32 + 5) {
            q.push_batch(&[w]);
        }
        assert_eq!(q.len(), MAX_QUEUE);
        assert_eq!(q.dropped(), 5);
        let got = q.take(MAX_QUEUE);
        assert_eq!(got.first(), Some(&5), "oldest words were dropped");
        assert_eq!(got.len(), MAX_QUEUE);
        assert!(q.take(8).is_empty());
    }

    #[test]
    fn fanout_warns_only_when_words_are_dropped() {
        let srv = Server::new();
        let q = Arc::new(ConnQueue::new());
        srv.register(&q);
        assert_eq!(srv.fanout(&[1, 2, 3]), 1);
        assert_eq!(q.dropped(), 0);
        assert_eq!(q.take(8), vec![1, 2, 3]);
        srv.unregister(&q);
        assert_eq!(srv.fanout(&[4]), 0, "unregistered connections get nothing");
    }

    #[test]
    fn every_used_fn_is_dispatched() {
        let conn = ConnQueue::new();
        for name in ffi::USED_FNS {
            match dispatch(&conn, name, &[], &[]) {
                Ok(_) => {}
                Err(e) => assert!(
                    !e.starts_with("unknown function"),
                    "{name} is in USED_FNS but not dispatched: {e}"
                ),
            }
        }
    }

    #[test]
    fn missing_upstream_fns_report_a_domain_error() {
        let conn = ConnQueue::new();
        for name in ffi::MISSING_FNS {
            let e = dispatch(&conn, name, &[], &[]).unwrap_err();
            assert!(!e.starts_with("unknown function"), "{name}: {e}");
            assert!(e.starts_with(name), "{name}: error should name the function: {e}");
        }
        let e = dispatch(&conn, "noSuchFunction", &[], &[]).unwrap_err();
        assert_eq!(e, "unknown function 'noSuchFunction'");
    }

    /// `getBufferEventDataAt` and `getNoteData(cp_buffer=true)` read
    /// `g_pPatternBuffer`, which is NULL until `copyPatternBuffer` allocates it
    /// (`zynseq.cpp` dereferences it without a NULL check -> SIGSEGV).  The
    /// guard must answer an RPC error before calling the library.
    ///
    /// The flag is process-global shared state; these flag transitions are
    /// reset at the end so the other dispatch tests see the initial state.
    #[test]
    fn pattern_buffer_guard_rejects_unallocated_buffer() {
        PATTERN_BUFFER_READY.store(false, Ordering::Relaxed);
        let conn = ConnQueue::new();
        let ev = vec![0u8; ffi::STEP_EVENT_SIZE];

        let e = dispatch(&conn, "getBufferEventDataAt", &[json!(0)], &[ev.clone()]).unwrap_err();
        assert!(
            e.contains("pattern buffer is not allocated"),
            "expected guard error, got: {e}"
        );
        let e = dispatch(
            &conn,
            "getNoteData",
            &[json!(0), json!(60), json!(true)],
            &[ev],
        )
        .unwrap_err();
        assert!(
            e.contains("pattern buffer is not allocated"),
            "expected guard error, got: {e}"
        );

        // A copy that found no events (count 0) may not have allocated the
        // buffer (the pattern may not exist) -> the guard stays armed.
        assert_eq!(note_pattern_buffer_result(0), 0);
        assert!(!pattern_buffer_ready());
        // A copy that copied events definitely allocated it.
        assert_eq!(note_pattern_buffer_result(3), 3);
        assert!(pattern_buffer_ready());

        PATTERN_BUFFER_READY.store(false, Ordering::Relaxed);
    }

    #[test]
    fn ping_and_free_state() {
        let conn = ConnQueue::new();
        assert_eq!(dispatch(&conn, "ping", &[], &[]).unwrap().0, json!("pong"));
        assert_eq!(
            dispatch(&conn, "init", &[], &[b"zynseq".to_vec()]).unwrap().0,
            json!(0)
        );
        assert_eq!(
            dispatch(&conn, "freeState", &[], &[]).unwrap().0,
            Value::Null
        );
    }

    #[test]
    fn scalar_arguments_are_coerced_and_range_checked() {
        let conn = ConnQueue::new();
        // Missing argument.
        let e = dispatch(&conn, "setBpb", &[], &[]).unwrap_err();
        assert!(e.contains("missing argument"), "{e}");
        // Wrong type.
        let e = dispatch(&conn, "setBpb", &[json!("four")], &[]).unwrap_err();
        assert!(e.contains("expected an integer"), "{e}");
        // Out of range for uint8_t.
        let e = dispatch(&conn, "setBpb", &[json!(256)], &[]).unwrap_err();
        assert!(e.contains("out of range"), "{e}");
        // Integral float is accepted where C wants an integer.
        let int_args = [json!(4.0)];
        let mut a = Args::new(&int_args, &[]);
        assert_eq!(u8::extract(&mut a).unwrap().cval(), 4u8);
        let frac_args = [json!(1.5)];
        let mut a = Args::new(&frac_args, &[]);
        assert!(u8::extract(&mut a).is_err());
    }

    fn err_of<T>(r: Result<T, String>) -> String {
        match r {
            Err(e) => e,
            Ok(_) => panic!("expected an error"),
        }
    }

    #[test]
    fn c_string_arguments_come_from_blobs() {
        let blobs = vec![crate::protocol::b64_decode("aGVsbG8=").unwrap()];
        let mut a = Args::new(&[], &blobs);
        let mut s = CStr::extract(&mut a).unwrap();
        assert_eq!(unsafe { ffi::cstr_bytes(s.cval()) }, Some(b"hello".to_vec()));
        assert!(CStr::extract(&mut a).is_err(), "no second blob");

        // Interior NUL is rejected rather than truncated.
        let bad = vec![b"a\0b".to_vec()];
        let mut a = Args::new(&[], &bad);
        assert!(err_of(CStr::extract(&mut a)).contains("NUL"));
    }

    #[test]
    fn event_buf_requires_exactly_30_bytes() {
        let blobs = vec![vec![0u8; ffi::STEP_EVENT_SIZE]];
        let mut a = Args::new(&[], &blobs);
        assert!(EventBuf::from_args(&mut a, true).is_ok());

        let short = vec![vec![0u8; 12]];
        let mut a = Args::new(&[], &short);
        assert!(err_of(EventBuf::from_args(&mut a, true)).contains("30"));

        let mut a = Args::new(&[], &[]);
        assert!(EventBuf::from_args(&mut a, true).is_err());
        let mut a = Args::new(&[], &[]);
        assert!(EventBuf::from_args(&mut a, false).is_ok(), "zeroed default");
    }

    #[test]
    fn key_list_blob_must_hold_n_keys() {
        let conn = ConnQueue::new();
        // args are `(value, n)`; blobs[0] must hold at least n 4-byte keys.
        let short = vec![7u32.to_ne_bytes().to_vec()];
        let e = dispatch(
            &conn,
            "changeDurationList",
            &[json!(0.5), json!(2)],
            &short,
        )
        .unwrap_err();
        assert!(e.contains("need 8"), "{e}");
        let e = dispatch(&conn, "changeVelocityList", &[json!(0.5), json!(1)], &[]).unwrap_err();
        assert!(e.contains("missing blob"), "{e}");
    }
}
