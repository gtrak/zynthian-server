//! Scenes (zynseq phrase rows), metadata and scene-level transport.
//!
//! A *scene* is one phrase row of zynseq scene 0 (see `seq_api.rs` for the
//! deck layout).  Phrase 0 is the default scene and the original API keeps
//! operating on it; the new `/api/seq/scene/*` routes manage the other rows.
//!
//! Product metadata (scene names, the last launcher-selected scene and the
//! song arrangement chain) lives in
//! `/zynthian/zynthian-my-data/webui-seq.json` (override `WEBUI_SEQ_FILE`
//! for tests):
//!
//! ```json
//! {"names": ["Scene 1", "Verse"], "active": 1,
//!  "arrangement": [{"phrase": 0, "repeats": 2}], "arrangementLoop": false}
//! ```
//!
//! libzynseq remains the source of truth for which phrase rows exist: names
//! are aligned by index to the engine's phrase count on every read (missing
//! entries become `Scene N`, extra stored names are ignored) and every
//! mutation writes the resolved list for the new engine count.  Writes are
//! atomic (`.tmp` + rename) and keep the previous valid document as `.bak`; a
//! corrupt main file falls back to `.bak` and then to the default names.
//!
//! Engine placement facts (verified against `libzynseq` on the box):
//! `insertPhrase(scene, phrase)` appends when `phrase == count`, but inserts
//! at `phrase` and shifts later rows when `phrase < count`;
//! `duplicatePhrase(scene, phrase)` inserts the copy at the *source* index
//! (shifting the source to `phrase + 1`) and copies track 0 position 0 for
//! channels 0..15; `removePhrase` calls the engine's global `stop()` and
//! shifts later rows up.  Duplicate therefore detects the actual new row from
//! `getState()` (new pattern ids) and verifies/repairs the per-deck pattern
//! copy before storing the new name at that index.

use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use serde_json::{Value, json};

use crate::seq_api::{
    self, SeqApiError, SeqStateView, all_attached_pattern_ids, bad_request, body_optional_string,
    body_u8, deck_channels, ensure_pattern, parse_json_object, pattern_events,
    phrase_any_deck_playing, phrase_count, phrase_deck_pattern, phrase_has_new_pattern,
    phrase_sequence_playing, to_value,
};
use crate::seq_rpc::{SeqError, SeqRpc};

/// Persisted scene metadata (tests override it with `WEBUI_SEQ_FILE`).
const SEQ_FILE: &str = "/zynthian/zynthian-my-data/webui-seq.json";
/// Upper bound for scene rows managed by the API.
pub const MAX_SCENES: usize = 16;
/// Longest scene name kept in the metadata document.
pub const MAX_SCENE_NAME_CHARS: usize = 64;
/// Upper bound for the persisted song arrangement chain.
pub const MAX_ARRANGEMENT_ITEMS: usize = 32;
/// Upper bound for an arrangement item's repeat count.
pub const MAX_ARRANGEMENT_REPEATS: u8 = 32;

/// Serializes read-modify-write cycles on the combined metadata document so
/// scene metadata writes and arrangement writes never clobber each other.
static SEQ_FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn metadata_path() -> PathBuf {
    seq_file_path()
}

fn seq_file_path() -> PathBuf {
    match std::env::var("WEBUI_SEQ_FILE") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path.trim()),
        _ => PathBuf::from(SEQ_FILE),
    }
}

// ---------------------------------------------------------------------------
// Metadata model, parsing and persistence

/// One arrangement item: scene phrase index plus repeat count (`1..=32`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ArrangementItem {
    pub phrase: u8,
    pub repeats: u8,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SeqMetadata {
    /// Stored names by phrase index; an empty string means "not set" and
    /// resolves to the default `Scene N`.
    pub names: Vec<String>,
    pub active: u8,
    /// Song arrangement chain (empty when never configured).
    pub arrangement: Vec<ArrangementItem>,
    /// Whether the arrangement loops from the last item back to the first.
    pub arrangement_loop: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SeqSceneView {
    pub index: u8,
    pub name: String,
    pub playing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SeqScenesView {
    pub ok: bool,
    pub scenes: Vec<SeqSceneView>,
    pub active: u8,
}

#[derive(Serialize)]
struct SeqScenesMutationReply<'a> {
    ok: bool,
    scenes: &'a [SeqSceneView],
    #[serde(skip_serializing_if = "Option::is_none")]
    scene: Option<u8>,
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "webui-seq.json".into());
    name.push(suffix);
    path.with_file_name(name)
}

fn read_raw(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

/// Whether `raw` is a metadata document worth keeping as a backup.
fn is_seq_doc(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw).is_ok_and(|doc| doc.get("names").is_some_and(Value::is_array))
}

/// Parse a metadata document defensively.  Returns `None` when the JSON does
/// not carry a `names` array at all (caller may try `.bak`); individual bad
/// entries become empty placeholders (resolved to default names).
pub fn parse_metadata(raw: &str) -> Option<SeqMetadata> {
    let doc: Value = serde_json::from_str(raw).ok()?;
    let obj = doc.as_object()?;
    let raw_names = obj.get("names")?.as_array()?;
    let mut names = Vec::with_capacity(raw_names.len());
    for item in raw_names {
        let name = item.as_str().map(str::trim).unwrap_or("");
        if name.is_empty() {
            names.push(String::new());
        } else {
            names.push(name.chars().take(MAX_SCENE_NAME_CHARS).collect());
        }
    }
    let active = obj
        .get("active")
        .and_then(Value::as_u64)
        .filter(|n| *n <= u64::from(u8::MAX))
        .unwrap_or(0) as u8;
    let mut arrangement = Vec::new();
    if let Some(items) = obj.get("arrangement").and_then(Value::as_array) {
        for item in items.iter().take(MAX_ARRANGEMENT_ITEMS) {
            let Some(item) = item.as_object() else {
                continue;
            };
            let Some(phrase) = item
                .get("phrase")
                .and_then(Value::as_u64)
                .and_then(|n| u8::try_from(n).ok())
            else {
                continue;
            };
            let repeats = item
                .get("repeats")
                .and_then(Value::as_u64)
                .unwrap_or(1);
            if !(1..=u64::from(MAX_ARRANGEMENT_REPEATS)).contains(&repeats) {
                continue;
            }
            arrangement.push(ArrangementItem {
                phrase,
                repeats: repeats as u8,
            });
        }
    }
    let arrangement_loop = obj
        .get("arrangementLoop")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Some(SeqMetadata {
        names,
        active,
        arrangement,
        arrangement_loop,
    })
}

/// Read metadata from an explicit path; corrupt main falls back to `.bak` and
/// then to the defaults (empty names, active 0).
pub fn read_metadata_at(path: &Path) -> SeqMetadata {
    if let Some(raw) = read_raw(path) {
        if let Some(meta) = parse_metadata(&raw) {
            return meta;
        }
    }
    let backup = sibling(path, ".bak");
    if let Some(raw) = read_raw(&backup) {
        if let Some(meta) = parse_metadata(&raw) {
            return meta;
        }
    }
    SeqMetadata::default()
}

/// Read the configured metadata file.
pub(crate) fn read_metadata() -> SeqMetadata {
    read_metadata_at(&seq_file_path())
}

fn io_error(action: &str, path: &Path, err: &std::io::Error) -> SeqApiError {
    seq_api::internal_error(format!(
        "could not {action} the scene metadata file {}: {err}",
        path.display()
    ))
}

/// Serialize + atomically replace `path`, keeping the previous valid document
/// next to it as `<name>.bak`.
fn write_metadata_at(path: &Path, meta: &SeqMetadata) -> Result<(), SeqApiError> {
    if let Some(dir) = path.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| io_error("create the directory for", path, &e))?;
        }
    }
    if let Some(previous) = read_raw(path) {
        // A corrupt main file must not clobber a good backup.
        if is_seq_doc(&previous) {
            let _ = std::fs::write(sibling(path, ".bak"), previous.as_bytes());
        }
    }
    let text = serde_json::to_string_pretty(&json!({
        "names": meta.names,
        "active": meta.active,
        "arrangement": meta.arrangement,
        "arrangementLoop": meta.arrangement_loop,
    }))
    .map_err(|e| seq_api::internal_error(format!("could not serialize scene metadata: {e}")))?;
    let tmp = sibling(path, ".tmp");
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| io_error("write", &tmp, &e))?;
    std::fs::rename(&tmp, path).map_err(|e| io_error("replace", path, &e))?;
    Ok(())
}

/// Read-modify-write the metadata document under the serialization lock.
/// Every mutation goes through this helper so scene writes keep the
/// arrangement fields and arrangement writes keep the scene fields.
pub(crate) fn update_metadata_at<F>(path: &Path, update: F) -> Result<SeqMetadata, SeqApiError>
where
    F: FnOnce(&mut SeqMetadata) -> Result<(), SeqApiError>,
{
    let _guard = SEQ_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut meta = read_metadata_at(path);
    update(&mut meta)?;
    write_metadata_at(path, &meta)?;
    Ok(meta)
}

pub(crate) fn update_metadata<F>(update: F) -> Result<SeqMetadata, SeqApiError>
where
    F: FnOnce(&mut SeqMetadata) -> Result<(), SeqApiError>,
{
    update_metadata_at(&seq_file_path(), update)
}

// ---------------------------------------------------------------------------
// Pure name / index helpers

pub fn default_scene_name(index: usize) -> String {
    format!("Scene {}", index + 1)
}

pub fn validate_scene_name(raw: &str) -> Result<String, SeqApiError> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 {
        return Err(bad_request("scene name must not be empty"));
    }
    if len > MAX_SCENE_NAME_CHARS {
        return Err(bad_request(format!(
            "scene name too long ({len} chars, max {MAX_SCENE_NAME_CHARS})"
        )));
    }
    Ok(trimmed.to_string())
}

fn default_duplicate_name(source: &str) -> String {
    const SUFFIX: &str = " copy";
    let max_base = MAX_SCENE_NAME_CHARS - SUFFIX.chars().count();
    let base: String = source.trim().chars().take(max_base).collect();
    let base = base.trim_end();
    if base.is_empty() {
        "Scene copy".to_string()
    } else {
        format!("{base}{SUFFIX}")
    }
}

/// Metadata names aligned to `count` engine phrase rows: stored names where
/// present, `Scene N` defaults otherwise.
pub fn resolve_names(meta: &SeqMetadata, count: usize) -> Vec<String> {
    (0..count)
        .map(|index| match meta.names.get(index) {
            Some(name) if !name.trim().is_empty() => name.clone(),
            _ => default_scene_name(index),
        })
        .collect()
}

/// Metadata active index clamped to `count` (default 0).
pub fn resolve_active(meta: &SeqMetadata, count: usize) -> u8 {
    if count == 0 {
        0
    } else if usize::from(meta.active) < count {
        meta.active
    } else {
        0
    }
}

pub fn names_for_add(meta: &SeqMetadata, count: usize, name: &str) -> (Vec<String>, u8) {
    let mut names = resolve_names(meta, count);
    names.push(name.to_string());
    (names, resolve_active(meta, count))
}

/// Duplicate inserts a row at `new_index` and shifts later rows down; the
/// active index follows the content it pointed at.
pub fn names_for_duplicate(
    meta: &SeqMetadata,
    count: usize,
    new_index: usize,
    name: &str,
) -> (Vec<String>, u8) {
    let mut names = resolve_names(meta, count);
    let index = new_index.min(names.len());
    names.insert(index, name.to_string());
    let active = resolve_active(meta, count);
    let active = if usize::from(active) >= index && !names.is_empty() {
        (usize::from(active) + 1).min(names.len() - 1) as u8
    } else {
        active
    };
    (names, active)
}

pub fn names_for_remove(meta: &SeqMetadata, count: usize, index: usize) -> (Vec<String>, u8) {
    let mut names = resolve_names(meta, count);
    if index < names.len() {
        names.remove(index);
    }
    let active = resolve_active(meta, count);
    let active = if usize::from(active) == index {
        0
    } else if usize::from(active) > index {
        active.saturating_sub(1)
    } else {
        active
    };
    let active = if names.is_empty() {
        0
    } else {
        active.min((names.len() - 1) as u8)
    };
    (names, active)
}

pub fn names_for_rename(
    meta: &SeqMetadata,
    count: usize,
    index: usize,
    name: &str,
) -> (Vec<String>, u8) {
    let mut names = resolve_names(meta, count);
    if index < names.len() {
        names[index] = name.to_string();
    }
    (names, resolve_active(meta, count))
}

/// Parse a scene index path/query string as `u8`.
pub fn parse_index_str(raw: &str) -> Result<u8, SeqApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(bad_request("scene index is required"));
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(bad_request(format!("invalid scene index '{raw}'")));
    }
    trimmed
        .parse::<u8>()
        .map_err(|_| bad_request(format!("invalid scene index '{raw}'")))
}

fn parse_optional_scene_name(obj: &Value, what: &str) -> Result<Option<String>, SeqApiError> {
    match body_optional_string(obj, "name")? {
        Some(raw) => validate_scene_name(&raw).map(Some).map_err(|err| match err {
            SeqApiError::BadRequest(message) => bad_request(format!("{what}: {message}")),
            other => other,
        }),
        None => Ok(None),
    }
}

fn scene_out_of_range(index: usize, count: usize) -> SeqApiError {
    bad_request(format!("scene index {index} out of range (0..{count})"))
}

// ---------------------------------------------------------------------------
// Views

/// Both `GET /api/seq/scenes` and the mutation replies.
pub async fn scenes_view(rpc: &SeqRpc) -> Result<SeqScenesView, SeqApiError> {
    let engine_state = rpc.get_state().await?;
    Ok(scenes_view_from_state(&engine_state, &read_metadata()))
}

pub fn scenes_view_from_state(engine_state: &Value, meta: &SeqMetadata) -> SeqScenesView {
    let count = phrase_count(engine_state);
    let channels = deck_channels();
    let names = resolve_names(meta, count);
    let active = resolve_active(meta, count);
    let mut scenes = Vec::with_capacity(count);
    for index in 0..count {
        if index > usize::from(u8::MAX) {
            break;
        }
        scenes.push(SeqSceneView {
            index: index as u8,
            name: names[index].clone(),
            playing: phrase_any_deck_playing(engine_state, index, &channels),
        });
    }
    SeqScenesView {
        ok: true,
        scenes,
        active,
    }
}

/// `GET /api/seq/scenes`.
pub async fn scenes(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    let view = scenes_view(rpc).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}

fn mutation_reply(
    view: &SeqScenesView,
    scene: Option<u8>,
) -> Result<Value, SeqApiError> {
    to_value(&SeqScenesMutationReply {
        ok: true,
        scenes: &view.scenes,
        scene,
    })
    .map_err(SeqApiError::Seq)
}

/// `GET /api/seq/scene/{index}`: the same `SeqStateView` shape as
/// `/api/seq/state`, computed for `index`.
pub async fn scene_state(rpc: &SeqRpc, index: u8) -> Result<Value, SeqApiError> {
    let (engine_state, rev) = rpc.get_state_rev().await?;
    let count = phrase_count(&engine_state);
    if usize::from(index) >= count {
        return Err(scene_out_of_range(usize::from(index), count));
    }
    let view = seq_api::state_view_for_phrase_from_state(rpc, index, &engine_state, rev)
        .await
        .map_err(SeqApiError::Seq)?;
    to_value(&view).map_err(SeqApiError::Seq)
}

// ---------------------------------------------------------------------------
// Mutations

/// `POST /api/seq/scene/add {"name"?: string}`: append a new blank phrase row
/// at the current phrase count (max 16 scenes).
pub async fn add(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "scene add")?;
    let name_opt = parse_optional_scene_name(&obj, "scene add")?;
    let before = rpc.get_state().await?;
    let count = phrase_count(&before);
    if count >= MAX_SCENES {
        return Err(bad_request(format!(
            "scene limit reached (max {MAX_SCENES} scenes)"
        )));
    }
    let new_index = u8::try_from(count).map_err(|_| bad_request("scene index overflow"))?;
    let name = name_opt.unwrap_or_else(|| default_scene_name(count));

    rpc.insert_phrase(seq_api::SEQ_SCENE, new_index).await?;
    let after = rpc.get_state().await?;
    let after_count = phrase_count(&after);
    if after_count != count + 1 {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "insertPhrase({new_index}) did not append a phrase (count {count} -> {after_count})"
        ))));
    }
    // libzynseq's insertPhrase already creates track 0 + a blank pattern per
    // channel 0..15; ensure every live deck channel has both.
    for chan in deck_channels() {
        ensure_pattern(rpc, new_index, chan).await?;
    }

    update_metadata(|meta| {
        let (names, active) = names_for_add(meta, count, &name);
        meta.names = names;
        meta.active = active;
        Ok(())
    })?;
    let view = scenes_view(rpc).await?;
    mutation_reply(&view, Some(new_index))
}

/// `POST /api/seq/scene/duplicate {"index": u8, "name"?: string}`.
pub async fn duplicate(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "scene duplicate")?;
    let source = body_u8(&obj, "index")?;
    let name_opt = parse_optional_scene_name(&obj, "scene duplicate")?;
    let before0 = rpc.get_state().await?;
    let count = phrase_count(&before0);
    if usize::from(source) >= count {
        return Err(scene_out_of_range(usize::from(source), count));
    }
    if count >= MAX_SCENES {
        return Err(bad_request(format!(
            "scene limit reached (max {MAX_SCENES} scenes)"
        )));
    }
    let channels = deck_channels();
    // duplicatePhrase dereferences every channel's track-0 pattern in the
    // source phrase; make sure none is missing before calling it.
    for &chan in &channels {
        ensure_pattern(rpc, source, chan).await?;
    }
    let before = rpc.get_state().await?;
    let meta = read_metadata();
    let old_names = resolve_names(&meta, count);
    let source_name = old_names
        .get(usize::from(source))
        .cloned()
        .unwrap_or_else(|| default_scene_name(usize::from(source)));
    let new_name = name_opt.unwrap_or_else(|| default_duplicate_name(&source_name));

    let before_all = all_attached_pattern_ids(&before);
    let expected: Vec<(u8, Option<u32>, Vec<Value>)> = channels
        .iter()
        .map(|&chan| {
            let pattern = phrase_deck_pattern(&before, usize::from(source), chan);
            let events = pattern
                .map(|pattern| pattern_events(&before, pattern))
                .unwrap_or_default();
            (chan, pattern, events)
        })
        .collect();

    rpc.duplicate_phrase(seq_api::SEQ_SCENE, source).await?;
    let after = rpc.get_state().await?;
    let after_count = phrase_count(&after);
    if after_count != count + 1 {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "duplicatePhrase({source}) changed phrase count {count} -> {after_count}"
        ))));
    }
    // libzynseq inserts the copy at the source index; locate the row carrying
    // newly allocated pattern ids so an engine that appends after the source
    // would still land on the right index.
    let new_index = (0..after_count)
        .find(|&phrase| phrase_has_new_pattern(&after, phrase, &before_all))
        .unwrap_or(usize::from(source));
    if new_index >= after_count {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "duplicatePhrase({source}) produced no identifiable phrase row"
        ))));
    }
    // Verify the per-deck pattern copy; repair a missing/mismatched copy with
    // the engine's copyPattern (preserves every event field).
    for (chan, source_pattern, expected_events) in expected {
        let dest = phrase_deck_pattern(&after, new_index, chan);
        let dest_events = dest
            .map(|pattern| pattern_events(&after, pattern))
            .unwrap_or_default();
        if dest.is_none() || dest_events != expected_events {
            let dest_pattern = match dest {
                Some(pattern) => pattern,
                None => {
                    let phrase = u8::try_from(new_index)
                        .map_err(|_| bad_request("scene index overflow"))?;
                    ensure_pattern(rpc, phrase, chan).await?
                }
            };
            if let Some(source_pattern) = source_pattern {
                rpc.copy_pattern(source_pattern, dest_pattern).await?;
            }
        }
    }

    update_metadata(|meta| {
        let (names, active) = names_for_duplicate(meta, count, new_index, &new_name);
        meta.names = names;
        meta.active = active;
        Ok(())
    })?;
    let new_index_u8 =
        u8::try_from(new_index).map_err(|_| bad_request("scene index overflow"))?;
    let view = scenes_view(rpc).await?;
    mutation_reply(&view, Some(new_index_u8))
}

/// `POST /api/seq/scene/remove {"index": u8}`: scene 0 cannot be removed.
pub async fn remove(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "scene remove")?;
    let index = body_u8(&obj, "index")?;
    if index == 0 {
        return Err(bad_request("scene 0 cannot be removed"));
    }
    let before = rpc.get_state().await?;
    let count = phrase_count(&before);
    if usize::from(index) >= count {
        return Err(scene_out_of_range(usize::from(index), count));
    }
    // Stop any playing deck sequence in the phrase first; removePhrase also
    // calls the engine's blunt global stop().
    for chan in deck_channels() {
        if phrase_sequence_playing(&before, usize::from(index), chan) {
            rpc.set_play_state(seq_api::SEQ_SCENE, index, chan, seq_api::SEQ_STOPPED)
                .await?;
        }
    }
    rpc.remove_phrase(seq_api::SEQ_SCENE, index).await?;
    let after = rpc.get_state().await?;
    let after_count = phrase_count(&after);
    if after_count + 1 != count {
        return Err(SeqApiError::Seq(SeqError::Rpc(format!(
            "removePhrase({index}) changed phrase count {count} -> {after_count}"
        ))));
    }
    update_metadata(|meta| {
        let (names, active) = names_for_remove(meta, count, usize::from(index));
        meta.names = names;
        meta.active = active;
        Ok(())
    })?;
    let view = scenes_view(rpc).await?;
    mutation_reply(&view, None)
}

/// `POST /api/seq/scene/rename {"index": u8, "name": string}`.
pub async fn rename(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "scene rename")?;
    let index = body_u8(&obj, "index")?;
    let raw_name = obj
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| bad_request("name is required"))?;
    let name = validate_scene_name(raw_name)?;
    let before = rpc.get_state().await?;
    let count = phrase_count(&before);
    if usize::from(index) >= count {
        return Err(scene_out_of_range(usize::from(index), count));
    }
    update_metadata(|meta| {
        let (names, active) = names_for_rename(meta, count, usize::from(index), &name);
        meta.names = names;
        meta.active = active;
        Ok(())
    })?;
    let view = scenes_view(rpc).await?;
    mutation_reply(&view, None)
}

/// `POST /api/seq/scene/play {"index": u8}`: stop/reset playing deck sequences
/// across all known scenes, start every live deck lane of `index` at position
/// 0 and start the web UI transport client.
pub async fn play(rpc: &SeqRpc, body: &str) -> Result<Value, SeqApiError> {
    let obj = parse_json_object(body, "scene play")?;
    let index = body_u8(&obj, "index")?;
    let view = play_phrase(rpc, index).await?;
    to_value(&view).map_err(SeqApiError::Seq)
}


/// Shared scene-launch logic (used by `/api/seq/scene/play`, the recorder and
/// the arrangement runner): validates `index`, stops/resets other playing
/// deck lanes, starts every live deck lane of `index` at 0 and records it as
/// the active scene in metadata.
pub(crate) async fn play_phrase(rpc: &SeqRpc, index: u8) -> Result<SeqStateView, SeqApiError> {
    play_phrase_started(rpc, index).await.map(|(view, _)| view)
}

/// Scene launch that also reports the instant the transport/play-state batch
/// returned, so the recorder can align quantize/count-in with the engine's
/// playback start rather than with the later state-view read.
pub(crate) async fn play_phrase_started(
    rpc: &SeqRpc,
    index: u8,
) -> Result<(SeqStateView, Instant), SeqApiError> {
    let before = rpc.get_state().await?;
    let count = phrase_count(&before);
    if usize::from(index) >= count {
        return Err(scene_out_of_range(usize::from(index), count));
    }
    let channels = deck_channels();
    let mut calls: Vec<(&str, Value)> = Vec::new();
    for phrase in 0..count {
        let phrase_u8 = u8::try_from(phrase).map_err(|_| bad_request("scene index overflow"))?;
        if phrase_u8 == index {
            continue;
        }
        for &chan in &channels {
            if phrase_sequence_playing(&before, phrase, chan) {
                calls.push((
                    "setPlayState",
                    json!([seq_api::SEQ_SCENE, phrase_u8, chan, seq_api::SEQ_STOPPED]),
                ));
                calls.push((
                    "setSequencePlayPosition",
                    json!([seq_api::SEQ_SCENE, phrase_u8, chan, 0]),
                ));
            }
        }
    }
    for &chan in &channels {
        calls.push((
            "setSequencePlayPosition",
            json!([seq_api::SEQ_SCENE, index, chan, 0]),
        ));
        calls.push((
            "setPlayState",
            json!([seq_api::SEQ_SCENE, index, chan, seq_api::SEQ_PLAYING]),
        ));
    }
    calls.push((
        "transportStart",
        json!([seq_api::TRANSPORT_CLIENT_WEBUI]),
    ));
    rpc.call_batch(&calls).await?;
    let started_at = Instant::now();

    update_metadata(|meta| {
        let names = resolve_names(meta, count);
        meta.names = names;
        meta.active = index;
        Ok(())
    })?;

    let view = seq_api::state_view_for_phrase(rpc, index)
        .await
        .map_err(SeqApiError::Seq)?;
    Ok((view, started_at))
}

/// `POST /api/seq/scene/stop`: stop every known scene/deck sequence for live
/// deck channels and release the web UI transport client; returns the state
/// view of the active (last launched) phrase.
pub async fn stop(rpc: &SeqRpc) -> Result<Value, SeqApiError> {
    let view = stop_playback(rpc).await?;
    Ok(json!({"ok": true, "view": view}))
}

/// Shared scene-stop logic (also used by the arrangement runner): stops all
/// playing deck sequences, releases the web UI transport client and returns
/// the active phrase's state view.
pub(crate) async fn stop_playback(rpc: &SeqRpc) -> Result<SeqStateView, SeqApiError> {
    let before = rpc.get_state().await?;
    let count = phrase_count(&before);
    let channels = deck_channels();
    let mut calls: Vec<(&str, Value)> = Vec::new();
    for phrase in 0..count {
        let phrase_u8 = u8::try_from(phrase).map_err(|_| bad_request("scene index overflow"))?;
        for &chan in &channels {
            if phrase_sequence_playing(&before, phrase, chan) {
                calls.push((
                    "setPlayState",
                    json!([seq_api::SEQ_SCENE, phrase_u8, chan, seq_api::SEQ_STOPPED]),
                ));
            }
        }
    }
    calls.push((
        "transportStop",
        json!([seq_api::TRANSPORT_CLIENT_WEBUI]),
    ));
    rpc.call_batch(&calls).await?;

    let meta = read_metadata();
    let active = resolve_active(&meta, count);
    seq_api::state_view_for_phrase(rpc, active)
        .await
        .map_err(SeqApiError::Seq)
}

// ---------------------------------------------------------------------------
// Tests (pure helpers + metadata persistence; no engine, no box)

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEMP_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_file(tag: &str) -> PathBuf {
        let n = TEMP_SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "webui-seq-test-{}-{n}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir.join("webui-seq.json")
    }

    #[test]
    fn parse_metadata_tolerates_corrupt_and_partial_documents() {
        assert_eq!(parse_metadata("not json"), None);
        assert_eq!(parse_metadata(""), None);
        assert_eq!(parse_metadata("[]"), None);
        assert_eq!(parse_metadata("{\"active\": 2}"), None);

        let meta = parse_metadata(
            &json!({
                "names": [" Verse ", "", 7, "x".repeat(MAX_SCENE_NAME_CHARS + 5)],
                "active": 2
            })
            .to_string(),
        )
        .expect("doc");
        assert_eq!(meta.names[0], "Verse");
        assert_eq!(meta.names[1], "");
        assert_eq!(meta.names[2], "");
        assert_eq!(meta.names[3].chars().count(), MAX_SCENE_NAME_CHARS);
        assert_eq!(meta.active, 2);

        // Negative/overflow/non-numeric active falls back to 0.
        for active in [json!(-1), json!(300), json!("2"), json!(null)] {
            let meta = parse_metadata(&json!({"names": [], "active": active}).to_string())
                .expect("doc");
            assert_eq!(meta.active, 0);
        }
    }

    fn metadata(names: &[&str], active: u8) -> SeqMetadata {
        SeqMetadata {
            names: names.iter().map(|s| s.to_string()).collect(),
            active,
            ..SeqMetadata::default()
        }
    }

    #[test]
    fn read_metadata_falls_back_to_bak_then_defaults() {
        let path = temp_file("fallback");
        assert_eq!(read_metadata_at(&path), SeqMetadata::default());

        write_metadata_at(&path, &metadata(&["Verse"], 1)).expect("write");
        let backup = sibling(&path, ".bak");
        // First write has no backup; create one via a second write.
        write_metadata_at(&path, &metadata(&["Verse", "Chorus"], 1))
            .expect("second write");
        assert!(backup.exists());

        std::fs::write(&path, b"{not json").expect("corrupt");
        let meta = read_metadata_at(&path);
        assert_eq!(meta.names, vec!["Verse".to_string()]);
        assert_eq!(meta.active, 1);

        std::fs::remove_file(&backup).expect("rm bak");
        assert_eq!(read_metadata_at(&path), SeqMetadata::default());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn write_metadata_is_atomic_and_keeps_valid_backup() {
        let path = temp_file("atomic");
        let first = metadata(&["Scene 1", "Verse"], 0);
        write_metadata_at(&path, &first).expect("first write");
        let first_text = std::fs::read_to_string(&path).expect("read");
        assert!(!sibling(&path, ".tmp").exists());
        assert!(!sibling(&path, ".bak").exists());
        let doc: Value = serde_json::from_str(&first_text).expect("json");
        assert_eq!(
            doc,
            json!({
                "names": first.names,
                "active": 0,
                "arrangement": [],
                "arrangementLoop": false
            })
        );

        write_metadata_at(&path, &metadata(&["Scene 1", "Chorus"], 1))
            .expect("second write");
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"),
            first_text
        );
        assert!(!sibling(&path, ".tmp").exists());

        // A corrupt main file is replaced without clobbering the good backup.
        std::fs::write(&path, b"{not json").expect("corrupt");
        write_metadata_at(&path, &metadata(&["Solo"], 0)).expect("third write");
        assert_eq!(
            std::fs::read_to_string(sibling(&path, ".bak")).expect("bak"),
            first_text
        );
        assert_eq!(read_metadata_at(&path).names, vec!["Solo".to_string()]);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn arrangement_metadata_defaults_to_empty_and_round_trips() {
        let legacy = parse_metadata(
            &json!({"names": ["Scene 1"], "active": 1}).to_string(),
        )
        .expect("legacy doc");
        assert!(legacy.arrangement.is_empty());
        assert!(!legacy.arrangement_loop);

        let doc = parse_metadata(
            &json!({
                "names": ["Scene 1", "Verse"],
                "active": 1,
                "arrangement": [
                    {"phrase": 0, "repeats": 2},
                    {"phrase": "bad"},
                    {"phrase": 1, "repeats": 0},
                    {"phrase": 1, "repeats": 4}
                ],
                "arrangementLoop": true
            })
            .to_string(),
        )
        .expect("doc");
        assert_eq!(
            doc.arrangement,
            vec![
                ArrangementItem { phrase: 0, repeats: 2 },
                ArrangementItem { phrase: 1, repeats: 4 }
            ]
        );
        assert!(doc.arrangement_loop);

        let path = temp_file("arrangement");
        write_metadata_at(&path, &doc).expect("write");
        assert_eq!(read_metadata_at(&path), doc);

        // A scene-side update keeps the arrangement fields.
        update_metadata_at(&path, |meta| {
            meta.names = vec!["Intro".to_string(), "Verse".to_string()];
            meta.active = 0;
            Ok(())
        })
        .expect("scene update");
        let after_scene = read_metadata_at(&path);
        assert_eq!(after_scene.arrangement, doc.arrangement);
        assert!(after_scene.arrangement_loop);
        assert_eq!(after_scene.active, 0);

        // An arrangement-side update keeps the scene fields.
        update_metadata_at(&path, |meta| {
            meta.arrangement = vec![ArrangementItem { phrase: 1, repeats: 1 }];
            meta.arrangement_loop = false;
            Ok(())
        })
        .expect("arrangement update");
        let after_arr = read_metadata_at(&path);
        assert_eq!(after_arr.names, vec!["Intro".to_string(), "Verse".to_string()]);
        assert_eq!(after_arr.active, 0);
        assert_eq!(after_arr.arrangement, vec![ArrangementItem { phrase: 1, repeats: 1 }]);
        assert!(!after_arr.arrangement_loop);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn resolve_names_pads_defaults_and_ignores_extra_stored_names() {
        let meta = SeqMetadata {
            names: vec!["Intro".to_string(), String::new(), "Bridge".to_string()],
            active: 0,
            ..SeqMetadata::default()
        };
        assert_eq!(
            resolve_names(&meta, 2),
            vec!["Intro".to_string(), "Scene 2".to_string()]
        );
        assert_eq!(
            resolve_names(&meta, 4),
            vec![
                "Intro".to_string(),
                "Scene 2".to_string(),
                "Bridge".to_string(),
                "Scene 4".to_string()
            ]
        );
        assert!(resolve_names(&meta, 0).is_empty());
    }

    #[test]
    fn active_index_clamps_to_phrase_count() {
        let meta = SeqMetadata {
            names: vec![],
            active: 3,
            ..SeqMetadata::default()
        };
        assert_eq!(resolve_active(&meta, 0), 0);
        assert_eq!(resolve_active(&meta, 3), 0);
        assert_eq!(resolve_active(&meta, 4), 3);
    }

    #[test]
    fn add_names_appends_default_or_given_name() {
        let meta = SeqMetadata {
            names: vec!["Intro".to_string()],
            active: 0,
            ..SeqMetadata::default()
        };
        let (names, active) = names_for_add(&meta, 2, "Outro");
        assert_eq!(names, vec!["Intro".to_string(), "Scene 2".to_string(), "Outro".to_string()]);
        assert_eq!(active, 0);
    }

    #[test]
    fn duplicate_names_insert_at_new_index_and_shift_active_content() {
        let meta = SeqMetadata {
            names: vec!["Intro".to_string(), "Verse".to_string(), "Bridge".to_string()],
            active: 2,
            ..SeqMetadata::default()
        };
        let (names, active) = names_for_duplicate(&meta, 3, 0, "Intro copy");
        assert_eq!(
            names,
            vec![
                "Intro copy".to_string(),
                "Intro".to_string(),
                "Verse".to_string(),
                "Bridge".to_string()
            ]
        );
        // Active pointed at Bridge (index 2); Bridge shifted to index 3.
        assert_eq!(active, 3);

        let (names, active) = names_for_duplicate(&meta, 3, 2, "Bridge copy");
        assert_eq!(
            names,
            vec![
                "Intro".to_string(),
                "Verse".to_string(),
                "Bridge copy".to_string(),
                "Bridge".to_string()
            ]
        );
        assert_eq!(active, 3);

        // Append after all rows leaves active untouched.
        let (names, active) = names_for_duplicate(&meta, 3, 3, "Extra");
        assert_eq!(names.len(), 4);
        assert_eq!(names[3], "Extra");
        assert_eq!(active, 2);
    }

    #[test]
    fn remove_names_shifts_active_and_rejects_nothing_here() {
        let meta = SeqMetadata {
            names: vec!["Intro".to_string(), "Verse".to_string(), "Bridge".to_string()],
            active: 2,
            ..SeqMetadata::default()
        };
        let (names, active) = names_for_remove(&meta, 3, 1);
        assert_eq!(names, vec!["Intro".to_string(), "Bridge".to_string()]);
        assert_eq!(active, 1);

        let (names, active) = names_for_remove(&meta, 3, 2);
        assert_eq!(names, vec!["Intro".to_string(), "Verse".to_string()]);
        assert_eq!(active, 0);
    }

    #[test]
    fn rename_names_validates_and_replaces_only_the_target() {
        let meta = SeqMetadata {
            names: vec!["Intro".to_string()],
            active: 0,
            ..SeqMetadata::default()
        };
        let (names, active) = names_for_rename(&meta, 2, 1, "Verse");
        assert_eq!(names, vec!["Intro".to_string(), "Verse".to_string()]);
        assert_eq!(active, 0);
    }

    #[test]
    fn scene_names_are_trimmed_non_empty_and_at_most_64_chars() {
        assert_eq!(validate_scene_name("  Verse  ").unwrap(), "Verse");
        assert!(matches!(
            validate_scene_name("   "),
            Err(SeqApiError::BadRequest(_))
        ));
        assert!(matches!(
            validate_scene_name(&"x".repeat(MAX_SCENE_NAME_CHARS + 1)),
            Err(SeqApiError::BadRequest(_))
        ));
        assert_eq!(
            validate_scene_name(&"é".repeat(MAX_SCENE_NAME_CHARS))
                .unwrap()
                .chars()
                .count(),
            MAX_SCENE_NAME_CHARS
        );
        assert_eq!(default_scene_name(0), "Scene 1");
        assert_eq!(default_scene_name(7), "Scene 8");
    }

    #[test]
    fn duplicate_default_name_appends_copy_within_the_limit() {
        assert_eq!(default_duplicate_name("Verse"), "Verse copy");
        let long = "x".repeat(MAX_SCENE_NAME_CHARS);
        let name = default_duplicate_name(&long);
        assert_eq!(name.chars().count(), MAX_SCENE_NAME_CHARS);
        assert!(name.ends_with(" copy"));
        assert_eq!(default_duplicate_name("   "), "Scene copy");
    }

    #[test]
    fn index_parsing_rejects_non_u8_values() {
        assert_eq!(parse_index_str("0").unwrap(), 0);
        assert_eq!(parse_index_str(" 15 ").unwrap(), 15);
        for bad in ["", "-1", "256", "1.5", "abc", "+1"] {
            assert!(
                matches!(parse_index_str(bad), Err(SeqApiError::BadRequest(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn scenes_view_uses_defaults_and_engine_play_state() {
        let state = json!({
            "scenes": [{"phrases": [
                {"sequences": [
                    {"state": 0, "tracks": [{"patns": {"0": 1}}]},
                    {}
                ]},
                {"sequences": [
                    {"state": 1, "tracks": [{"patns": {"0": 17}}]},
                    {}
                ]}
            ]}]
        });
        // No deck chains in the test environment -> playing is false even
        // though the raw sequence state is 1.
        let view = scenes_view_from_state(&state, &SeqMetadata::default());
        assert_eq!(view.scenes.len(), 2);
        assert_eq!(view.scenes[0].name, "Scene 1");
        assert_eq!(view.scenes[1].name, "Scene 2");
        assert!(!view.scenes[0].playing);
        assert!(!view.scenes[1].playing);
        assert_eq!(view.active, 0);
        assert!(view.ok);
    }

    #[test]
    fn reply_errors_keep_the_seq_error_mapping() {
        let bad = seq_api::reply(Err(SeqApiError::BadRequest("bad".into())));
        assert_eq!(bad.0, topcoat::router::StatusCode::BAD_REQUEST);
        assert_eq!(bad.1.0, json!({"ok": false, "error": "bad"}));
        let rpc = seq_api::reply(Err(SeqApiError::Seq(SeqError::Rpc("boom".into()))));
        assert_eq!(rpc.0, topcoat::router::StatusCode::BAD_GATEWAY);
        let down = seq_api::reply(Err(SeqApiError::Seq(SeqError::Unavailable("down".into()))));
        assert_eq!(down.0, topcoat::router::StatusCode::SERVICE_UNAVAILABLE);
        let disk = seq_api::reply(Err(SeqApiError::Internal("disk".into())));
        assert_eq!(disk.0, topcoat::router::StatusCode::INTERNAL_SERVER_ERROR);
    }
}
