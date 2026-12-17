//! `/api/favorites*`: server-side preset favorites and recently used presets.
//!
//! Favorites live in a small JSON document
//! (`/zynthian/zynthian-my-data/webui-favorites.json`, override with
//! `WEBUI_FAVORITES_FILE` for tests) so they survive browser changes and are
//! shared by every client:
//!
//! ```json
//! {"favorites":[{"engine":"ZynAddSubFX","bank":"Brass","preset":"Trumpet","name":"Brass/Trumpet"}],
//!  "recents":[{"engine":"...","bank":"...","preset":"...","name":"..."}]}
//! ```
//!
//! Preset identity is the case-sensitive `(engine, bank, preset)` tuple; `name`
//! is an optional display string (falling back to `"<bank>/<preset>"`).  The
//! document is parsed defensively (invalid or duplicate entries are dropped,
//! caps are enforced), written atomically (`.tmp` + rename) and keeps the
//! previous valid document as `.bak` (best effort).  A missing file reads as
//! empty lists; a corrupt main document falls back to `.bak` when valid.
//!
//! Wire shapes (POST bodies are JSON objects; all replies are JSON):
//!
//! | route | request | extra reply fields |
//! |---|---|---|
//! | `GET /api/favorites` | — | — |
//! | `POST /api/favorites/toggle` | `{engine, bank, preset, name?}` | `"favorite": bool` |
//! | `POST /api/favorites/recent` | `{engine, bank, preset, name?}` | — |
//!
//! Every reply is `{"ok": true, "favorites": [...], "recents": [...]}` (plus
//! `favorite` for toggle).  Validation errors are JSON
//! `{"ok": false, "error": "..."}` with HTTP 400; persistence failures are the
//! same shape with HTTP 500.  A process-wide lock serializes read-modify-write
//! cycles so concurrent requests cannot lose updates.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use serde_json::{Value, json};
use topcoat::router::{StatusCode, content::Json};

/// Persisted favorites document (tests override it with `WEBUI_FAVORITES_FILE`).
const FAVORITES_FILE: &str = "/zynthian/zynthian-my-data/webui-favorites.json";
/// Favorites are a quick-recall aid: cap them so the file stays tiny.
pub const MAX_FAVORITES: usize = 64;
/// Recently played presets kept for quick recall.
pub const MAX_RECENTS: usize = 24;
/// Longest accepted engine/bank/preset/name string (Unicode scalar values).
const MAX_FIELD_CHARS: usize = 128;
const ALLOWED_INPUT_KEYS: [&str; 4] = ["engine", "bank", "preset", "name"];

static FILE_LOCK: Mutex<()> = Mutex::new(());

fn lock() -> MutexGuard<'static, ()> {
    FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn favorites_path() -> PathBuf {
    match std::env::var("WEBUI_FAVORITES_FILE") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path.trim()),
        _ => PathBuf::from(FAVORITES_FILE),
    }
}

// ---------------------------------------------------------------------------
// Errors

#[derive(Debug)]
pub enum FavoritesApiError {
    /// Invalid body/field/limit.
    BadRequest(String),
    /// The favorites document could not be read or persisted.
    Internal(String),
}

/// JSON error reply: `{"ok": false, "error": "..."}` with 400 / 500.
pub fn reply(result: Result<Value, FavoritesApiError>) -> (StatusCode, Json<Value>) {
    match result {
        Ok(value) => (StatusCode::OK, Json(value)),
        Err(err) => {
            let (status, message) = match err {
                FavoritesApiError::BadRequest(message) => (StatusCode::BAD_REQUEST, message),
                FavoritesApiError::Internal(message) => (StatusCode::INTERNAL_SERVER_ERROR, message),
            };
            (status, Json(json!({"ok": false, "error": message})))
        }
    }
}

fn io_error(action: &str, path: &Path, err: &std::io::Error) -> FavoritesApiError {
    FavoritesApiError::Internal(format!(
        "could not {action} the favorites file {}: {err}",
        path.display()
    ))
}

// ---------------------------------------------------------------------------
// Model

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FavoriteEntry {
    pub engine: String,
    pub bank: String,
    pub preset: String,
    pub name: String,
}

impl FavoriteEntry {
    fn matches(&self, engine: &str, bank: &str, preset: &str) -> bool {
        self.engine == engine && self.bank == bank && self.preset == preset
    }
}

/// One validated `(engine, bank, preset, name)` request entry.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PresetInput {
    engine: String,
    bank: String,
    preset: String,
    name: String,
}

impl PresetInput {
    fn into_entry(self) -> FavoriteEntry {
        FavoriteEntry {
            engine: self.engine,
            bank: self.bank,
            preset: self.preset,
            name: self.name,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FavoritesFile {
    pub favorites: Vec<FavoriteEntry>,
    pub recents: Vec<FavoriteEntry>,
}

// ---------------------------------------------------------------------------
// Persistence

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "webui-favorites.json".into());
    name.push(suffix);
    path.with_file_name(name)
}

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn truncate_chars(s: &str, max: usize) -> String {
    if char_len(s) <= max {
        return s.to_string();
    }
    s.chars().take(max).collect()
}

/// Parse one stored entry defensively; invalid entries are dropped.
fn parse_entry(raw: &Value) -> Option<FavoriteEntry> {
    let obj = raw.as_object()?;
    let field = |key: &str| -> Option<String> {
        let s = obj.get(key)?.as_str()?.trim();
        if s.is_empty() || char_len(s) > MAX_FIELD_CHARS {
            return None;
        }
        Some(s.to_string())
    };
    let engine = field("engine")?;
    let bank = field("bank")?;
    let preset = field("preset")?;
    let name = match obj.get("name") {
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                format!("{bank}/{preset}")
            } else {
                truncate_chars(t, MAX_FIELD_CHARS)
            }
        }
        _ => format!("{bank}/{preset}"),
    };
    Some(FavoriteEntry {
        engine,
        bank,
        preset,
        name,
    })
}

fn parse_entries(
    raw: Option<&Value>,
    cap: usize,
    file: &mut Vec<FavoriteEntry>,
) {
    let Some(items) = raw.and_then(Value::as_array) else {
        return;
    };
    for item in items {
        if file.len() >= cap {
            break;
        }
        let Some(entry) = parse_entry(item) else {
            continue;
        };
        if file
            .iter()
            .any(|existing| existing.matches(&entry.engine, &entry.bank, &entry.preset))
        {
            continue;
        }
        file.push(entry);
    }
}

/// Parse a favorites document defensively.  `None` means the text is not a
/// JSON object at all (corrupt document); an object with missing/invalid
/// fields still yields empty lists instead of failing.
fn parse_file(raw: &str) -> Option<FavoritesFile> {
    let doc = serde_json::from_str::<Value>(raw).ok()?;
    let obj = doc.as_object()?;
    let mut file = FavoritesFile::default();
    parse_entries(obj.get("favorites"), MAX_FAVORITES, &mut file.favorites);
    parse_entries(obj.get("recents"), MAX_RECENTS, &mut file.recents);
    Some(file)
}

fn read_valid(path: &Path) -> Option<FavoritesFile> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| parse_file(&raw))
}

/// Read the document: a missing file is empty; a corrupt main file falls back
/// to `.bak` when that backup is valid.
fn read_file(path: &Path) -> FavoritesFile {
    match std::fs::read_to_string(path) {
        Ok(raw) => parse_file(&raw)
            .or_else(|| read_valid(&sibling(path, ".bak")))
            .unwrap_or_default(),
        Err(_) => FavoritesFile::default(),
    }
}

/// Serialize + atomically replace `path`, keeping the previous valid document
/// as `<name>.bak` (best effort).
fn write_file(path: &Path, file: &FavoritesFile) -> Result<(), FavoritesApiError> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| io_error("create the directory for", path, &e))?;
        }
    }
    if let Ok(previous) = std::fs::read_to_string(path) {
        // Only back up a document that still parses; a corrupt file must not
        // overwrite a good backup.
        if parse_file(&previous).is_some() {
            let _ = std::fs::write(sibling(path, ".bak"), previous.as_bytes());
        }
    }
    let doc = json!({"favorites": file.favorites, "recents": file.recents});
    let text = serde_json::to_string_pretty(&doc)
        .map_err(|e| FavoritesApiError::Internal(format!("could not serialize favorites: {e}")))?;
    let tmp = sibling(path, ".tmp");
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| io_error("write", &tmp, &e))?;
    std::fs::rename(&tmp, path).map_err(|e| io_error("replace", path, &e))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Request validation

fn required_field(
    obj: &serde_json::Map<String, Value>,
    name: &str,
) -> Result<String, FavoritesApiError> {
    let raw = obj
        .get(name)
        .ok_or_else(|| FavoritesApiError::BadRequest(format!("{name} is required")))?;
    let s = raw
        .as_str()
        .ok_or_else(|| FavoritesApiError::BadRequest(format!("{name} must be a string")))?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(FavoritesApiError::BadRequest(format!("{name} is required")));
    }
    if char_len(trimmed) > MAX_FIELD_CHARS {
        return Err(FavoritesApiError::BadRequest(format!(
            "{name} must be at most {MAX_FIELD_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn parse_input(raw: &str) -> Result<PresetInput, FavoritesApiError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|e| FavoritesApiError::BadRequest(format!("invalid JSON: {e}")))?;
    let obj = value
        .as_object()
        .ok_or_else(|| FavoritesApiError::BadRequest("request body must be a JSON object".into()))?;
    for key in obj.keys() {
        if !ALLOWED_INPUT_KEYS.contains(&key.as_str()) {
            return Err(FavoritesApiError::BadRequest(format!(
                "unexpected field '{key}'"
            )));
        }
    }
    let engine = required_field(obj, "engine")?;
    let bank = required_field(obj, "bank")?;
    let preset = required_field(obj, "preset")?;
    let name = match obj.get("name") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if char_len(trimmed) > MAX_FIELD_CHARS {
                return Err(FavoritesApiError::BadRequest(format!(
                    "name must be at most {MAX_FIELD_CHARS} characters"
                )));
            }
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => {
            return Err(FavoritesApiError::BadRequest(
                "name must be a string".into(),
            ));
        }
    };
    let name = name.unwrap_or_else(|| format!("{bank}/{preset}"));
    Ok(PresetInput {
        engine,
        bank,
        preset,
        name,
    })
}

// ---------------------------------------------------------------------------
// Operations

fn view_json(file: &FavoritesFile) -> Value {
    json!({
        "ok": true,
        "favorites": file.favorites,
        "recents": file.recents,
    })
}

pub fn get() -> Result<Value, FavoritesApiError> {
    get_at(&favorites_path())
}

fn get_at(path: &Path) -> Result<Value, FavoritesApiError> {
    let _guard = lock();
    Ok(view_json(&read_file(path)))
}

pub fn toggle(raw: &str) -> Result<Value, FavoritesApiError> {
    toggle_at(&favorites_path(), raw)
}

fn toggle_at(path: &Path, raw: &str) -> Result<Value, FavoritesApiError> {
    let input = parse_input(raw)?;
    let _guard = lock();
    let mut file = read_file(path);
    let favorite = if let Some(index) = file
        .favorites
        .iter()
        .position(|entry| entry.matches(&input.engine, &input.bank, &input.preset))
    {
        file.favorites.remove(index);
        false
    } else {
        if file.favorites.len() >= MAX_FAVORITES {
            return Err(FavoritesApiError::BadRequest(format!(
                "favorites is full (max {MAX_FAVORITES})"
            )));
        }
        file.favorites.push(input.into_entry());
        true
    };
    write_file(path, &file)?;
    let mut view = view_json(&file);
    if let Value::Object(ref mut map) = view {
        map.insert("favorite".to_string(), json!(favorite));
    }
    Ok(view)
}

pub fn record_recent(raw: &str) -> Result<Value, FavoritesApiError> {
    recent_at(&favorites_path(), raw)
}

fn recent_at(path: &Path, raw: &str) -> Result<Value, FavoritesApiError> {
    let input = parse_input(raw)?;
    let _guard = lock();
    let mut file = read_file(path);
    file.recents
        .retain(|entry| !entry.matches(&input.engine, &input.bank, &input.preset));
    file.recents.insert(0, input.into_entry());
    file.recents.truncate(MAX_RECENTS);
    write_file(path, &file)?;
    Ok(view_json(&file))
}

// ---------------------------------------------------------------------------
// Tests (pure logic + file helpers; no HTTP, no box)

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEMP_FAVORITES: AtomicUsize = AtomicUsize::new(0);

    fn temp_file(tag: &str) -> PathBuf {
        let n = TEMP_FAVORITES.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "webui-favorites-test-{}-{n}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir.join("webui-favorites.json")
    }

    fn body(engine: &str, bank: &str, preset: &str, name: Option<&str>) -> String {
        match name {
            Some(name) => json!({
                "engine": engine,
                "bank": bank,
                "preset": preset,
                "name": name,
            })
            .to_string(),
            None => json!({
                "engine": engine,
                "bank": bank,
                "preset": preset,
            })
            .to_string(),
        }
    }

    fn fav(engine: &str, bank: &str, preset: &str, name: &str) -> FavoriteEntry {
        FavoriteEntry {
            engine: engine.to_string(),
            bank: bank.to_string(),
            preset: preset.to_string(),
            name: name.to_string(),
        }
    }

    #[test]
    fn toggle_adds_then_removes_by_case_sensitive_key() {
        let path = temp_file("toggle");
        let added = toggle_at(&path, &body("ZynAddSubFX", "Brass", "Trumpet", None)).unwrap();
        assert_eq!(added["ok"], json!(true));
        assert_eq!(added["favorite"], json!(true));
        assert_eq!(added["favorites"][0]["name"], json!("Brass/Trumpet"));

        // Different case is a different engine/preset key.
        let added_lower =
            toggle_at(&path, &body("zynaddsubfx", "Brass", "Trumpet", Some("lower"))).unwrap();
        assert_eq!(added_lower["favorite"], json!(true));
        assert_eq!(added_lower["favorites"].as_array().unwrap().len(), 2);

        // Same key toggles off regardless of the display name supplied.
        let removed =
            toggle_at(&path, &body("ZynAddSubFX", "Brass", "Trumpet", Some("other name")))
                .unwrap();
        assert_eq!(removed["favorite"], json!(false));
        let remaining = removed["favorites"].as_array().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["engine"], json!("zynaddsubfx"));
        // Recents are untouched by favorite toggles.
        assert_eq!(removed["recents"], json!([]));

        // Persisted state round-trips.
        let view = get_at(&path).unwrap();
        assert_eq!(view["favorites"], removed["favorites"]);
    }

    #[test]
    fn recent_prepends_dedupes_and_moves_existing_to_front() {
        let path = temp_file("recent");
        for i in 0..MAX_RECENTS {
            let preset = format!("P{i}");
            let view = recent_at(&path, &body("Zyn", "Bank", &preset, None)).unwrap();
            assert_eq!(view["recents"].as_array().unwrap().len(), i + 1);
            assert_eq!(view["recents"][0]["preset"], json!(preset));
        }
        assert_eq!(
            get_at(&path).unwrap()["recents"].as_array().unwrap().len(),
            MAX_RECENTS
        );
        // Replaying an existing preset moves it to the front, no duplicate.
        let moved = recent_at(&path, &body("Zyn", "Bank", "P5", Some("Bank/P5"))).unwrap();
        let recents = moved["recents"].as_array().unwrap();
        assert_eq!(recents.len(), MAX_RECENTS);
        assert_eq!(recents[0]["preset"], json!("P5"));
        assert_eq!(recents[0]["name"], json!("Bank/P5"));
        assert_eq!(
            recents
                .iter()
                .filter(|entry| entry["preset"] == json!("P5"))
                .count(),
            1
        );
        // A new entry pushes the oldest (P0) out of the capped list.
        let pushed = recent_at(&path, &body("Zyn", "Bank", "Newest", None)).unwrap();
        let recents = pushed["recents"].as_array().unwrap();
        assert_eq!(recents.len(), MAX_RECENTS);
        assert_eq!(recents[0]["preset"], json!("Newest"));
        assert!(recents.iter().all(|entry| entry["preset"] != json!("P0")));
    }

    #[test]
    fn toggle_rejects_invalid_bodies_and_reports_http_status() {
        let path = temp_file("invalid");
        let bad = [
            "not json".to_string(),
            "[]".to_string(),
            "{}".to_string(),
            json!({"engine": "", "bank": "B", "preset": "P"}).to_string(),
            json!({"engine": "E", "bank": "   ", "preset": "P"}).to_string(),
            json!({"engine": "E", "bank": "B"}).to_string(),
            json!({"engine": 1, "bank": "B", "preset": "P"}).to_string(),
            json!({"engine": "E", "bank": "B", "preset": "P", "name": 5}).to_string(),
            json!({"engine": "E", "bank": "B", "preset": "P", "extra": true}).to_string(),
            body(&"x".repeat(MAX_FIELD_CHARS + 1), "B", "P", None),
            body("E", "B", "P", Some(&"y".repeat(MAX_FIELD_CHARS + 1))),
        ];
        for raw in bad {
            let err = toggle_at(&path, &raw).expect_err("should reject");
            assert!(matches!(err, FavoritesApiError::BadRequest(_)), "{err:?}");
            let (status, _) = reply(Err(err));
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
        let err = recent_at(&path, "[]").expect_err("reject recent body");
        assert!(matches!(err, FavoritesApiError::BadRequest(_)));
        // A whitespace-padded name is stored trimmed; blank name falls back.
        let view = toggle_at(
            &path,
            &body("E", "B", "P", Some("  My Preset  ")),
        )
        .unwrap();
        assert_eq!(view["favorites"][0]["name"], json!("My Preset"));
        let view = toggle_at(&path, &body("E", "B", "P", Some("   "))).unwrap();
        assert_eq!(view["favorite"], json!(false));
        let view = toggle_at(&path, &body("E", "B", "P", Some("   "))).unwrap();
        assert_eq!(view["favorites"][0]["name"], json!("B/P"));
    }

    #[test]
    fn toggle_caps_favorites_at_64() {
        let path = temp_file("cap");
        for i in 0..MAX_FAVORITES {
            let preset = format!("P{i}");
            toggle_at(&path, &body("E", "B", &preset, None)).unwrap();
        }
        let err = toggle_at(&path, &body("E", "B", "overflow", None)).expect_err("cap");
        match err {
            FavoritesApiError::BadRequest(message) => assert!(message.contains("full")),
            other => panic!("unexpected error: {other:?}"),
        }
        // Toggling an existing favorite off still works at the cap.
        let removed = toggle_at(&path, &body("E", "B", "P0", None)).unwrap();
        assert_eq!(removed["favorite"], json!(false));
        assert_eq!(
            removed["favorites"].as_array().unwrap().len(),
            MAX_FAVORITES - 1
        );
    }

    #[test]
    fn defensive_parse_drops_invalid_and_duplicate_entries_and_caps_lists() {
        let raw = json!({
            "favorites": [
                {"engine": "E", "bank": "B", "preset": "P1", "name": "One"},
                {"engine": "E", "bank": "B", "preset": "P1", "name": "Duplicate"},
                {"engine": "", "bank": "B", "preset": "Bad"},
                {"engine": "E", "bank": "B", "preset": "P2"},
                {"engine": "E", "bank": "B", "preset": "P3", "name": 7},
                "junk",
            ],
            "recents": "not an array",
        })
        .to_string();
        let parsed = parse_file(&raw).expect("valid object");
        assert_eq!(parsed.favorites.len(), 3);
        assert_eq!(parsed.favorites[0].name, "One");
        assert_eq!(parsed.favorites[1].name, "B/P2");
        // A bad optional display name falls back instead of dropping the key.
        assert_eq!(parsed.favorites[2].preset, "P3");
        assert_eq!(parsed.favorites[2].name, "B/P3");
        assert!(parsed.recents.is_empty());

        let many: Vec<Value> = (0..100)
            .map(|i| json!({"engine": "E", "bank": "B", "preset": format!("P{i}")}))
            .collect();
        let parsed = parse_file(&json!({"favorites": many, "recents": many}).to_string())
            .expect("valid object");
        assert_eq!(parsed.favorites.len(), MAX_FAVORITES);
        assert_eq!(parsed.recents.len(), MAX_RECENTS);
        assert!(parse_file("not json").is_none());
        assert!(parse_file("[]").is_none());
        // Missing arrays read as empty lists, not corrupt.
        let parsed = parse_file("{}").expect("object");
        assert!(parsed.favorites.is_empty() && parsed.recents.is_empty());
    }

    #[test]
    fn missing_file_is_empty_and_corrupt_main_falls_back_to_bak() {
        let path = temp_file("fallback");
        let empty = get_at(&path).unwrap();
        assert_eq!(empty["favorites"], json!([]));
        assert_eq!(empty["recents"], json!([]));

        toggle_at(&path, &body("E", "B", "Good", Some("Good"))).unwrap();
        let good_text = std::fs::read_to_string(&path).expect("main");
        toggle_at(&path, &body("E", "B", "Second", None)).unwrap();
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"),
            good_text
        );

        std::fs::write(&path, b"{truncated").expect("corrupt main");
        let recovered = get_at(&path).unwrap();
        assert_eq!(recovered["favorites"][0]["preset"], json!("Good"));
        assert_eq!(recovered["favorites"].as_array().unwrap().len(), 1);

        // Corrupt main and corrupt backup -> empty lists, never a crash.
        std::fs::write(sibling(&path, ".bak"), b"also broken").expect("corrupt bak");
        let empty = get_at(&path).unwrap();
        assert_eq!(empty["favorites"], json!([]));
        assert_eq!(empty["recents"], json!([]));

        // Missing main ignores a stale backup (missing reads as empty).
        std::fs::remove_file(&path).expect("remove main");
        std::fs::write(sibling(&path, ".bak"), good_text.as_bytes()).expect("stale bak");
        let empty = get_at(&path).unwrap();
        assert_eq!(empty["favorites"], json!([]));
    }

    #[test]
    fn atomic_write_keeps_backup_and_reports_write_failure_as_500() {
        let path = temp_file("atomic");
        toggle_at(&path, &body("E", "B", "P", None)).unwrap();
        assert!(!sibling(&path, ".tmp").exists());
        let first_text = std::fs::read_to_string(&path).expect("first");
        toggle_at(&path, &body("E", "B", "Q", None)).unwrap();
        assert!(!sibling(&path, ".tmp").exists());
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"),
            first_text
        );

        // A corrupt main document must not clobber the good backup.
        std::fs::write(&path, b"broken").expect("corrupt");
        recent_at(&path, &body("E", "B", "Q", None)).unwrap();
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak kept"),
            first_text
        );

        // A path whose parent is a regular file cannot be written -> 500 JSON.
        let dir = temp_file("unwritable").parent().expect("dir").to_path_buf();
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"not a directory").expect("blocker");
        let unwritable = blocker.join("webui-favorites.json");
        let err = toggle_at(&unwritable, &body("E", "B", "P", None)).expect_err("write fails");
        assert!(matches!(err, FavoritesApiError::Internal(_)), "{err:?}");
        let (status, Json(body)) = reply(Err(err));
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["ok"], json!(false));
    }

    #[test]
    fn favorite_entry_identity_is_case_sensitive() {
        let entry = fav("ZynAddSubFX", "Brass", "Trumpet", "Brass/Trumpet");
        assert!(entry.matches("ZynAddSubFX", "Brass", "Trumpet"));
        assert!(!entry.matches("zynaddsubfx", "Brass", "Trumpet"));
        assert!(!entry.matches("ZynAddSubFX", "brass", "Trumpet"));
        assert!(!entry.matches("ZynAddSubFX", "Brass", "trumpet"));
    }
}
