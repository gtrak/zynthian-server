//! `/api/backup`, `/api/restore` and `/api/version`: config/session export,
//! validated atomic import, and the server version.
//!
//! Only the allowlisted data files under the data directory
//! (`/zynthian/zynthian-my-data`, override with `WEBUI_DATA_DIR` for tests) can
//! be exported or replaced — never certificates, secrets, environment files,
//! `.bak` copies, vendor data or arbitrary paths.  Missing files are skipped on
//! export; an unreadable or invalid JSON file fails the export with a clear
//! error instead of silently dropping data.
//!
//! Export envelope (downloaded as `zynthian-webui-backup.json`):
//!
//! ```json
//! {"format":"zynthian-webui-backup","version":1,"createdAt":1700000000,
//!  "files":{"webui-routes.json": [...], "webui-setlist.json": {...}}}
//! ```
//!
//! Restore requires `{"confirm":true,"backup":<envelope>}`.  The whole envelope
//! is validated before any file is touched (format, version, allowlisted keys
//! only, per-file JSON shapes, at most 2 MiB of file content).  Existing files
//! are copied aside first (`/root/backups/restore-<unix>/` when writable,
//! otherwise `<name>.pre-restore-<unix>` next to the file), every new body is
//! staged in a temp file and renamed into place, and a failed write rolls the
//! already-replaced files back from those copies.  Restored route rules are
//! reloaded into the live route table; decks + the hidden recovery snapshot
//! need a Zynthian UI restart, and Launchpad / MPK settings a webui restart
//! (the running Launchpad / MPK tasks own them).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use topcoat::{
    Result,
    context::{Cx, context},
    router::{
        Body, BodyLimit, HeaderValue, StatusCode, content::Json, header, response::Response,
        route,
    },
};

use crate::AppState;

/// Backup envelope identifier and the only accepted envelope version.
pub const BACKUP_FORMAT: &str = "zynthian-webui-backup";
pub const BACKUP_VERSION: u64 = 1;
/// Default data directory; `WEBUI_DATA_DIR` overrides it for tests.
pub const DATA_DIR: &str = "/zynthian/zynthian-my-data";
/// Where pre-restore copies go when the directory can be created.
const BACKUP_ROOT: &str = "/root/backups";
/// Files a backup may carry, in export order.  Anything else is rejected.
pub const ALLOWED_FILES: [&str; 8] = [
    "webui-decks.json",
    "webui-deck-recovery.zss",
    "webui-routes.json",
    "webui-seq.json",
    "webui-setlist.json",
    "webui-launchpad.json",
    "webui-favorites.json",
    "webui-mpk.json",
];
/// Files whose contents the server re-reads per request (or reloads on
/// restore), so a restore takes effect without restarting anything.  The
/// remaining allowlisted files need a restart: decks + the hidden recovery
/// snapshot are restored by the Zynthian UI, Launchpad and MPK settings are
/// owned by the running Launchpad / MPK tasks.
pub const LIVE_FILES: [&str; 4] = [
    "webui-routes.json",
    "webui-seq.json",
    "webui-setlist.json",
    "webui-favorites.json",
];
/// Maximum total size of the JSON file contents in one backup.
pub const MAX_BACKUP_BYTES: usize = 2 * 1024 * 1024;
/// Download filename advertised by `Content-Disposition`.
pub const BACKUP_FILENAME: &str = "zynthian-webui-backup.json";

// ---------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum BackupError {
    /// Client error: bad body, invalid envelope, unknown file, bad shape.
    BadRequest(String),
    /// The data directory could not be read or written.
    Internal(String),
}

impl BackupError {
    fn status(&self) -> StatusCode {
        match self {
            BackupError::BadRequest(_) => StatusCode::BAD_REQUEST,
            BackupError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    fn message(&self) -> &str {
        match self {
            BackupError::BadRequest(message) | BackupError::Internal(message) => message,
        }
    }
}

/// JSON error reply: `{"ok":false,"error":"..."}` with 400 / 500.
fn error_response(error: BackupError) -> Response {
    json_response(
        error.status(),
        &json!({"ok": false, "error": error.message()}),
    )
}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

// ---------------------------------------------------------------------------
// Data directory + clock

/// Data directory holding the allowlisted files (`WEBUI_DATA_DIR` or default).
pub fn data_dir() -> PathBuf {
    match std::env::var("WEBUI_DATA_DIR") {
        Ok(dir) if !dir.trim().is_empty() => PathBuf::from(dir.trim()),
        _ => PathBuf::from(DATA_DIR),
    }
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Export

/// Builds the backup envelope from the allowlisted files present in `dir`.
///
/// Missing files are skipped; an unreadable file or invalid JSON is an error
/// (a backup that silently lost a file would be worse than a failed download).
pub fn build_backup(dir: &Path) -> std::result::Result<Value, BackupError> {
    let mut files = Map::new();
    for name in ALLOWED_FILES {
        let path = dir.join(name);
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(BackupError::Internal(format!(
                    "could not read {name}: {error}"
                )));
            }
        };
        let value: Value = serde_json::from_str(&raw).map_err(|error| {
            BackupError::Internal(format!("{name} is not valid JSON: {error}"))
        })?;
        files.insert(name.to_string(), value);
    }
    Ok(json!({
        "format": BACKUP_FORMAT,
        "version": BACKUP_VERSION,
        "createdAt": now_unix(),
        "files": Value::Object(files),
    }))
}

// ---------------------------------------------------------------------------
// Restore validation

/// One validated file ready to be written: allowlisted name + pretty JSON text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct StagedFile {
    name: String,
    text: String,
}

/// Per-file shape check.  `webui-decks.json` is the minimal topology document
/// `{"decks":[{midi_chan,title,engine}]}` the ctrldev driver reads/writes,
/// `webui-deck-recovery.zss` is a real Zynthian snapshot object (requires
/// `chains` and `zs3` objects), `webui-routes.json` is the flat rule array the
/// server itself serializes; the rest are JSON objects.
fn validate_file_shape(name: &str, value: &Value) -> std::result::Result<(), BackupError> {
    let invalid = |detail: &str| {
        Err(BackupError::BadRequest(format!(
            "{name}: {detail}"
        )))
    };
    match name {
        "webui-routes.json" => {
            if value.as_array().is_none() {
                return invalid("expected a JSON array of route rules");
            }
            // The restored file is loaded into the live route table right
            // after the write, so it must parse as route rules.
            if serde_json::from_value::<Vec<crate::RouteRule>>(value.clone()).is_err() {
                return invalid("route rules are malformed");
            }
            Ok(())
        }
        "webui-decks.json" => {
            let Some(object) = value.as_object() else {
                return invalid("expected a JSON object with a \"decks\" array");
            };
            if object.get("decks").and_then(Value::as_array).is_none() {
                return invalid("expected a \"decks\" array");
            }
            Ok(())
        }
        "webui-deck-recovery.zss" => {
            let Some(object) = value.as_object() else {
                return invalid("expected a JSON object snapshot with \"chains\" and \"zs3\" objects");
            };
            if object.get("chains").and_then(Value::as_object).is_none() {
                return invalid("expected a \"chains\" object in the recovery snapshot");
            }
            if object.get("zs3").and_then(Value::as_object).is_none() {
                return invalid("expected a \"zs3\" object in the recovery snapshot");
            }
            Ok(())
        }
        _ => {
            if value.as_object().is_none() {
                return invalid("expected a JSON object");
            }
            Ok(())
        }
    }
}

/// Validates a backup envelope and returns the allowlisted files to write, in
/// `ALLOWED_FILES` order.  Nothing is written here: a failure leaves the data
/// directory untouched.
fn validate_envelope(backup: &Value) -> std::result::Result<Vec<StagedFile>, BackupError> {
    let object = backup
        .as_object()
        .ok_or_else(|| BackupError::BadRequest("backup must be a JSON object".to_string()))?;
    let format = object.get("format").and_then(Value::as_str).unwrap_or("");
    if format != BACKUP_FORMAT {
        return Err(BackupError::BadRequest(format!(
            "backup format must be \"{BACKUP_FORMAT}\""
        )));
    }
    let version = object.get("version").and_then(Value::as_u64);
    if version != Some(BACKUP_VERSION) {
        return Err(BackupError::BadRequest(format!(
            "backup version must be {BACKUP_VERSION}"
        )));
    }
    let files = object
        .get("files")
        .and_then(Value::as_object)
        .ok_or_else(|| BackupError::BadRequest("backup files must be a JSON object".to_string()))?;
    if files.is_empty() {
        return Err(BackupError::BadRequest(
            "backup contains no files".to_string(),
        ));
    }
    // Reject unknown keys (including path traversal attempts) before anything
    // else: only the allowlist can ever be written.
    if let Some(unknown) = files.keys().find(|key| !ALLOWED_FILES.contains(&key.as_str())) {
        return Err(BackupError::BadRequest(format!(
            "unexpected file in backup: {unknown}"
        )));
    }
    let mut staged: Vec<StagedFile> = Vec::with_capacity(files.len());
    let mut total = 0usize;
    for name in ALLOWED_FILES {
        let Some(value) = files.get(name) else {
            continue;
        };
        validate_file_shape(name, value)?;
        let text = serde_json::to_string_pretty(value).map_err(|error| {
            BackupError::BadRequest(format!("{name} could not be serialized: {error}"))
        })?;
        total = total.saturating_add(text.len());
        if total > MAX_BACKUP_BYTES {
            return Err(BackupError::BadRequest(format!(
                "backup is too large (limit {MAX_BACKUP_BYTES} bytes of file contents)"
            )));
        }
        staged.push(StagedFile {
            name: name.to_string(),
            text,
        });
    }
    if staged.is_empty() {
        return Err(BackupError::BadRequest(
            "backup contains no files".to_string(),
        ));
    }
    Ok(staged)
}

/// Parses and validates a `POST /api/restore` body.
fn parse_restore_body(body: &str) -> std::result::Result<Vec<StagedFile>, BackupError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|error| BackupError::BadRequest(format!("invalid JSON body: {error}")))?;
    let object = value
        .as_object()
        .ok_or_else(|| BackupError::BadRequest("restore body must be a JSON object".to_string()))?;
    let confirmed = object.get("confirm").and_then(Value::as_bool) == Some(true);
    if !confirmed {
        return Err(BackupError::BadRequest(
            "restore requires \"confirm\": true".to_string(),
        ));
    }
    let backup = object
        .get("backup")
        .ok_or_else(|| BackupError::BadRequest("backup envelope is required".to_string()))?;
    validate_envelope(backup)
}

// ---------------------------------------------------------------------------
// Restore

/// What a successful restore wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreOutcome {
    /// Allowlisted files that were replaced.
    pub restored: Vec<String>,
    /// Subset of `restored` that only takes effect after a restart.
    pub restart_required: Vec<String>,
}

/// `restore-<unix>` under `backup_root`, made unique if it already exists.
fn prepare_backup_dir(backup_root: &Path, ts: u64) -> Option<PathBuf> {
    let base = backup_root.join(format!("restore-{ts}"));
    let dir = unique_path(base);
    std::fs::create_dir_all(&dir).ok().map(|()| dir)
}

/// Appends `-1`, `-2`, ... to `base` until the path is free.
fn unique_path(base: PathBuf) -> PathBuf {
    if !base.exists() {
        return base;
    }
    let Some(name) = base.file_name().map(|n| n.to_string_lossy().to_string()) else {
        return base;
    };
    let parent = base.parent().map(Path::to_path_buf).unwrap_or_default();
    for n in 1..1000u32 {
        let candidate = parent.join(format!("{name}-{n}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

/// Restores a backup into `dir`, keeping pre-restore copies under
/// `backup_root` when it is writable (tests pass a temp directory there).
fn restore_into(
    dir: &Path,
    body: &str,
    backup_root: &Path,
) -> std::result::Result<RestoreOutcome, BackupError> {
    let staged = parse_restore_body(body)?;
    if let Err(error) = std::fs::create_dir_all(dir) {
        return Err(BackupError::Internal(format!(
            "could not create the data directory {}: {error}",
            dir.display()
        )));
    }
    let ts = now_unix();
    let backup_dir = prepare_backup_dir(backup_root, ts);

    // 1. Keep a copy of every existing target before touching anything.
    //    `None` marks a target that does not exist yet (removed on rollback).
    let mut originals: Vec<(PathBuf, Option<PathBuf>)> = Vec::with_capacity(staged.len());
    for file in &staged {
        let target = dir.join(&file.name);
        if !target.exists() {
            originals.push((target, None));
            continue;
        }
        let dest = match &backup_dir {
            Some(root) => root.join(&file.name),
            None => unique_path(dir.join(format!("{}.pre-restore-{ts}", file.name))),
        };
        std::fs::copy(&target, &dest).map_err(|error| {
            BackupError::Internal(format!("could not back up {}: {error}", file.name))
        })?;
        originals.push((target, Some(dest)));
    }

    // 2. Stage every new body in a temp file in the same directory.
    let mut temps: Vec<PathBuf> = Vec::with_capacity(staged.len());
    for file in &staged {
        let tmp = unique_path(dir.join(format!(".{}.restore.tmp", file.name)));
        if let Err(error) = std::fs::write(&tmp, file.text.as_bytes()) {
            let _ = std::fs::remove_file(&tmp);
            for temp in &temps {
                let _ = std::fs::remove_file(temp);
            }
            return Err(BackupError::Internal(format!(
                "could not stage {}: {error}",
                file.name
            )));
        }
        temps.push(tmp);
    }

    // 3. Atomically rename each staged file into place, rolling back the ones
    //    already replaced if any rename fails.
    let mut replaced = 0usize;
    for (index, file) in staged.iter().enumerate() {
        let target = dir.join(&file.name);
        if let Err(error) = std::fs::rename(&temps[index], &target) {
            rollback(&originals[..replaced]);
            for temp in &temps {
                let _ = std::fs::remove_file(temp);
            }
            return Err(BackupError::Internal(format!(
                "could not replace {}: {error}",
                file.name
            )));
        }
        replaced += 1;
    }

    let restored: Vec<String> = staged.into_iter().map(|file| file.name).collect();
    let restart_required: Vec<String> = restored
        .iter()
        .filter(|name| !LIVE_FILES.contains(&name.as_str()))
        .cloned()
        .collect();
    Ok(RestoreOutcome {
        restored,
        restart_required,
    })
}

/// Restores the originals of the already-replaced files (best effort).
fn rollback(originals: &[(PathBuf, Option<PathBuf>)]) {
    for (target, backup) in originals.iter().rev() {
        match backup {
            Some(source) => {
                let _ = std::fs::copy(source, target);
            }
            None => {
                let _ = std::fs::remove_file(target);
            }
        }
    }
}

/// Restores a backup into `dir`, keeping pre-restore copies in `/root/backups`.
pub fn restore(dir: &Path, body: &str) -> std::result::Result<RestoreOutcome, BackupError> {
    restore_into(dir, body, Path::new(BACKUP_ROOT))
}

// ---------------------------------------------------------------------------
// Routes

#[route(GET "/api/backup")]
async fn api_backup(cx: &Cx) -> Result<Response> {
    let _ = cx;
    match build_backup(&data_dir()) {
        Ok(envelope) => {
            let mut response = json_response(StatusCode::OK, &envelope);
            let disposition = format!("attachment; filename=\"{BACKUP_FILENAME}\"");
            if let Ok(value) = HeaderValue::from_str(&disposition) {
                response
                    .headers_mut()
                    .insert(header::CONTENT_DISPOSITION, value);
            }
            Ok(response)
        }
        Err(error) => Ok(error_response(error)),
    }
}

#[route(POST "/api/restore", with(BodyLimit::max(4 * 1024 * 1024)))]
async fn api_restore(cx: &Cx, body: String) -> Result<Response> {
    let state: Arc<AppState> = context::<Arc<AppState>>(cx).clone();
    let outcome = match restore(&data_dir(), &body) {
        Ok(outcome) => outcome,
        Err(error) => return Ok(error_response(error)),
    };
    if outcome
        .restored
        .iter()
        .any(|name| name == "webui-routes.json")
    {
        reload_routes(&state);
    }
    Ok(json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "restored": outcome.restored,
            "restart_required": outcome.restart_required,
        }),
    ))
}

/// Re-reads the restored route rules into the live table and re-applies the
/// ctrldev unroute off the request path (the SysEx round trips can take
/// seconds; the restore reply must not wait for them).
fn reload_routes(state: &Arc<AppState>) {
    let rules = crate::load_routes_at(&crate::routes_path());
    {
        let mut guard = state.routes.lock().unwrap_or_else(|e| e.into_inner());
        *guard = rules;
        state.bridge.set_rt_routes(crate::rt_route_table(&guard));
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        crate::reapply_device_routes(&state).await;
    });
}

/// `GET /api/version` payload: the crate version compiled into the binary.
fn version_reply() -> Value {
    json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

#[route(GET "/api/version")]
async fn api_version(cx: &Cx) -> Result<Json<Value>> {
    let _ = cx;
    Ok(Json(version_reply()))
}

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use topcoat::router::HeaderMap;

    static TEMP_DIRS: AtomicUsize = AtomicUsize::new(0);

    /// Fresh temp data directory + backup root for one test.
    fn temp_dirs(tag: &str) -> (PathBuf, PathBuf) {
        let n = TEMP_DIRS.fetch_add(1, Ordering::SeqCst);
        let base = std::env::temp_dir().join(format!(
            "webui-backup-test-{}-{n}-{tag}",
            std::process::id()
        ));
        let data = base.join("data");
        let backups = base.join("backups");
        std::fs::create_dir_all(&data).expect("data dir");
        std::fs::create_dir_all(&backups).expect("backup dir");
        (data, backups)
    }

    fn envelope(files: Value) -> Value {
        json!({
            "format": BACKUP_FORMAT,
            "version": BACKUP_VERSION,
            "createdAt": 1700000000u64,
            "files": files,
        })
    }

    fn restore_body(files: Value) -> String {
        json!({"confirm": true, "backup": envelope(files)}).to_string()
    }

    fn valid_files() -> Value {
        json!({
            "webui-decks.json": {"decks": [{"midi_chan": 0, "engine": "ZY", "title": "Deck 1"}]},
            "webui-deck-recovery.zss": {"chains": {"1": {"id": 1, "midi_chan": 0}}, "zs3": {}},
            "webui-routes.json": [
                {"dev": 1, "lo": 0, "hi": 127, "chan": 2, "device": "LPK25"}
            ],
            "webui-seq.json": {"names": ["Intro"], "active": 0, "arrangement": [], "arrangement_loop": false},
            "webui-setlist.json": {"items": [], "activeId": null},
            "webui-launchpad.json": {"root": 0, "scale": "minor pentatonic"},
            "webui-favorites.json": {"favorites": [], "recents": []},
            "webui-mpk.json": {"keysChan": null, "padsChan": null, "knobActions": [
                "presets", "focusDeck", "rack1", "rack2", "rack3", "rack4", "level", "balance"
            ]},
        })
    }

    // -- export -------------------------------------------------------------

    #[test]
    fn backup_envelope_skips_missing_files_and_keeps_json_values() {
        let (data, _) = temp_dirs("export");
        std::fs::write(
            data.join("webui-routes.json"),
            r#"[{"dev":1,"lo":0,"hi":127,"chan":2}]"#,
        )
        .expect("write routes");
        std::fs::write(data.join("webui-setlist.json"), r#"{"items":[],"activeId":"sl-1"}"#)
            .expect("write setlist");
        // Not allowlisted: never exported.
        std::fs::write(data.join("secret.env"), "TOKEN=1").expect("write secret");

        let backup = build_backup(&data).expect("backup");
        assert_eq!(backup["format"], BACKUP_FORMAT);
        assert_eq!(backup["version"], BACKUP_VERSION);
        assert!(backup["createdAt"].as_u64().expect("createdAt") > 0);
        let files = backup["files"].as_object().expect("files object");
        assert_eq!(files.len(), 2);
        assert!(files.contains_key("webui-routes.json"));
        assert!(files.contains_key("webui-setlist.json"));
        assert!(!files.contains_key("secret.env"));
        assert_eq!(files["webui-setlist.json"]["activeId"], "sl-1");
        assert_eq!(files["webui-routes.json"][0]["chan"], 2);
    }

    #[test]
    fn backup_export_fails_on_invalid_json_instead_of_dropping_it() {
        let (data, _) = temp_dirs("export-bad");
        std::fs::write(data.join("webui-routes.json"), "[{not json").expect("write bad");
        let error = build_backup(&data).expect_err("invalid JSON must fail");
        assert!(matches!(error, BackupError::Internal(_)));
        assert!(error.message().contains("webui-routes.json"));
    }

    #[test]
    fn backup_export_of_an_empty_directory_has_no_files() {
        let (data, _) = temp_dirs("empty");
        let backup = build_backup(&data).expect("backup");
        assert_eq!(backup["files"].as_object().expect("object").len(), 0);
    }

    // -- validation ---------------------------------------------------------

    #[test]
    fn restore_requires_confirm_true() {
        let body = json!({"backup": envelope(valid_files())}).to_string();
        let error = parse_restore_body(&body).expect_err("missing confirm");
        assert!(matches!(error, BackupError::BadRequest(_)));
        assert!(error.message().contains("confirm"));
        for value in [json!(false), json!("true"), json!(1), json!(null)] {
            let body = json!({"confirm": value, "backup": envelope(valid_files())}).to_string();
            assert!(parse_restore_body(&body).is_err(), "confirm={value}");
        }
        assert!(parse_restore_body("not json").is_err());
        assert!(parse_restore_body("[]").is_err());
    }

    #[test]
    fn restore_rejects_unknown_files_and_path_traversal() {
        for key in [
            "../webui-routes.json",
            "webui-routes.json.bak",
            "webui-routes.json/../../etc/passwd",
            "/etc/passwd",
            "webui-unknown.json",
            "webui-env.json",
        ] {
            let files = json!({ key: [] });
            let error = parse_restore_body(&restore_body(files)).expect_err("reject");
            assert!(
                error.message().contains("unexpected file in backup"),
                "{key}: {}",
                error.message()
            );
        }
    }

    #[test]
    fn restore_rejects_bad_envelopes_and_shapes() {
        let cases: Vec<(Value, &str)> = vec![
            (json!([]), "backup must be a JSON object"),
            (json!({"version": 1, "files": {}}), "format"),
            (json!({"format": "other", "version": 1, "files": {}}), "format"),
            (json!({"format": BACKUP_FORMAT, "version": 2, "files": {}}), "version"),
            (json!({"format": BACKUP_FORMAT, "version": "1", "files": {}}), "version"),
            (json!({"format": BACKUP_FORMAT, "version": 1, "files": []}), "files must be a JSON object"),
            (json!({"format": BACKUP_FORMAT, "version": 1, "files": {}}), "no files"),
            (json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-routes.json": {}}}), "array"),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-routes.json": [{"dev": "x"}]}}),
                "malformed",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-decks.json": []}}),
                "decks",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-decks.json": {"decks": {}}}}),
                "decks",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-deck-recovery.zss": []}}),
                "JSON object",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-deck-recovery.zss": {}}}),
                "chains",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-deck-recovery.zss": {"chains": []}}}),
                "chains",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-deck-recovery.zss": {"chains": {}}}}),
                "zs3",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-deck-recovery.zss": {"chains": {}, "zs3": []}}}),
                "zs3",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-setlist.json": []}}),
                "JSON object",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-seq.json": "x"}}),
                "JSON object",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-launchpad.json": 1}}),
                "JSON object",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-favorites.json": []}}),
                "JSON object",
            ),
            (
                json!({"format": BACKUP_FORMAT, "version": 1, "files": {"webui-mpk.json": []}}),
                "JSON object",
            ),
        ];
        for (backup, expected) in cases {
            let body = json!({"confirm": true, "backup": backup}).to_string();
            let error = parse_restore_body(&body)
                .expect_err(&format!("should reject {backup}"));
            assert!(matches!(error, BackupError::BadRequest(_)));
            assert!(
                error.message().contains(expected),
                "expected `{expected}` in `{}`",
                error.message()
            );
        }
    }

    #[test]
    fn restore_rejects_oversized_backups() {
        // One big JSON object per file, comfortably over the 2 MiB budget.
        let big: Vec<String> = (0..200_000).map(|i| format!("\"k{i}\": true")).collect();
        let huge = format!("{{{}}}", big.join(","));
        assert!(huge.len() > MAX_BACKUP_BYTES);
        let body = format!(
            r#"{{"confirm":true,"backup":{{"format":"{BACKUP_FORMAT}","version":{BACKUP_VERSION},"files":{{"webui-seq.json":{huge}}}}}}}"#
        );
        let error = parse_restore_body(&body).expect_err("oversized");
        assert!(error.message().contains("too large"), "{}", error.message());
    }

    // -- writes -------------------------------------------------------------

    #[test]
    fn restore_rejects_malformed_recovery_snapshot_with_400_shape() {
        let bad = [
            json!([]),
            json!({}),
            json!({"chains": {}}),
            json!({"zs3": {}}),
            json!({"chains": {}, "zs3": []}),
        ];
        for snapshot in bad {
            let body = restore_body(json!({"webui-deck-recovery.zss": snapshot}));
            let error = parse_restore_body(&body)
                .expect_err(&format!("recovery snapshot should be rejected: {snapshot}"));
            assert!(matches!(error, BackupError::BadRequest(_)));
            assert!(error.message().contains("webui-deck-recovery.zss"));
        }
        // Minimal valid shape is accepted (keys alongside chains/zs3).
        let body = restore_body(json!({
            "webui-deck-recovery.zss": {"chains": {}, "zs3": {}, "last_snapshot_fpath": "/x"}
        }));
        assert!(parse_restore_body(&body).is_ok());
    }

    #[test]
    fn restore_round_trips_files_and_keeps_pre_restore_copies() {
        let (data, backups) = temp_dirs("roundtrip");
        // Existing state that must be preserved as a pre-restore copy.
        std::fs::write(
            data.join("webui-routes.json"),
            r#"[{"dev":9,"lo":0,"hi":127,"chan":7}]"#,
        )
        .expect("write original routes");
        std::fs::write(data.join("webui-setlist.json"), r#"{"items":[],"activeId":null}"#)
            .expect("write original setlist");

        let body = restore_body(valid_files());
        let outcome = restore_into(&data, &body, &backups).expect("restore");
        assert_eq!(
            outcome.restored,
            vec![
                "webui-decks.json",
                "webui-deck-recovery.zss",
                "webui-routes.json",
                "webui-seq.json",
                "webui-setlist.json",
                "webui-launchpad.json",
                "webui-favorites.json",
                "webui-mpk.json",
            ]
        );
        assert_eq!(
            outcome.restart_required,
            vec![
                "webui-decks.json",
                "webui-deck-recovery.zss",
                "webui-launchpad.json",
                "webui-mpk.json",
            ]
        );

        // The restored files hold the backup contents.
        let routes: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("webui-routes.json")).expect("routes"),
        )
        .expect("routes json");
        assert_eq!(routes[0]["device"], "LPK25");
        let decks: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("webui-decks.json")).expect("decks"),
        )
        .expect("decks json");
        assert_eq!(decks["decks"][0]["title"], "Deck 1");

        // Pre-restore copies live in the backup dir and keep the old bytes.
        let backup_dirs: Vec<PathBuf> = std::fs::read_dir(&backups)
            .expect("backup root")
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .collect();
        assert_eq!(backup_dirs.len(), 1);
        let dir = &backup_dirs[0];
        assert!(dir.file_name().expect("name").to_string_lossy().starts_with("restore-"));
        assert!(dir.join("webui-routes.json").exists());
        assert!(dir.join("webui-setlist.json").exists());
        // Files that did not exist yet have no pre-restore copy.
        assert!(!dir.join("webui-decks.json").exists());
        let original = std::fs::read_to_string(dir.join("webui-routes.json")).expect("copy");
        assert!(original.contains(r#""dev":9"#));

        // No temp files are left behind.
        let leftovers: Vec<String> = std::fs::read_dir(&data)
            .expect("data dir")
            .filter_map(|entry| entry.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains(".restore.tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
    }

    #[test]
    fn restore_falls_back_to_sidecar_backups_when_the_backup_root_is_unwritable() {
        let (data, _) = temp_dirs("sidecar");
        std::fs::write(data.join("webui-setlist.json"), r#"{"items":["old"]}"#)
            .expect("write original");
        // A backup root under a path that cannot be a directory: /dev/null is
        // a character device, so create_dir_all below it fails.
        let unwritable = Path::new("/dev/null/backups");
        let body = restore_body(json!({"webui-setlist.json": {"items": ["new"], "activeId": null}}));
        let outcome = restore_into(&data, &body, unwritable).expect("restore");
        assert_eq!(outcome.restored, vec!["webui-setlist.json"]);
        assert!(outcome.restart_required.is_empty());

        let restored = std::fs::read_to_string(data.join("webui-setlist.json")).expect("restored");
        assert!(restored.contains("new"));
        let sidecars: Vec<PathBuf> = std::fs::read_dir(&data)
            .expect("data dir")
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| {
                path.file_name()
                    .map(|n| n.to_string_lossy().starts_with("webui-setlist.json.pre-restore-"))
                    .unwrap_or(false)
            })
            .collect();
        assert_eq!(sidecars.len(), 1);
        let copy = std::fs::read_to_string(&sidecars[0]).expect("sidecar copy");
        assert!(copy.contains("old"));
    }

    #[test]
    fn restore_rejects_without_touching_any_file() {
        let (data, backups) = temp_dirs("untouched");
        std::fs::write(data.join("webui-routes.json"), r#"[{"dev":1,"lo":0,"hi":127,"chan":0}]"#)
            .expect("write routes");
        let original = std::fs::read_to_string(data.join("webui-routes.json")).expect("read");

        // Valid routes file plus an unknown one: nothing may be written.
        let files = json!({
            "webui-routes.json": [],
            "secrets.json": {"token": "x"},
        });
        assert!(restore_into(&data, &restore_body(files), &backups).is_err());
        // Valid envelope with a malformed second file: still nothing written.
        let files = json!({
            "webui-routes.json": [],
            "webui-setlist.json": "nope",
        });
        assert!(restore_into(&data, &restore_body(files), &backups).is_err());
        // Missing confirm: nothing written.
        let body = json!({"backup": envelope(json!({"webui-routes.json": []}))}).to_string();
        assert!(restore_into(&data, &body, &backups).is_err());

        assert_eq!(
            std::fs::read_to_string(data.join("webui-routes.json")).expect("read"),
            original
        );
        assert!(!data.join("webui-setlist.json").exists());
        assert_eq!(
            std::fs::read_dir(&data)
                .expect("data dir")
                .filter_map(|entry| entry.ok())
                .count(),
            1
        );
        assert_eq!(
            std::fs::read_dir(&backups)
                .expect("backup root")
                .filter_map(|entry| entry.ok())
                .count(),
            0
        );
    }

    #[test]
    fn restore_keeps_every_pre_restore_copy_across_repeated_restores() {
        let (data, backups) = temp_dirs("repeat");
        std::fs::write(data.join("webui-seq.json"), r#"{"names":["a"]}"#).expect("write");
        let body = restore_body(json!({"webui-seq.json": {"names": ["b"]}}));
        restore_into(&data, &body, &backups).expect("first restore");
        restore_into(&data, &body, &backups).expect("second restore");
        let dirs: Vec<PathBuf> = std::fs::read_dir(&backups)
            .expect("backup root")
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .collect();
        // Same-second restores must not overwrite the earlier backup copy.
        assert_eq!(dirs.len(), 2, "backup dirs: {dirs:?}");
    }

    #[test]
    fn restart_required_lists_only_the_files_the_server_does_not_reload() {
        for name in LIVE_FILES {
            assert!(ALLOWED_FILES.contains(&name), "{name}");
        }
        let (data, backups) = temp_dirs("restart");
        let outcome = restore_into(&data, &restore_body(valid_files()), &backups).expect("restore");
        assert_eq!(
            outcome.restart_required,
            vec![
                "webui-decks.json",
                "webui-deck-recovery.zss",
                "webui-launchpad.json",
                "webui-mpk.json",
            ]
        );
        // A restore of only live files needs no restart at all.
        let outcome = restore_into(
            &data,
            &restore_body(json!({"webui-favorites.json": {"favorites": [], "recents": []}})),
            &backups,
        )
        .expect("restore");
        assert!(outcome.restart_required.is_empty());
    }

    #[test]
    fn version_reply_reports_the_crate_version() {
        let reply = version_reply();
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(reply.as_object().expect("object").len(), 2);
    }

    // -- router-level route shapes ------------------------------------------

    struct TestReply {
        status: StatusCode,
        headers: HeaderMap,
        body: String,
    }

    impl TestReply {
        fn header(&self, name: &'static str) -> Option<&str> {
            self.headers
                .get(topcoat::router::HeaderName::from_static(name))
                .and_then(|value| value.to_str().ok())
        }
    }

    async fn send(
        router: &topcoat::router::Router,
        method: topcoat::router::Method,
        path: &str,
    ) -> TestReply {
        use futures_util::StreamExt;
        let mut request = topcoat::router::request::Request::new(Body::empty());
        *request.method_mut() = method;
        *request.uri_mut() = path.parse().expect("request uri");
        let response = router.handle(request).await;
        let status = response.status();
        let headers = response.headers().clone();
        let mut stream = response.into_body().into_data_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            bytes.extend_from_slice(&chunk.expect("body chunk"));
        }
        TestReply {
            status,
            headers,
            body: String::from_utf8(bytes).expect("utf8 body"),
        }
    }

    #[tokio::test]
    async fn version_and_backup_routes_answer_with_documented_headers() {
        let router = topcoat::router::Router::builder()
            .route(api_version)
            .route(api_backup)
            .build();
        let get = topcoat::router::Method::GET;

        let version = send(&router, get.clone(), "/api/version").await;
        assert_eq!(version.status, StatusCode::OK);
        assert_eq!(version.header("content-type"), Some("application/json"));
        let json: Value = serde_json::from_str(&version.body).expect("version json");
        assert_eq!(json["ok"], true);
        assert_eq!(json["version"], env!("CARGO_PKG_VERSION"));

        // Read-only export of whatever allowlisted files exist in the default
        // data directory (empty on a host without one).
        let backup = send(&router, get, "/api/backup").await;
        assert_eq!(backup.status, StatusCode::OK);
        assert_eq!(backup.header("content-type"), Some("application/json"));
        assert_eq!(
            backup.header("content-disposition"),
            Some("attachment; filename=\"zynthian-webui-backup.json\"")
        );
        assert_eq!(backup.header("cache-control"), Some("no-store"));
        let json: Value = serde_json::from_str(&backup.body).expect("backup json");
        assert_eq!(json["format"], BACKUP_FORMAT);
        assert_eq!(json["version"], BACKUP_VERSION);
        assert!(json["createdAt"].as_u64().expect("createdAt") > 0);
        assert!(json["files"].is_object());
        // Only allowlisted names may ever appear.
        for name in json["files"].as_object().expect("files").keys() {
            assert!(ALLOWED_FILES.contains(&name.as_str()), "{name}");
        }
    }
}
