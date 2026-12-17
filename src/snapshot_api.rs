//! `/api/snapshots` + `/api/zs3/*`: snapshot and ZS3 orchestration.
//!
//! Snapshots and ZS3 live inside the Zynthian UI process (`state_manager`), so
//! every operation goes over the existing ctrldev SysEx channel to
//! `zynthian_ctrldev_webui.py`.  No new process and no Python/GPL linkage in
//! this MIT server.  Replies come back through a per-request response file
//! `/tmp/zynthian-webui/responses/resp-<id>.json`, tagged with the request id;
//! the ~170 KB `state.json` is left to the high-frequency chain/preset commands
//! (load-type snapshot commands also refresh it so `/api/state` is fresh).
//!
//! Wire shapes (success replies are JSON objects carrying `ok: true`):
//!
//! | route | request | ctrldev command | data |
//! |---|---|---|---|
//! | `GET /api/snapshots` | — | `snapshot_list` | `{snapshots: [name…], current, zs3: [{id,title,index}], current_zs3}` |
//! | `POST /api/snapshots/save` | `{name, overwrite?}` | `snapshot_save` | same view + `saved` |
//! | `POST /api/snapshots/load` | `{name}` | `snapshot_load` | same view + `loaded` |
//! | `POST /api/zs3/save` | `{title?}` | `zs3_save` | same view + `saved_zs3`, `title`, `index` |
//! | `POST /api/zs3/load` | `{id}` | `zs3_load` (`zs3_id` field — `id` is the request tag) | same view + `loaded_zs3`, `changed` |
//! | `POST /api/zs3/next` / `prev` | — | `zs3_next` / `zs3_prev` | same view + `changed` (+ `message` at the ends) |
//! | `GET /api/decks/recovery` | — | `deck_recovery_status` | `{path, exists, size, modified, decks}` |
//! | `POST /api/decks/recovery/save` | — | `deck_recovery_save` | status + `saved: true` |
//! | `POST /api/decks/recovery/restore` | `{confirm: true}` | `deck_recovery_load` | status + `loaded: true` |
//!
//! Snapshot names are relative to `/zynthian/zynthian-my-data/snapshots/`:
//! save takes a strict basename (`[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss`, no
//! `/`, no `..`) and refuses to overwrite unless `overwrite: true`; load only
//! accepts an existing listed snapshot (`name.zss` or `dir/name.zss`).
//! Errors are structured JSON `{ok: false, error}` with HTTP 400 (validation,
//! unknown snapshot/ZS3, overwrite conflict), 502 (ctrldev failure) or 504
//! (bounded timeout — `snapshot_load` gets the longest budget because the
//! restore rebuilds chains and engines).

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use topcoat::router::{StatusCode, content::Json};

use crate::AppState;

/// Per-request reply files written by the ctrldev driver.
const RESPONSES_DIR: &str = "/tmp/zynthian-webui/responses";
const LIST_TIMEOUT: Duration = Duration::from_millis(5_000);
const SAVE_TIMEOUT: Duration = Duration::from_millis(10_000);
/// A snapshot restore rebuilds chains/engines and reloads samples: the UI's
/// destructive action gets a larger, still bounded, budget.
const LOAD_TIMEOUT: Duration = Duration::from_millis(30_000);
const ZS3_SAVE_TIMEOUT: Duration = Duration::from_millis(10_000);
const ZS3_LOAD_TIMEOUT: Duration = Duration::from_millis(15_000);
const POLL_INTERVAL: Duration = Duration::from_millis(20);

// ---------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum SnapshotApiError {
    /// Client error: invalid name/body, unknown snapshot/ZS3, overwrite conflict.
    BadRequest(String),
    /// The ctrldev driver failed or could not be reached.
    Ctrldev(String),
    /// The driver did not answer within the bounded timeout.
    Timeout(String),
}

impl fmt::Display for SnapshotApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SnapshotApiError::BadRequest(message)
            | SnapshotApiError::Ctrldev(message)
            | SnapshotApiError::Timeout(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for SnapshotApiError {}

/// JSON error reply: `{"ok": false, "error": "..."}` with 400 / 502 / 504.
pub fn reply(result: Result<Value, SnapshotApiError>) -> (StatusCode, Json<Value>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(value)),
        Err(err) => {
            let (status, message) = match err {
                SnapshotApiError::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
                SnapshotApiError::Ctrldev(message) => (StatusCode::BAD_GATEWAY, message),
                SnapshotApiError::Timeout(message) => (StatusCode::GATEWAY_TIMEOUT, message),
            };
            (status, Json(json!({"ok": false, "error": message})))
        }
    }
}

fn from_driver_error(kind: &str, message: String) -> SnapshotApiError {
    match kind {
        "validation" | "not_found" | "conflict" => SnapshotApiError::BadRequest(message),
        _ => SnapshotApiError::Ctrldev(message),
    }
}

// ---------------------------------------------------------------------------
// Request bodies

#[derive(serde::Deserialize)]
pub struct SaveReq {
    pub name: String,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(serde::Deserialize)]
pub struct LoadReq {
    pub name: String,
}

#[derive(serde::Deserialize)]
pub struct Zs3LoadReq {
    pub id: String,
}

#[derive(serde::Deserialize, Default)]
pub struct Zs3SaveReq {
    #[serde(default)]
    pub title: Option<String>,
}

fn parse_body<T: serde::de::DeserializeOwned>(body: Value, what: &str) -> Result<T, SnapshotApiError> {
    serde_json::from_value(body)
        .map_err(|e| SnapshotApiError::BadRequest(format!("invalid {what} request body: {e}")))
}

/// Mirror of the driver's strict snapshot-name rule (`snapshot_save`).
///
/// The driver validates again and is authoritative; this only turns obvious
/// junk into an immediate 400 without a SysEx round trip.
fn validate_snapshot_name(raw: &str) -> Result<String, SnapshotApiError> {
    let name = raw.trim();
    let bad = || {
        SnapshotApiError::BadRequest(
            "invalid snapshot name: use a basename matching \
             [A-Za-z0-9][A-Za-z0-9 ._-]{0,63}.zss (no '/', no '..')"
                .into(),
        )
    };
    if !name.ends_with(".zss")
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(|c| c == '\0')
    {
        return Err(bad());
    }
    let stem = &name[..name.len() - 4];
    if stem.is_empty() || stem.len() > 64 {
        return Err(bad());
    }
    let mut chars = stem.chars();
    if !chars.next().map_or(false, |c| c.is_ascii_alphanumeric()) {
        return Err(bad());
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-')) {
        return Err(bad());
    }
    Ok(name.to_string())
}

// ---------------------------------------------------------------------------
// ctrldev request/response plumbing

fn response_path(id: u64) -> PathBuf {
    PathBuf::from(RESPONSES_DIR).join(format!("resp-{id}.json"))
}

fn with_ok(mut data: Value) -> Value {
    if let Some(obj) = data.as_object_mut() {
        obj.insert("ok".into(), Value::Bool(true));
    }
    data
}

/// Send one ctrldev command over the SysEx channel and wait for the driver's
/// per-request response file to carry our id.
async fn send_response_wait(
    state: &Arc<AppState>,
    command: &str,
    extra: Value,
    timeout: Duration,
) -> Result<Value, SnapshotApiError> {
    let id = crate::next_cmd_id(&state.cmd_seq);
    let mut cmd = json!({"cmd": command});
    if let (Some(obj), Some(extra)) = (cmd.as_object_mut(), extra.as_object()) {
        for (k, v) in extra {
            obj.insert(k.clone(), v.clone());
        }
    }
    if let Some(obj) = cmd.as_object_mut() {
        obj.insert("id".into(), json!(id));
    }
    let path = response_path(id);
    // A restarted server can reuse a request id when `state.json` did not
    // advance past the previous owner; drop any stale reply for this id
    // before sending so we cannot read an old answer.
    let _ = std::fs::remove_file(&path);
    let text = serde_json::to_string(&cmd).unwrap_or_default();
    if !state.bridge.send_ctrl(&text) {
        return Err(SnapshotApiError::Ctrldev(format!(
            "could not send '{command}' to the zynthian ctrldev driver"
        )));
    }
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(bytes) = std::fs::read(&path) {
            let doc: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            if doc.get("id").and_then(Value::as_u64) == Some(id) {
                let _ = std::fs::remove_file(&path);
                if doc.get("ok").and_then(Value::as_bool) == Some(true) {
                    return Ok(doc.get("data").cloned().unwrap_or(Value::Null));
                }
                let message = doc
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("ctrldev command failed")
                    .to_string();
                let kind = doc
                    .get("error_kind")
                    .and_then(Value::as_str)
                    .unwrap_or("internal");
                return Err(from_driver_error(kind, message));
            }
        }
        if Instant::now() >= deadline {
            return Err(SnapshotApiError::Timeout(format!(
                "'{command}' did not answer within {} ms",
                timeout.as_millis()
            )));
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

// ---------------------------------------------------------------------------
// Operations (called from the route handlers in `main.rs`)

pub async fn list(state: &Arc<AppState>) -> Result<Value, SnapshotApiError> {
    let data = send_response_wait(state, "snapshot_list", Value::Null, LIST_TIMEOUT).await?;
    Ok(with_ok(data))
}

pub async fn save(state: &Arc<AppState>, body: Value) -> Result<Value, SnapshotApiError> {
    let req: SaveReq = parse_body(body, "snapshot save")?;
    let name = validate_snapshot_name(&req.name)?;
    let extra = json!({"name": name, "overwrite": req.overwrite});
    let data = send_response_wait(state, "snapshot_save", extra, SAVE_TIMEOUT).await?;
    Ok(with_ok(data))
}

pub async fn load(state: &Arc<AppState>, body: Value) -> Result<Value, SnapshotApiError> {
    let req: LoadReq = parse_body(body, "snapshot load")?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(SnapshotApiError::BadRequest("name is required".into()));
    }
    let data = send_response_wait(
        state,
        "snapshot_load",
        json!({"name": name}),
        LOAD_TIMEOUT,
    )
    .await?;
    crate::reapply_device_routes(state).await;
    Ok(with_ok(data))
}

pub async fn zs3_save(state: &Arc<AppState>, body: Value) -> Result<Value, SnapshotApiError> {
    let req: Zs3SaveReq = parse_body(body, "zs3 save")?;
    let mut extra = json!({});
    if let Some(raw) = req.title.as_deref() {
        let title = raw.trim();
        if title.len() > 120 {
            return Err(SnapshotApiError::BadRequest(
                "title too long (max 120 characters)".into(),
            ));
        }
        if !title.is_empty() {
            if let Some(obj) = extra.as_object_mut() {
                obj.insert("title".into(), json!(title));
            }
        }
    }
    let data = send_response_wait(state, "zs3_save", extra, ZS3_SAVE_TIMEOUT).await?;
    Ok(with_ok(data))
}

pub async fn zs3_load(state: &Arc<AppState>, body: Value) -> Result<Value, SnapshotApiError> {
    let req: Zs3LoadReq = parse_body(body, "zs3 load")?;
    let id = req.id.trim();
    if id.is_empty() {
        return Err(SnapshotApiError::BadRequest("id is required".into()));
    }
    // `id` is overwritten with the request tag by `send_response_wait`, so the
    // ZS3 id travels under `zs3_id` (same convention as `preset_id`).
    let data = send_response_wait(state, "zs3_load", json!({"zs3_id": id}), ZS3_LOAD_TIMEOUT).await?;
    crate::reapply_device_routes(state).await;
    Ok(with_ok(data))
}

pub async fn zs3_step(state: &Arc<AppState>, forward: bool) -> Result<Value, SnapshotApiError> {
    let command = if forward { "zs3_next" } else { "zs3_prev" };
    let data = send_response_wait(state, command, Value::Null, ZS3_LOAD_TIMEOUT).await?;
    if data.get("changed").and_then(Value::as_bool) != Some(false) {
        crate::reapply_device_routes(state).await;
    }
    Ok(with_ok(data))
}

// ---------------------------------------------------------------------------
// Hidden deck recovery snapshot (`/api/decks/recovery*`)

/// `GET /api/decks/recovery`: hidden snapshot status + live healthy deck count.
pub async fn deck_recovery_status(state: &Arc<AppState>) -> Result<Value, SnapshotApiError> {
    let data = send_response_wait(
        state,
        "deck_recovery_status",
        Value::Null,
        LIST_TIMEOUT,
    )
    .await?;
    Ok(with_ok(data))
}

/// `POST /api/decks/recovery/save`: force-save the hidden recovery snapshot.
pub async fn deck_recovery_save(state: &Arc<AppState>) -> Result<Value, SnapshotApiError> {
    deck_recovery_save_with_timeout(state, SAVE_TIMEOUT).await
}

/// Shutdown path: same command with a short caller-provided timeout so the
/// process can exit within its hard bound.
pub async fn deck_recovery_save_with_timeout(
    state: &Arc<AppState>,
    timeout: Duration,
) -> Result<Value, SnapshotApiError> {
    let data = send_response_wait(
        state,
        "deck_recovery_save",
        Value::Null,
        timeout,
    )
    .await?;
    Ok(with_ok(data))
}

/// Restore the hidden recovery snapshot (`load_sequences=False` in the
/// driver) and re-assert server-owned input routes like a snapshot load.
pub async fn deck_recovery_load(state: &Arc<AppState>) -> Result<Value, SnapshotApiError> {
    let data = send_response_wait(
        state,
        "deck_recovery_load",
        Value::Null,
        LOAD_TIMEOUT,
    )
    .await?;
    crate::reapply_device_routes(state).await;
    Ok(with_ok(data))
}

/// `POST /api/decks/recovery/restore`: requires `{"confirm": true}` before
/// calling [`deck_recovery_load`].
pub async fn deck_recovery_restore(
    state: &Arc<AppState>,
    body: Value,
) -> Result<Value, SnapshotApiError> {
    let Some(object) = body.as_object() else {
        return Err(SnapshotApiError::BadRequest(
            "request body must be a JSON object".into(),
        ));
    };
    if object.get("confirm").and_then(Value::as_bool) != Some(true) {
        return Err(SnapshotApiError::BadRequest(
            "restore requires \"confirm\": true".into(),
        ));
    }
    deck_recovery_load(state).await
}
