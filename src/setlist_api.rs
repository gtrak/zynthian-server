//! `/api/setlist*`: persistent performance setlist of snapshots and ZS3 sections.
//!
//! The setlist is a small JSON document
//! (`/zynthian/zynthian-my-data/webui-setlist.json`, override with
//! `WEBUI_SETLIST_FILE` for tests) holding an ordered list of items plus the id
//! of the last item the box loaded:
//!
//! ```json
//! {"items":[
//!   {"id":"sl-1","kind":"snapshot","snapshot":"name.zss","title":"name"},
//!   {"id":"sl-2","kind":"zs3","snapshot":"name.zss","zs3Id":"zs3-1","title":"Verse"}
//! ],"activeId":null}
//! ```
//!
//! Every operation that touches the box is delegated to `snapshot_api`, so the
//! SysEx channel, response-file polling and timeouts are shared: this module
//! owns validation, persistence and item ordering only.  Writes are atomic
//! (`.tmp` + rename) and keep the previous valid document as `.bak`; a missing
//! file is an empty setlist and a corrupt file is parsed defensively (invalid
//! items are dropped, never a crash).
//!
//! Wire shapes (POST bodies are JSON objects; every reply is `ok: true` plus a
//! full view `{items, activeId, available}` where `available` is the
//! best-effort snapshot/ZS3 catalogue `{snapshots, current, zs3}` — empty when
//! the driver cannot be reached):
//!
//! | route | request | extra reply fields |
//! |---|---|---|
//! | `GET /api/setlist` | — | — |
//! | `POST /api/setlist/add` | `{kind:"snapshot", snapshot}` or `{kind:"zs3", zs3Id}` | `item` |
//! | `POST /api/setlist/remove` | `{id}` | `item` (the removed item) |
//! | `POST /api/setlist/move` | `{id, delta:-1\|1}` | `item` |
//! | `POST /api/setlist/load` | `{id}` | `item`, `changed:true`, `snapshot` |
//! | `POST /api/setlist/next` / `prev` | — | `item`, `changed` (+ `snapshot` when it loaded) |
//!
//! Errors are structured JSON `{ok: false, error}` with HTTP 400 (validation),
//! 404 (unknown item), 502 (ctrldev failure), 504 (bounded timeout) or 500 (the
//! setlist file could not be persisted).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use serde_json::{Value, json};
use topcoat::router::{StatusCode, content::Json};

use crate::AppState;
use crate::snapshot_api::{self, SnapshotApiError};

/// Persisted setlist document (tests override it with `WEBUI_SETLIST_FILE`).
const SETLIST_FILE: &str = "/zynthian/zynthian-my-data/webui-setlist.json";
/// A setlist is a performance aid, not a playlist: 128 entries is plenty.
pub const MAX_ITEMS: usize = 128;
/// Longest title kept in the document (matches the ZS3 title limit).
const MAX_TITLE_CHARS: usize = 120;

pub(crate) fn setlist_path() -> PathBuf {
    match std::env::var("WEBUI_SETLIST_FILE") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path.trim()),
        _ => PathBuf::from(SETLIST_FILE),
    }
}

// ---------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum SetlistApiError {
    /// Client error: invalid body/name, unknown snapshot or ZS3, full setlist.
    BadRequest(String),
    /// The referenced setlist item does not exist.
    NotFound(String),
    /// The ctrldev driver failed or could not be reached.
    Ctrldev(String),
    /// The driver did not answer within the bounded timeout.
    Timeout(String),
    /// The setlist document could not be read or persisted.
    Internal(String),
}

/// JSON error reply: `{"ok": false, "error": "..."}` with 400 / 404 / 502 / 504 / 500.
pub fn reply(result: Result<Value, SetlistApiError>) -> (StatusCode, Json<Value>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(value)),
        Err(err) => {
            let (status, message) = match err {
                SetlistApiError::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
                SetlistApiError::NotFound(message) => (StatusCode::NOT_FOUND, message),
                SetlistApiError::Ctrldev(message) => (StatusCode::BAD_GATEWAY, message),
                SetlistApiError::Timeout(message) => (StatusCode::GATEWAY_TIMEOUT, message),
                SetlistApiError::Internal(message) => (StatusCode::INTERNAL_SERVER_ERROR, message),
            };
            (status, Json(json!({"ok": false, "error": message})))
        }
    }
}

/// Snapshot/ZS3 failures keep their HTTP meaning when a setlist operation
/// surfaces them (`snapshot_api` is authoritative for the box side).
impl From<SnapshotApiError> for SetlistApiError {
    fn from(err: SnapshotApiError) -> Self {
        match err {
            SnapshotApiError::BadRequest(message) => SetlistApiError::BadRequest(message),
            SnapshotApiError::Ctrldev(message) => SetlistApiError::Ctrldev(message),
            SnapshotApiError::Timeout(message) => SetlistApiError::Timeout(message),
        }
    }
}

fn io_error(action: &str, path: &Path, err: &std::io::Error) -> SetlistApiError {
    SetlistApiError::Internal(format!(
        "could not {action} the setlist file {}: {err}",
        path.display()
    ))
}

// ---------------------------------------------------------------------------
// Model

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SetlistKind {
    Snapshot,
    Zs3,
}

impl SetlistKind {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "snapshot" => Some(Self::Snapshot),
            "zs3" => Some(Self::Zs3),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SetlistItem {
    pub id: String,
    pub kind: SetlistKind,
    pub snapshot: String,
    /// Only ZS3 items carry a `zs3Id`; snapshot items omit the key.
    #[serde(rename = "zs3Id", skip_serializing_if = "Option::is_none")]
    pub zs3_id: Option<String>,
    pub title: String,
}

impl SetlistItem {
    fn is_active(&self, active_id: Option<&str>) -> bool {
        active_id == Some(self.id.as_str())
    }
}

/// The whole persisted document.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SetlistFile {
    pub items: Vec<SetlistItem>,
    pub active_id: Option<String>,
}

/// File-only snapshot of the setlist (items + active id, no driver I/O).
///
/// Used by non-HTTP callers such as the Launchpad surface to render setlist
/// slots and detect edits without a ctrldev round trip.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SetlistStatus {
    pub items: Vec<SetlistItem>,
    pub active_id: Option<String>,
}

impl SetlistStatus {
    fn from_file(file: SetlistFile) -> Self {
        Self {
            items: file.items,
            active_id: file.active_id,
        }
    }

    /// Index of the active item inside `items`.
    pub fn active_index(&self) -> Option<usize> {
        let id = self.active_id.as_deref()?;
        self.items.iter().position(|item| item.id == id)
    }
}

/// Structured result of a reusable setlist load/step operation (no HTTP view
/// catalogue payload); shared by the HTTP routes and the Launchpad surface.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SetlistOutcome {
    pub items: Vec<SetlistItem>,
    pub active_id: Option<String>,
    pub item: Option<SetlistItem>,
    pub changed: bool,
}

impl SetlistOutcome {
    pub fn status(&self) -> SetlistStatus {
        SetlistStatus {
            items: self.items.clone(),
            active_id: self.active_id.clone(),
        }
    }
}

/// One ZS3 of the current snapshot, as offered by the driver's snapshot view.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Zs3Option {
    pub id: String,
    pub title: String,
    pub index: u32,
}

/// Snapshot/ZS3 catalogue a setlist action can pick from.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Available {
    pub snapshots: Vec<String>,
    pub current: Option<String>,
    pub zs3: Vec<Zs3Option>,
}

// ---------------------------------------------------------------------------
// Persistence

/// `webui-setlist.json` -> `webui-setlist.json.<suffix>`.
fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "webui-setlist.json".into());
    name.push(suffix);
    path.with_file_name(name)
}

fn read_raw(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

/// Parse a setlist document defensively: anything that does not validate is
/// dropped instead of failing the whole file, so a hand-edited or truncated
/// document can never take the endpoint (or the UI) down.
fn parse_file(raw: &str) -> SetlistFile {
    let Ok(doc) = serde_json::from_str::<Value>(raw) else {
        return SetlistFile::default();
    };
    let raw_items = doc
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut items: Vec<SetlistItem> = Vec::new();
    for raw_item in &raw_items {
        if items.len() >= MAX_ITEMS {
            break;
        }
        let Some(item) = parse_item(raw_item) else {
            continue;
        };
        if items.iter().any(|existing| existing.id == item.id) {
            continue;
        }
        items.push(item);
    }
    let active_id = doc
        .get("activeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .filter(|id| items.iter().any(|item| item.id == *id))
        .map(str::to_string);
    SetlistFile { items, active_id }
}

fn parse_item(raw: &Value) -> Option<SetlistItem> {
    let id = raw.get("id").and_then(Value::as_str)?.trim();
    if id.is_empty() {
        return None;
    }
    let kind = SetlistKind::parse(raw.get("kind").and_then(Value::as_str)?.trim())?;
    let snapshot = raw.get("snapshot").and_then(Value::as_str)?.trim();
    if snapshot.is_empty() {
        return None;
    }
    let zs3_id = raw
        .get("zs3Id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    // A ZS3 item without its ZS3 id cannot be loaded; drop it.
    let zs3_id = match kind {
        SetlistKind::Zs3 => Some(zs3_id?),
        SetlistKind::Snapshot => None,
    };
    let raw_title = raw.get("title").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let title = if raw_title.is_empty() {
        default_title(kind, snapshot, zs3_id.as_deref())
    } else {
        raw_title.chars().take(MAX_TITLE_CHARS).collect()
    };
    Some(SetlistItem {
        id: id.to_string(),
        kind,
        snapshot: snapshot.to_string(),
        zs3_id,
        title,
    })
}

/// Snapshot title: basename without the `.zss` extension (`dir/name.zss` -> `name`).
fn snapshot_title(name: &str) -> String {
    let base = name.rsplit('/').next().unwrap_or(name).trim();
    let stem = base
        .len()
        .checked_sub(4)
        .and_then(|cut| base.get(cut..).map(|ext| (cut, ext)))
        .filter(|(_, ext)| ext.eq_ignore_ascii_case(".zss"))
        .map(|(cut, _)| base[..cut].trim())
        .unwrap_or(base);
    if stem.is_empty() {
        base.to_string()
    } else {
        stem.to_string()
    }
}

fn default_title(kind: SetlistKind, snapshot: &str, zs3_id: Option<&str>) -> String {
    match kind {
        SetlistKind::Snapshot => snapshot_title(snapshot),
        SetlistKind::Zs3 => zs3_id.unwrap_or(snapshot).to_string(),
    }
}

/// Read the document at `path`; a missing or corrupt file is an empty setlist.
fn read_file(path: &Path) -> SetlistFile {
    read_raw(path).map(|raw| parse_file(&raw)).unwrap_or_default()
}

/// Read the setlist status from an explicit path (tests / callers with a path).
pub fn read_status_at(path: &Path) -> SetlistStatus {
    SetlistStatus::from_file(read_file(path))
}

/// Read the configured setlist file's items + active id (no driver I/O).
pub fn read_status() -> SetlistStatus {
    read_status_at(&setlist_path())
}

/// Whether `raw` is a setlist document worth keeping as a backup.
fn is_setlist_doc(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .is_ok_and(|doc| doc.get("items").is_some_and(Value::is_array))
}

/// Serialize + atomically replace `path`, keeping the previous *valid*
/// document next to it as `<name>.bak`.
///
/// The temp file lives beside the target so the rename stays inside one
/// filesystem: a crash between write and rename leaves the old file intact.
fn write_file(path: &Path, file: &SetlistFile) -> Result<(), SetlistApiError> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| io_error("create the directory for", path, &e))?;
        }
    }
    if let Some(previous) = read_raw(path) {
        // Back up only content that is still a valid setlist document; a
        // corrupt file must not overwrite a good backup.
        if is_setlist_doc(&previous) {
            let _ = std::fs::write(sibling(path, ".bak"), previous.as_bytes());
        }
    }
    let doc = json!({"items": file.items, "activeId": file.active_id});
    let text = serde_json::to_string_pretty(&doc)
        .map_err(|e| SetlistApiError::Internal(format!("could not serialize the setlist: {e}")))?;
    let tmp = sibling(path, ".tmp");
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| io_error("write", &tmp, &e))?;
    std::fs::rename(&tmp, path).map_err(|e| io_error("replace", path, &e))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Pure item operations

fn max_items_error() -> SetlistApiError {
    SetlistApiError::BadRequest(format!("setlist is full (max {MAX_ITEMS} items)"))
}

/// Next free `sl-<n>` id: short, stable and unique for the document.
fn next_item_id(items: &[SetlistItem]) -> String {
    let mut next = 1u32;
    for item in items {
        if let Some(n) = item.id.strip_prefix("sl-").and_then(|rest| rest.parse::<u32>().ok()) {
            next = next.max(n.saturating_add(1));
        }
    }
    loop {
        let candidate = format!("sl-{next}");
        if !items.iter().any(|item| item.id == candidate) {
            return candidate;
        }
        next += 1;
    }
}

/// Append a snapshot item; the name must be one of the listed snapshots.
fn add_snapshot(
    file: &mut SetlistFile,
    snapshot: &str,
    available: &Available,
) -> Result<SetlistItem, SetlistApiError> {
    let name = snapshot.trim();
    if name.is_empty() {
        return Err(SetlistApiError::BadRequest("snapshot is required".into()));
    }
    if !available.snapshots.iter().any(|listed| listed == name) {
        return Err(SetlistApiError::BadRequest(format!("unknown snapshot '{name}'")));
    }
    if file.items.len() >= MAX_ITEMS {
        return Err(max_items_error());
    }
    let item = SetlistItem {
        id: next_item_id(&file.items),
        kind: SetlistKind::Snapshot,
        snapshot: name.to_string(),
        zs3_id: None,
        title: snapshot_title(name),
    };
    file.items.push(item.clone());
    Ok(item)
}

/// Append a ZS3 item.  A ZS3 only exists inside the snapshot that was current
/// when it was saved, so the item records that snapshot as its context.
fn add_zs3(
    file: &mut SetlistFile,
    zs3_id: &str,
    available: &Available,
) -> Result<SetlistItem, SetlistApiError> {
    let id = zs3_id.trim();
    if id.is_empty() {
        return Err(SetlistApiError::BadRequest("zs3Id is required".into()));
    }
    let current = available
        .current
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            SetlistApiError::BadRequest(
                "no current snapshot: save or load a snapshot before adding a ZS3".into(),
            )
        })?;
    let zs3 = available
        .zs3
        .iter()
        .find(|option| option.id == id)
        .ok_or_else(|| {
            SetlistApiError::BadRequest(format!("unknown ZS3 '{id}' in snapshot '{current}'"))
        })?;
    if file.items.len() >= MAX_ITEMS {
        return Err(max_items_error());
    }
    let title = zs3.title.trim();
    let item = SetlistItem {
        id: next_item_id(&file.items),
        kind: SetlistKind::Zs3,
        snapshot: current.to_string(),
        zs3_id: Some(id.to_string()),
        title: if title.is_empty() {
            id.to_string()
        } else {
            title.to_string()
        },
    };
    file.items.push(item.clone());
    Ok(item)
}

/// Remove an item, clearing `activeId` when it pointed at that item.
fn remove_item(file: &mut SetlistFile, id: &str) -> Result<SetlistItem, SetlistApiError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(SetlistApiError::BadRequest("id is required".into()));
    }
    let Some(index) = file.items.iter().position(|item| item.id == id) else {
        return Err(SetlistApiError::NotFound(format!("unknown setlist item '{id}'")));
    };
    let item = file.items.remove(index);
    if item.is_active(file.active_id.as_deref()) {
        file.active_id = None;
    }
    Ok(item)
}

/// Move an item by `delta` (-1 up, 1 down), clamped at the ends.  Returns the
/// item and whether the order actually changed.
fn move_item(
    file: &mut SetlistFile,
    id: &str,
    delta: i64,
) -> Result<(SetlistItem, bool), SetlistApiError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(SetlistApiError::BadRequest("id is required".into()));
    }
    let Some(index) = file.items.iter().position(|item| item.id == id) else {
        return Err(SetlistApiError::NotFound(format!("unknown setlist item '{id}'")));
    };
    let last = file.items.len().saturating_sub(1) as i64;
    let target = (index as i64 + delta).clamp(0, last) as usize;
    if target == index {
        return Ok((file.items[index].clone(), false));
    }
    let item = file.items.remove(index);
    file.items.insert(target, item);
    Ok((file.items[target].clone(), true))
}

/// Outcome of resolving `next`/`prev` against the active item.
#[derive(Debug, PartialEq, Eq)]
struct StepTarget {
    /// Item index to load, or `None` when the step would run past the end.
    pub target: Option<usize>,
    /// Active item index (what an unchanging step reports).
    pub current: Option<usize>,
}

/// Resolve `next`/`prev` from `activeId` without wrapping.
///
/// A missing (or since-removed) `activeId` starts at the first item for `next`
/// and the last one for `prev`; reaching the end yields `target: None` so the
/// caller can answer `{changed: false}` without touching the box.
fn step_target(file: &SetlistFile, forward: bool) -> StepTarget {
    let len = file.items.len();
    if len == 0 {
        return StepTarget {
            target: None,
            current: None,
        };
    }
    let active = file
        .active_id
        .as_deref()
        .and_then(|id| file.items.iter().position(|item| item.id == id));
    let target = match active {
        None => Some(if forward { 0 } else { len - 1 }),
        Some(index) if forward => {
            if index + 1 < len {
                Some(index + 1)
            } else {
                None
            }
        }
        Some(index) => {
            if index > 0 {
                Some(index - 1)
            } else {
                None
            }
        }
    };
    StepTarget {
        target,
        current: active,
    }
}

// ---------------------------------------------------------------------------
// Request bodies

/// Parse a POST body, turning malformed JSON into a 400 JSON error rather than
/// the framework's plain-text rejection.
fn parse_json_body(raw: &str) -> Result<Value, SetlistApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SetlistApiError::BadRequest(
            "invalid setlist request body: empty".into(),
        ));
    }
    serde_json::from_str::<Value>(trimmed)
        .map_err(|e| SetlistApiError::BadRequest(format!("invalid setlist request body: {e}")))
}

enum AddTarget {
    Snapshot(String),
    Zs3(String),
}

fn parse_add(body: &Value) -> Result<AddTarget, SetlistApiError> {
    if !body.is_object() {
        return Err(SetlistApiError::BadRequest(
            "invalid setlist add request body: expected an object".into(),
        ));
    }
    let kind = body.get("kind").and_then(Value::as_str).map(str::trim).unwrap_or("");
    match kind {
        "snapshot" => {
            let name = body.get("snapshot").and_then(Value::as_str).map(str::trim).unwrap_or("");
            if name.is_empty() {
                return Err(SetlistApiError::BadRequest("snapshot is required".into()));
            }
            Ok(AddTarget::Snapshot(name.to_string()))
        }
        "zs3" => {
            let id = body.get("zs3Id").and_then(Value::as_str).map(str::trim).unwrap_or("");
            if id.is_empty() {
                return Err(SetlistApiError::BadRequest("zs3Id is required".into()));
            }
            Ok(AddTarget::Zs3(id.to_string()))
        }
        "" => Err(SetlistApiError::BadRequest(
            "kind is required (\"snapshot\" or \"zs3\")".into(),
        )),
        other => Err(SetlistApiError::BadRequest(format!(
            "unknown setlist item kind '{other}'"
        ))),
    }
}

fn parse_id(body: &Value) -> Result<String, SetlistApiError> {
    let id = body.get("id").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if id.is_empty() {
        return Err(SetlistApiError::BadRequest("id is required".into()));
    }
    Ok(id.to_string())
}

fn parse_move(body: &Value) -> Result<(String, i64), SetlistApiError> {
    let id = parse_id(body)?;
    let delta = body.get("delta").and_then(Value::as_i64).ok_or_else(|| {
        SetlistApiError::BadRequest("delta is required (-1 moves up, 1 moves down)".into())
    })?;
    if !(-1..=1).contains(&delta) {
        return Err(SetlistApiError::BadRequest("delta must be -1 or 1".into()));
    }
    Ok((id, delta))
}

// ---------------------------------------------------------------------------
// Driver views

fn zs3_option(raw: &Value) -> Option<Zs3Option> {
    let id = raw.get("id").and_then(Value::as_str)?.trim();
    if id.is_empty() {
        return None;
    }
    let title = raw.get("title").and_then(Value::as_str).map(str::trim).unwrap_or("");
    Some(Zs3Option {
        id: id.to_string(),
        title: if title.is_empty() {
            id.to_string()
        } else {
            title.to_string()
        },
        index: raw.get("index").and_then(Value::as_u64).unwrap_or(0) as u32,
    })
}

/// Read the catalogue out of a `snapshot_api` reply (`snapshot_list`/`load`).
fn available_from_reply(data: &Value) -> Available {
    let snapshots = data
        .get("snapshots")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let current = data
        .get("current")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    let zs3 = data
        .get("zs3")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(zs3_option).collect())
        .unwrap_or_default();
    Available {
        snapshots,
        current,
        zs3,
    }
}

/// Best-effort catalogue: the setlist still answers `ok: true` with an empty
/// `available` when the driver is unreachable.
async fn available_best_effort(state: &Arc<AppState>) -> Available {
    match snapshot_api::list(state).await {
        Ok(data) => available_from_reply(&data),
        Err(_) => Available::default(),
    }
}

/// Catalogue an `add` must validate against: a driver failure is the caller's
/// error (502/504), never a silent "empty snapshot list".
async fn available_required(state: &Arc<AppState>) -> Result<Available, SetlistApiError> {
    let data = snapshot_api::list(state).await?;
    Ok(available_from_reply(&data))
}

// ---------------------------------------------------------------------------
// Replies

fn view_json(file: &SetlistFile, available: &Available) -> Value {
    json!({
        "ok": true,
        "items": file.items,
        "activeId": file.active_id,
        "available": available,
    })
}

fn with_item(mut view: Value, item: &SetlistItem) -> Value {
    if let Some(obj) = view.as_object_mut() {
        obj.insert("item".into(), json!(item));
    }
    view
}

// ---------------------------------------------------------------------------
// Operations (called from the route handlers in `main.rs`)

/// `GET /api/setlist`.
pub async fn get(state: &Arc<AppState>) -> Result<Value, SetlistApiError> {
    let available = available_best_effort(state).await;
    let file = read_file(&setlist_path());
    Ok(view_json(&file, &available))
}

/// `POST /api/setlist/add`.
pub async fn add(state: &Arc<AppState>, raw: &str) -> Result<Value, SetlistApiError> {
    let body = parse_json_body(raw)?;
    let target = parse_add(&body)?;
    // The snapshot catalogue is fetched before taking the file guard: no lock
    // is ever held across a ctrldev round trip.
    let available = available_required(state).await?;
    let path = setlist_path();
    let _guard = state.setlist.lock().await;
    let mut file = read_file(&path);
    let item = match target {
        AddTarget::Snapshot(name) => add_snapshot(&mut file, &name, &available)?,
        AddTarget::Zs3(id) => add_zs3(&mut file, &id, &available)?,
    };
    write_file(&path, &file)?;
    Ok(with_item(view_json(&file, &available), &item))
}

/// `POST /api/setlist/remove`.
pub async fn remove(state: &Arc<AppState>, raw: &str) -> Result<Value, SetlistApiError> {
    let body = parse_json_body(raw)?;
    let id = parse_id(&body)?;
    let path = setlist_path();
    let (file, item) = {
        let _guard = state.setlist.lock().await;
        let mut file = read_file(&path);
        let item = remove_item(&mut file, &id)?;
        write_file(&path, &file)?;
        (file, item)
    };
    let available = available_best_effort(state).await;
    Ok(with_item(view_json(&file, &available), &item))
}

/// `POST /api/setlist/move`.
pub async fn move_entry(state: &Arc<AppState>, raw: &str) -> Result<Value, SetlistApiError> {
    let body = parse_json_body(raw)?;
    let (id, delta) = parse_move(&body)?;
    let path = setlist_path();
    let (file, item) = {
        let _guard = state.setlist.lock().await;
        let mut file = read_file(&path);
        let (item, changed) = move_item(&mut file, &id, delta)?;
        if changed {
            write_file(&path, &file)?;
        }
        (file, item)
    };
    let available = available_best_effort(state).await;
    Ok(with_item(view_json(&file, &available), &item))
}

/// `POST /api/setlist/load`.
pub async fn load(state: &Arc<AppState>, raw: &str) -> Result<Value, SetlistApiError> {
    let body = parse_json_body(raw)?;
    let id = parse_id(&body)?;
    let loaded = load_and_activate(state, &id).await?;
    Ok(loaded_view_json(loaded))
}

/// `POST /api/setlist/next` / `prev`.
pub async fn step(state: &Arc<AppState>, forward: bool) -> Result<Value, SetlistApiError> {
    match plan_step(forward) {
        StepPlan::Load(id) => {
            let loaded = load_and_activate(state, &id).await?;
            Ok(loaded_view_json(loaded))
        }
        StepPlan::Unchanged { file, item } => {
            // End of the setlist: report the unchanged active item without
            // touching the box.
            let available = available_best_effort(state).await;
            let mut view = view_json(&file, &available);
            if let Some(obj) = view.as_object_mut() {
                obj.insert("changed".into(), Value::Bool(false));
                obj.insert("item".into(), json!(item));
            }
            Ok(view)
        }
    }
}

/// Load one setlist item by id through the shared restore path (no HTTP view
/// payload); reusable by non-HTTP callers such as the Launchpad surface.
pub async fn load_item(state: &Arc<AppState>, id: &str) -> Result<SetlistOutcome, SetlistApiError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(SetlistApiError::BadRequest("id is required".into()));
    }
    let loaded = load_and_activate(state, id).await?;
    Ok(SetlistOutcome {
        items: loaded.file.items,
        active_id: loaded.file.active_id,
        item: Some(loaded.item),
        changed: true,
    })
}

/// Step to the next (`forward`) or previous setlist item through the shared
/// step/load path; reusable by non-HTTP callers such as the Launchpad surface.
pub async fn step_item(
    state: &Arc<AppState>,
    forward: bool,
) -> Result<SetlistOutcome, SetlistApiError> {
    match plan_step(forward) {
        StepPlan::Load(id) => load_item(state, &id).await,
        StepPlan::Unchanged { file, item } => Ok(SetlistOutcome {
            items: file.items,
            active_id: file.active_id,
            item,
            changed: false,
        }),
    }
}

enum StepPlan {
    Load(String),
    Unchanged {
        file: SetlistFile,
        item: Option<SetlistItem>,
    },
}

/// Resolve a next/prev step against the persisted setlist before any box I/O.
fn plan_step(forward: bool) -> StepPlan {
    let file = read_file(&setlist_path());
    let step = step_target(&file, forward);
    match step.target {
        Some(index) => StepPlan::Load(file.items[index].id.clone()),
        None => {
            let item = file
                .active_id
                .as_deref()
                .and_then(|id| file.items.iter().find(|item| item.id == id))
                .cloned();
            StepPlan::Unchanged { file, item }
        }
    }
}

/// Result of a successful load: the persisted document state plus the box
/// reply needed by the HTTP view.
struct Loaded {
    file: SetlistFile,
    item: SetlistItem,
    snapshot: Value,
    available: Available,
}

fn loaded_view_json(loaded: Loaded) -> Value {
    let mut view = view_json(&loaded.file, &loaded.available);
    if let Some(obj) = view.as_object_mut() {
        obj.insert("changed".into(), Value::Bool(true));
        obj.insert("item".into(), json!(loaded.item));
        obj.insert("snapshot".into(), loaded.snapshot);
    }
    view
}

/// Restore one setlist item on the box, then persist `activeId`.
///
/// `activeId` only moves after the box accepted the restore, so a failed load
/// leaves the setlist exactly where it was.
async fn load_and_activate(state: &Arc<AppState>, id: &str) -> Result<Loaded, SetlistApiError> {
    let path = setlist_path();
    let item = {
        let file = read_file(&path);
        file.items.iter().find(|item| item.id == id).cloned()
    };
    let Some(item) = item else {
        return Err(SetlistApiError::NotFound(format!(
            "unknown setlist item '{id}'"
        )));
    };
    // A restore rebuilds chains and samples (up to 30 s): no file guard is
    // held while it runs.
    let snapshot = restore_item(state, &item).await?;
    let available = available_from_reply(&snapshot);
    let _guard = state.setlist.lock().await;
    let mut file = read_file(&path);
    if file.items.iter().any(|existing| existing.id == item.id) {
        file.active_id = Some(item.id.clone());
        write_file(&path, &file)?;
    }
    Ok(Loaded {
        file,
        item,
        snapshot,
        available,
    })
}

/// Load the box state an item points at.  A ZS3 item first restores its
/// snapshot when that is not the current one, then loads the ZS3 itself.
async fn restore_item(state: &Arc<AppState>, item: &SetlistItem) -> Result<Value, SetlistApiError> {
    match item.kind {
        SetlistKind::Snapshot => Ok(snapshot_api::load(state, json!({"name": item.snapshot})).await?),
        SetlistKind::Zs3 => {
            let Some(zs3_id) = item.zs3_id.as_deref() else {
                return Err(SetlistApiError::BadRequest(format!(
                    "setlist item '{}' has no zs3Id",
                    item.id
                )));
            };
            let view = snapshot_api::list(state).await?;
            let current = available_from_reply(&view).current;
            if current.as_deref() != Some(item.snapshot.as_str()) {
                snapshot_api::load(state, json!({"name": item.snapshot})).await?;
            }
            Ok(snapshot_api::zs3_load(state, json!({"id": zs3_id})).await?)
        }
    }
}

// ---------------------------------------------------------------------------
// Tests (pure logic + file helpers; no box, no ctrldev)

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEMP_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_file(tag: &str) -> PathBuf {
        let n = TEMP_SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "webui-setlist-test-{}-{n}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir.join("webui-setlist.json")
    }

    fn item(id: &str, kind: &str, snapshot: &str, zs3: Option<&str>, title: &str) -> SetlistItem {
        SetlistItem {
            id: id.to_string(),
            kind: if kind == "zs3" {
                SetlistKind::Zs3
            } else {
                SetlistKind::Snapshot
            },
            snapshot: snapshot.to_string(),
            zs3_id: zs3.map(str::to_string),
            title: title.to_string(),
        }
    }

    fn available_fixture() -> Available {
        Available {
            snapshots: vec![
                "a.zss".to_string(),
                "song.zss".to_string(),
                "000-Factory/tpl.zss".to_string(),
            ],
            current: Some("song.zss".to_string()),
            zs3: vec![
                Zs3Option {
                    id: "zs3-1".to_string(),
                    title: "Verse".to_string(),
                    index: 0,
                },
                Zs3Option {
                    id: "zs3-2".to_string(),
                    title: "Chorus".to_string(),
                    index: 1,
                },
            ],
        }
    }

    fn file_with(items: Vec<SetlistItem>, active: Option<&str>) -> SetlistFile {
        SetlistFile {
            items,
            active_id: active.map(str::to_string),
        }
    }

    #[test]
    fn snapshot_titles_drop_extension_and_directory() {
        assert_eq!(snapshot_title("song.zss"), "song");
        assert_eq!(snapshot_title("000-Factory/tpl.zss"), "tpl");
        assert_eq!(snapshot_title("My Song.ZSS"), "My Song");
        assert_eq!(snapshot_title("plain"), "plain");
        assert_eq!(snapshot_title(".zss"), ".zss");
    }

    #[test]
    fn parse_file_tolerates_corrupt_and_partial_documents() {
        // Garbage and non-object documents are an empty setlist, never a panic.
        assert_eq!(parse_file("not json"), SetlistFile::default());
        assert_eq!(parse_file(""), SetlistFile::default());
        assert_eq!(parse_file("[]"), SetlistFile::default());
        assert_eq!(parse_file("{\"items\": 5}"), SetlistFile::default());

        // Invalid items are dropped, valid ones survive with trimmed fields.
        let doc = json!({
            "items": [
                {"id": " sl-1 ", "kind": "snapshot", "snapshot": " song.zss ", "title": " song "},
                {"id": "sl-2", "kind": "bogus", "snapshot": "a.zss", "title": "x"},
                {"id": "sl-3", "kind": "zs3", "snapshot": "a.zss", "title": "no zs3 id"},
                {"id": "sl-4", "kind": "zs3", "snapshot": "a.zss", "zs3Id": "zs3-1", "title": ""},
                {"id": "sl-1", "kind": "snapshot", "snapshot": "dup.zss", "title": "dup"},
                {"id": "", "kind": "snapshot", "snapshot": "a.zss", "title": "blank id"},
                {"id": "sl-5", "kind": "snapshot", "snapshot": "  ", "title": "blank snapshot"},
                {"id": "sl-6", "kind": "snapshot", "snapshot": "tpl.zss"}
            ],
            "activeId": "sl-4"
        });
        let file = parse_file(&doc.to_string());
        assert_eq!(
            file.items,
            vec![
                item("sl-1", "snapshot", "song.zss", None, "song"),
                item("sl-4", "zs3", "a.zss", Some("zs3-1"), "zs3-1"),
                item("sl-6", "snapshot", "tpl.zss", None, "tpl"),
            ]
        );
        assert_eq!(file.active_id.as_deref(), Some("sl-4"));

        // activeId that points nowhere is dropped.
        let stale = json!({
            "items": [{"id": "sl-1", "kind": "snapshot", "snapshot": "a.zss", "title": "a"}],
            "activeId": "sl-9"
        });
        assert_eq!(parse_file(&stale.to_string()).active_id, None);

        // A snapshot item never keeps a stray zs3Id.
        let stray = json!({
            "items": [{"id": "sl-1", "kind": "snapshot", "snapshot": "a.zss", "zs3Id": "zs3-1", "title": "a"}]
        });
        assert_eq!(parse_file(&stray.to_string()).items[0].zs3_id, None);
    }

    #[test]
    fn parse_file_caps_items_and_long_titles() {
        let many: Vec<Value> = (0..(MAX_ITEMS + 5))
            .map(|i| json!({"id": format!("sl-{i}"), "kind": "snapshot", "snapshot": "a.zss", "title": "a"}))
            .collect();
        let doc = json!({"items": many, "activeId": null});
        assert_eq!(parse_file(&doc.to_string()).items.len(), MAX_ITEMS);

        let long = "x".repeat(MAX_TITLE_CHARS + 10);
        let doc = json!({"items": [{"id": "sl-1", "kind": "snapshot", "snapshot": "a.zss", "title": long}]});
        assert_eq!(parse_file(&doc.to_string()).items[0].title.chars().count(), MAX_TITLE_CHARS);
    }

    #[test]
    fn missing_file_reads_as_empty_and_round_trips_through_disk() {
        let path = temp_file("roundtrip");
        assert_eq!(read_file(&path), SetlistFile::default());

        let file = file_with(
            vec![
                item("sl-1", "snapshot", "song.zss", None, "song"),
                item("sl-2", "zs3", "song.zss", Some("zs3-1"), "Verse"),
            ],
            Some("sl-2"),
        );
        write_file(&path, &file).expect("write");
        assert_eq!(read_file(&path), file);
        // No temp file survives a completed write; the first write has no backup.
        assert!(!sibling(&path, ".tmp").exists());
        assert!(!sibling(&path, ".bak").exists());

        let text = std::fs::read_to_string(&path).expect("read back");
        let doc: Value = serde_json::from_str(&text).expect("valid json");
        assert_eq!(doc["activeId"], json!("sl-2"));
        assert!(doc["items"][0].get("zs3Id").is_none(), "snapshot items omit zs3Id");
        assert_eq!(doc["items"][1]["zs3Id"], json!("zs3-1"));
        assert_eq!(
            doc["items"][1],
            json!({"id": "sl-2", "kind": "zs3", "snapshot": "song.zss", "zs3Id": "zs3-1", "title": "Verse"})
        );
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn write_keeps_previous_valid_document_as_backup() {
        let path = temp_file("backup");
        let first = file_with(vec![item("sl-1", "snapshot", "a.zss", None, "a")], None);
        write_file(&path, &first).expect("first write");
        let first_text = std::fs::read_to_string(&path).expect("read");

        let second = file_with(
            vec![
                item("sl-1", "snapshot", "a.zss", None, "a"),
                item("sl-2", "snapshot", "b.zss", None, "b"),
            ],
            Some("sl-2"),
        );
        write_file(&path, &second).expect("second write");
        assert_eq!(std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"), first_text);
        assert_eq!(read_file(&path), second);

        // A corrupt file is replaced without clobbering the good backup.
        std::fs::write(&path, b"{not json").expect("corrupt");
        let third = file_with(vec![item("sl-1", "snapshot", "c.zss", None, "c")], None);
        write_file(&path, &third).expect("third write");
        assert_eq!(std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"), first_text);
        assert_eq!(read_file(&path), third);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn add_snapshot_validates_against_the_listed_snapshots() {
        let mut file = SetlistFile::default();
        let available = available_fixture();
        let err = add_snapshot(&mut file, "missing.zss", &available);
        assert!(matches!(err, Err(SetlistApiError::BadRequest(_))));
        let err = add_snapshot(&mut file, "  ", &available);
        assert!(matches!(err, Err(SetlistApiError::BadRequest(_))));
        assert!(file.items.is_empty());

        let added = add_snapshot(&mut file, " song.zss ", &available).expect("add");
        assert_eq!(added, item("sl-1", "snapshot", "song.zss", None, "song"));
        assert_eq!(file.items.len(), 1);

        let nested = add_snapshot(&mut file, "000-Factory/tpl.zss", &available).expect("nested");
        assert_eq!(nested.id, "sl-2");
        assert_eq!(nested.title, "tpl");
    }

    #[test]
    fn add_zs3_requires_a_current_snapshot_and_a_known_zs3() {
        let mut file = SetlistFile::default();
        let available = available_fixture();

        let unknown = add_zs3(&mut file, "zs3-9", &available);
        assert!(matches!(unknown, Err(SetlistApiError::BadRequest(_))));
        let blank = add_zs3(&mut file, " ", &available);
        assert!(matches!(blank, Err(SetlistApiError::BadRequest(_))));

        let no_current = Available {
            current: None,
            ..available.clone()
        };
        let err = add_zs3(&mut file, "zs3-1", &no_current);
        assert!(matches!(err, Err(SetlistApiError::BadRequest(_))));
        assert!(file.items.is_empty());

        let added = add_zs3(&mut file, "zs3-1", &available).expect("add");
        assert_eq!(
            added,
            item("sl-1", "zs3", "song.zss", Some("zs3-1"), "Verse")
        );

        // An unnamed ZS3 falls back to its id as title.
        let untitled = Available {
            zs3: vec![Zs3Option {
                id: "zs3-3".to_string(),
                title: String::new(),
                index: 2,
            }],
            ..available.clone()
        };
        let fallback = add_zs3(&mut file, "zs3-3", &untitled).expect("untitled");
        assert_eq!(fallback.title, "zs3-3");
    }

    #[test]
    fn add_rejects_a_full_setlist() {
        let items: Vec<SetlistItem> = (1..=MAX_ITEMS)
            .map(|i| item(&format!("sl-{i}"), "snapshot", "a.zss", None, "a"))
            .collect();
        let mut file = file_with(items, None);
        let err = add_snapshot(&mut file, "a.zss", &available_fixture());
        assert!(matches!(err, Err(SetlistApiError::BadRequest(_))));
        assert_eq!(file.items.len(), MAX_ITEMS);
        let err = add_zs3(&mut file, "zs3-1", &available_fixture());
        assert!(matches!(err, Err(SetlistApiError::BadRequest(_))));
    }

    #[test]
    fn next_item_id_skips_ids_already_in_the_document() {
        assert_eq!(next_item_id(&[]), "sl-1");
        let items = vec![
            item("sl-1", "snapshot", "a.zss", None, "a"),
            item("sl-7", "snapshot", "a.zss", None, "a"),
        ];
        assert_eq!(next_item_id(&items), "sl-8");
        // Hand-edited ids that look numeric are respected, other ids ignored.
        let odd = vec![
            item("sl-x", "snapshot", "a.zss", None, "a"),
            item("sl-2", "snapshot", "a.zss", None, "a"),
        ];
        assert_eq!(next_item_id(&odd), "sl-3");
        // sl-2 present twice cannot happen (ids are unique) but the guard holds.
        let collision = vec![item("sl-1", "snapshot", "a.zss", None, "a")];
        assert_eq!(next_item_id(&collision), "sl-2");
    }

    #[test]
    fn remove_item_clears_active_id_and_rejects_unknown_items() {
        let mut file = file_with(
            vec![
                item("sl-1", "snapshot", "a.zss", None, "a"),
                item("sl-2", "snapshot", "b.zss", None, "b"),
            ],
            Some("sl-2"),
        );
        let unknown = remove_item(&mut file, "sl-9");
        assert!(matches!(unknown, Err(SetlistApiError::NotFound(_))));
        assert!(matches!(
            remove_item(&mut file, "  "),
            Err(SetlistApiError::BadRequest(_))
        ));

        let removed = remove_item(&mut file, "sl-1").expect("remove");
        assert_eq!(removed.id, "sl-1");
        // Not the active item: activeId stays.
        assert_eq!(file.active_id.as_deref(), Some("sl-2"));

        let removed_active = remove_item(&mut file, "sl-2").expect("remove active");
        assert_eq!(removed_active.id, "sl-2");
        assert_eq!(file.active_id, None);
        assert!(file.items.is_empty());
    }

    #[test]
    fn move_item_clamps_at_the_ends_and_ignores_zero() {
        let mut file = file_with(
            vec![
                item("sl-1", "snapshot", "a.zss", None, "a"),
                item("sl-2", "snapshot", "b.zss", None, "b"),
                item("sl-3", "snapshot", "c.zss", None, "c"),
            ],
            Some("sl-2"),
        );
        let ids = |f: &SetlistFile| f.items.iter().map(|i| i.id.clone()).collect::<Vec<_>>();

        // delta 0 is ignored.
        let (moved, changed) = move_item(&mut file, "sl-2", 0).expect("zero");
        assert_eq!(moved.id, "sl-2");
        assert!(!changed);
        assert_eq!(ids(&file), vec!["sl-1", "sl-2", "sl-3"]);

        // First item cannot move up.
        let (moved, changed) = move_item(&mut file, "sl-1", -1).expect("clamped up");
        assert_eq!(moved.id, "sl-1");
        assert!(!changed);
        assert_eq!(ids(&file), vec!["sl-1", "sl-2", "sl-3"]);

        // Middle item moves both ways.
        let (moved, changed) = move_item(&mut file, "sl-2", -1).expect("up");
        assert_eq!(moved.id, "sl-2");
        assert!(changed);
        assert_eq!(ids(&file), vec!["sl-2", "sl-1", "sl-3"]);
        let (_, changed) = move_item(&mut file, "sl-3", -1).expect("up again");
        assert!(changed);
        assert_eq!(ids(&file), vec!["sl-2", "sl-3", "sl-1"]);

        // Last item cannot move down.
        let (moved, changed) = move_item(&mut file, "sl-1", 1).expect("clamped down");
        assert_eq!(moved.id, "sl-1");
        assert!(!changed);
        assert_eq!(ids(&file), vec!["sl-2", "sl-3", "sl-1"]);

        // activeId follows the item (it is an id, not an index).
        assert_eq!(file.active_id.as_deref(), Some("sl-2"));

        assert!(matches!(
            move_item(&mut file, "sl-9", 1),
            Err(SetlistApiError::NotFound(_))
        ));
    }

    #[test]
    fn step_target_walks_from_the_active_item_without_wrapping() {
        let empty = SetlistFile::default();
        assert_eq!(
            step_target(&empty, true),
            StepTarget {
                target: None,
                current: None
            }
        );

        let three = file_with(
            vec![
                item("sl-1", "snapshot", "a.zss", None, "a"),
                item("sl-2", "snapshot", "b.zss", None, "b"),
                item("sl-3", "snapshot", "c.zss", None, "c"),
            ],
            None,
        );
        // No active item: next starts at the first, prev at the last.
        assert_eq!(
            step_target(&three, true),
            StepTarget {
                target: Some(0),
                current: None
            }
        );
        assert_eq!(
            step_target(&three, false),
            StepTarget {
                target: Some(2),
                current: None
            }
        );
        // A stale activeId behaves like a missing one.
        let stale = SetlistFile {
            items: three.items.clone(),
            active_id: Some("sl-9".to_string()),
        };
        assert_eq!(step_target(&stale, true).target, Some(0));
        assert_eq!(step_target(&stale, false).target, Some(2));

        // Walking from the middle.
        let mid = SetlistFile {
            items: three.items.clone(),
            active_id: Some("sl-2".to_string()),
        };
        assert_eq!(step_target(&mid, true).target, Some(2));
        assert_eq!(step_target(&mid, false).target, Some(0));

        // Ends do not wrap.
        let at_end = SetlistFile {
            items: three.items.clone(),
            active_id: Some("sl-3".to_string()),
        };
        assert_eq!(
            step_target(&at_end, true),
            StepTarget {
                target: None,
                current: Some(2)
            }
        );
        let at_start = SetlistFile {
            items: three.items.clone(),
            active_id: Some("sl-1".to_string()),
        };
        assert_eq!(
            step_target(&at_start, false),
            StepTarget {
                target: None,
                current: Some(0)
            }
        );

        // A single item has nowhere to step, but reports itself.
        let single = file_with(vec![item("sl-1", "snapshot", "a.zss", None, "a")], Some("sl-1"));
        assert_eq!(
            step_target(&single, true),
            StepTarget {
                target: None,
                current: Some(0)
            }
        );
        assert_eq!(
            step_target(&single, false),
            StepTarget {
                target: None,
                current: Some(0)
            }
        );
    }

    #[test]
    fn available_from_reply_reads_the_driver_snapshot_view() {
        let reply = json!({
            "ok": true,
            "snapshots": ["a.zss", "song.zss"],
            "current": "song.zss",
            "zs3": [
                {"id": "zs3-1", "title": "Verse", "index": 0},
                {"id": "zs3-2", "title": null, "index": 1},
                {"title": "no id", "index": 2},
                {"id": "  ", "title": "blank", "index": 3}
            ],
            "current_zs3": "zs3-1",
            "loaded": "song.zss"
        });
        assert_eq!(
            available_from_reply(&reply),
            Available {
                snapshots: vec!["a.zss".to_string(), "song.zss".to_string()],
                current: Some("song.zss".to_string()),
                zs3: vec![
                    Zs3Option {
                        id: "zs3-1".to_string(),
                        title: "Verse".to_string(),
                        index: 0
                    },
                    Zs3Option {
                        id: "zs3-2".to_string(),
                        title: "zs3-2".to_string(),
                        index: 1
                    },
                ],
            }
        );

        // A reply without a snapshot view (or a null one) is an empty catalogue.
        assert_eq!(available_from_reply(&json!({"ok": true})), Available::default());
        assert_eq!(available_from_reply(&Value::Null), Available::default());
        assert_eq!(
            available_from_reply(&json!({"snapshots": [], "current": "", "zs3": null})),
            Available::default()
        );
    }

    #[test]
    fn request_bodies_are_validated_before_touching_the_box() {
        assert!(matches!(
            parse_json_body(""),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_json_body("{not json"),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert_eq!(parse_json_body(" {\"id\":\"sl-1\"} ").expect("json"), json!({"id": "sl-1"}));

        assert!(matches!(
            parse_add(&json!({})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_add(&json!({"kind": "bogus"})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_add(&json!({"kind": "snapshot"})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_add(&json!({"kind": "zs3"})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_add(&json!("snapshot")),
            Err(SetlistApiError::BadRequest(_))
        ));
        match parse_add(&json!({"kind": "snapshot", "snapshot": " a.zss "})) {
            Ok(AddTarget::Snapshot(name)) => assert_eq!(name, "a.zss"),
            _ => panic!("expected a snapshot target"),
        }
        match parse_add(&json!({"kind": "zs3", "zs3Id": "zs3-1"})) {
            Ok(AddTarget::Zs3(id)) => assert_eq!(id, "zs3-1"),
            _ => panic!("expected a zs3 target"),
        }

        assert!(matches!(
            parse_id(&json!({})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert_eq!(parse_id(&json!({"id": " sl-1 "})).expect("id"), "sl-1");

        assert_eq!(parse_move(&json!({"id": "sl-1", "delta": -1})).expect("move"), ("sl-1".into(), -1));
        assert_eq!(parse_move(&json!({"id": "sl-1", "delta": 0})).expect("move"), ("sl-1".into(), 0));
        assert!(matches!(
            parse_move(&json!({"id": "sl-1"})),
            Err(SetlistApiError::BadRequest(_))
        ));
        assert!(matches!(
            parse_move(&json!({"id": "sl-1", "delta": 5})),
            Err(SetlistApiError::BadRequest(_))
        ));
    }

    #[test]
    fn reply_maps_errors_onto_the_snapshot_api_status_codes() {
        let ok = reply(Ok(json!({"ok": true})));
        assert_eq!(ok.0, StatusCode::OK);
        let bad = reply(Err(SetlistApiError::BadRequest("bad".into())));
        assert_eq!(bad.0, StatusCode::BAD_REQUEST);
        assert_eq!(bad.1.0, json!({"ok": false, "error": "bad"}));
        assert_eq!(
            reply(Err(SetlistApiError::NotFound("gone".into()))).0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            reply(Err(SetlistApiError::Ctrldev("driver".into()))).0,
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(
            reply(Err(SetlistApiError::Timeout("slow".into()))).0,
            StatusCode::GATEWAY_TIMEOUT
        );
        assert_eq!(
            reply(Err(SetlistApiError::Internal("disk".into()))).0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
        // Snapshot failures keep their meaning through the conversion.
        let from_snap: SetlistApiError =
            SnapshotApiError::Timeout("snapshot_load slow".into()).into();
        assert_eq!(reply(Err(from_snap)).0, StatusCode::GATEWAY_TIMEOUT);
        let from_snap: SetlistApiError =
            SnapshotApiError::BadRequest("unknown snapshot".into()).into();
        assert_eq!(reply(Err(from_snap)).0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn read_status_at_exposes_items_and_active_index() {
        let path = temp_file("status");
        // Missing and corrupt files both read as an empty status.
        assert_eq!(read_status_at(&path), SetlistStatus::default());
        std::fs::write(&path, b"{not json").expect("write corrupt");
        assert_eq!(read_status_at(&path), SetlistStatus::default());

        let file = file_with(
            vec![
                item("sl-1", "snapshot", "a.zss", None, "a"),
                item("sl-2", "snapshot", "b.zss", None, "b"),
            ],
            Some("sl-2"),
        );
        write_file(&path, &file).expect("write");
        let status = read_status_at(&path);
        assert_eq!(status.items, file.items);
        assert_eq!(status.active_id.as_deref(), Some("sl-2"));
        assert_eq!(status.active_index(), Some(1));

        let outcome = SetlistOutcome {
            items: file.items.clone(),
            active_id: Some("sl-1".to_string()),
            item: Some(file.items[0].clone()),
            changed: true,
        };
        assert_eq!(
            outcome.status(),
            SetlistStatus {
                items: file.items.clone(),
                active_id: Some("sl-1".to_string()),
            }
        );
        assert_eq!(outcome.status().active_index(), Some(0));

        // A stale activeId in the file is dropped on read.
        let mut stale = file.clone();
        stale.active_id = Some("sl-9".to_string());
        write_file(&path, &stale).expect("write stale");
        let status = read_status_at(&path);
        assert_eq!(status.active_id, None);
        assert_eq!(status.active_index(), None);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn view_json_carries_items_active_and_available() {
        let file = file_with(
            vec![item("sl-1", "snapshot", "song.zss", None, "song")],
            Some("sl-1"),
        );
        let view = view_json(&file, &available_fixture());
        assert_eq!(view["ok"], json!(true));
        assert_eq!(view["activeId"], json!("sl-1"));
        assert_eq!(
            view["items"],
            json!([{"id": "sl-1", "kind": "snapshot", "snapshot": "song.zss", "title": "song"}])
        );
        assert_eq!(
            view["available"],
            json!({
                "snapshots": ["a.zss", "song.zss", "000-Factory/tpl.zss"],
                "current": "song.zss",
                "zs3": [
                    {"id": "zs3-1", "title": "Verse", "index": 0},
                    {"id": "zs3-2", "title": "Chorus", "index": 1}
                ]
            })
        );
        let empty = view_json(&SetlistFile::default(), &Available::default());
        assert_eq!(empty["activeId"], Value::Null);
        assert_eq!(empty["items"], json!([]));
        assert_eq!(
            empty["available"],
            json!({"snapshots": [], "current": null, "zs3": []})
        );

        let with = with_item(view, &item("sl-1", "snapshot", "song.zss", None, "song"));
        assert_eq!(with["item"]["id"], json!("sl-1"));
    }
}
