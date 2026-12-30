//! Persistent bounded local Kokoro narration cache with deterministic SHA-256
//! keys, strict PCM16 mono 24 kHz WAV validation, atomic exclusive temp-file
//! writes, honest timing metadata gating, deterministic LRU eviction, and
//! monotonic generation-based prefetch cancellation.
//!
//! Zero new crates: reuses `serde`, `serde_json`, `sha2`, `uuid`, `std`, and
//! `crate::db::validate_audio_bytes`. Zero network calls. Zero fabricated word
//! timings (accepts strictly `"exact"`, `"measured-segments"`, or `"unavailable"`).

use crate::db::validate_audio_bytes;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CACHE_SCHEMA_VERSION: u32 = 2;
pub const CACHE_SAMPLE_RATE: u32 = 24_000;
pub const CACHE_SUBDIR: &str = "kokoro-narration-cache";
pub const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_CACHE_ENTRIES: usize = 512;
pub const MAX_TIMINGS_JSON_BYTES: usize = 64 * 1024;
pub const MAX_META_JSON_BYTES: usize = 16 * 1024;
const MAX_WAV_BYTES: u64 = 15 * 1024 * 1024;

pub const EDITION_SCOPE_PRIVATE: &str = "private";
pub const EDITION_SCOPE_LOCAL: &str = "local";

pub const TIMING_MODE_EXACT: &str = "exact";
pub const TIMING_MODE_MEASURED_SEGMENTS: &str = "measured-segments";
pub const TIMING_MODE_UNAVAILABLE: &str = "unavailable";

pub const PREPARE_STATUS_HIT: &str = "hit";
pub const PREPARE_STATUS_READY: &str = "ready";
pub const PREPARE_STATUS_CANCELLED: &str = "cancelled";
pub const PREPARE_STATUS_SKIPPED: &str = "skipped";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KokoroPrepareResult {
    pub status: String,
    pub book_id: String,
    pub page_id: Option<String>,
    pub cache_key: Option<String>,
    pub elapsed_ms: u64,
    pub timing_mode: Option<String>,
    pub cache_hit: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KokoroCacheStats {
    pub entries: usize,
    pub total_bytes: u64,
    pub max_bytes: u64,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
    pub cache_dir: String,
}

/// Process-local monotonic generation counter for cancelling in-flight or
/// queued next-page narration prepare jobs.
#[derive(Clone, Debug)]
pub struct PrefetchCancelState {
    generation: Arc<AtomicU64>,
}

impl Default for PrefetchCancelState {
    fn default() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl PrefetchCancelState {
    /// Start a new prepare job, superseding any earlier job, and return its token.
    pub fn begin_job(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    /// Bump the generation counter to cancel any in-flight/queued prepare job.
    pub fn cancel(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    /// Returns `true` if `token` has been superseded by a newer job or cancellation.
    pub fn is_cancelled(&self, token: u64) -> bool {
        self.generation.load(Ordering::SeqCst) != token
    }

    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KokoroModelIdentity {
    pub model_sha256: String,
    pub quantization: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KokoroCacheKeyInput {
    pub runtime_sha256: String,
    pub schema_version: u32,
    pub rendered_text_sha256: String,
    pub edition_scope: String,
    pub book_id: String,
    pub page_id: String,
    pub model_sha256: String,
    pub quantization: String,
    pub voice: String,
    pub speed_str: String,
    pub segment_mode: bool,
    pub sample_rate: u32,
}

/// Fields are ordered alphabetically so JSON serialization is canonical
/// regardless of serde_json map-order features.
#[derive(Serialize)]
struct CanonicalCacheKey<'a> {
    book_id: &'a str,
    edition_scope: &'a str,
    model_sha256: &'a str,
    page_id: &'a str,
    quantization: &'a str,
    rendered_text_sha256: &'a str,
    runtime_sha256: &'a str,
    sample_rate: u32,
    schema_version: u32,
    segment_mode: bool,
    speed_str: &'a str,
    voice: &'a str,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KokoroCacheMeta {
    pub runtime_sha256: String,
    pub schema_version: u32,
    pub cache_key: String,
    pub book_id: String,
    pub page_id: String,
    pub edition_scope: String,
    pub rendered_text_sha256: String,
    pub audio_sha256: String,
    pub timings_sha256: String,
    pub timing_mode: String,
    pub model_sha256: String,
    pub quantization: String,
    pub voice: String,
    pub speed_str: String,
    pub segment_mode: bool,
    pub sample_rate: u32,
    pub wav_bytes: u64,
    pub timings_bytes: u64,
    pub total_bytes: u64,
    pub created_epoch_ms: u64,
    pub last_used_epoch_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KokoroCacheHit {
    pub cache_key: String,
    pub wav_bytes: Vec<u8>,
    pub timings_json: String,
    pub timing_mode: String,
    pub audio_sha256: String,
    pub meta: KokoroCacheMeta,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KokoroCacheStoreResult {
    pub cache_key: String,
    pub timing_mode: String,
    pub audio_sha256: String,
    pub evicted: u64,
    pub meta: KokoroCacheMeta,
}

#[derive(Debug, Clone, Default)]
struct CacheCounters {
    hits: u64,
    misses: u64,
    evictions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ModelHashCacheKey {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

static MODEL_SHA_CACHE: OnceLock<Mutex<HashMap<ModelHashCacheKey, String>>> = OnceLock::new();
static GLOBAL_DIR_COUNTERS: OnceLock<Mutex<HashMap<PathBuf, CacheCounters>>> = OnceLock::new();

fn update_global_counters(dir: &Path, hits: u64, misses: u64, evictions: u64) {
    let key = normalize_counter_key(dir);
    let map = GLOBAL_DIR_COUNTERS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        let entry = guard.entry(key).or_default();
        entry.hits = entry.hits.saturating_add(hits);
        entry.misses = entry.misses.saturating_add(misses);
        entry.evictions = entry.evictions.saturating_add(evictions);
    }
}

fn read_global_counters(dir: &Path) -> CacheCounters {
    let key = normalize_counter_key(dir);
    let map = GLOBAL_DIR_COUNTERS.get_or_init(|| Mutex::new(HashMap::new()));
    map.lock()
        .ok()
        .and_then(|g| g.get(&key).cloned())
        .unwrap_or_default()
}

fn reset_global_counters(dir: &Path) {
    let key = normalize_counter_key(dir);
    let map = GLOBAL_DIR_COUNTERS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        guard.remove(&key);
    }
}

fn normalize_counter_key(dir: &Path) -> PathBuf {
    fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn format_speed(speed: f32) -> String {
    let clamped = if speed.is_finite() {
        speed.clamp(0.5, 2.0)
    } else {
        1.0
    };
    format!("{clamped:.3}")
}

pub fn unavailable_timings_json(reason: &str) -> String {
    let safe_reason = if reason.trim().is_empty() {
        "timing unavailable"
    } else {
        reason.trim()
    };
    serde_json::json!({
        "version": 1,
        "mode": TIMING_MODE_UNAVAILABLE,
        "reason": safe_reason,
    })
    .to_string()
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn validate_key_input(input: &KokoroCacheKeyInput) -> Result<(), String> {
    if input.schema_version != CACHE_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported Kokoro cache schema version: {}",
            input.schema_version
        ));
    }
    if !is_sha256_hex(&input.rendered_text_sha256) {
        return Err("rendered_text_sha256 must be 64 lowercase hex characters.".into());
    }
    if input.edition_scope != EDITION_SCOPE_PRIVATE && input.edition_scope != EDITION_SCOPE_LOCAL {
        return Err("edition_scope must be 'private' or 'local'.".into());
    }
    if !crate::db::is_safe_id(&input.book_id) || !crate::db::is_safe_id(&input.page_id) {
        return Err("book_id and page_id must not be empty.".into());
    }
    if !is_sha256_hex(&input.model_sha256) || !is_sha256_hex(&input.runtime_sha256) {
        return Err("model_sha256 must be 64 lowercase hex characters.".into());
    }
    if !matches!(input.quantization.as_str(), "int8" | "fp32") {
        return Err("quantization must be 'int8' or 'fp32'.".into());
    }
    if input.voice.trim().is_empty() {
        return Err("voice must not be empty.".into());
    }
    if input.speed_str.trim().is_empty() {
        return Err("speed_str must not be empty.".into());
    }
    if input.sample_rate != CACHE_SAMPLE_RATE {
        return Err(format!(
            "sample_rate must be {CACHE_SAMPLE_RATE}, got {}.",
            input.sample_rate
        ));
    }
    Ok(())
}

/// Produce the canonical UTF-8 JSON bytes hashed for cache-key derivation.
pub fn canonical_cache_key_json(input: &KokoroCacheKeyInput) -> Result<String, String> {
    validate_key_input(input)?;
    let payload = CanonicalCacheKey {
        book_id: &input.book_id,
        edition_scope: &input.edition_scope,
        model_sha256: &input.model_sha256,
        page_id: &input.page_id,
        quantization: &input.quantization,
        rendered_text_sha256: &input.rendered_text_sha256,
        runtime_sha256: &input.runtime_sha256,
        sample_rate: input.sample_rate,
        schema_version: input.schema_version,
        segment_mode: input.segment_mode,
        speed_str: &input.speed_str,
        voice: &input.voice,
    };
    serde_json::to_string(&payload)
        .map_err(|e| format!("Could not serialize canonical Kokoro cache key: {e}"))
}

/// Compute the deterministic lowercase SHA-256 cache key for `input`.
pub fn compute_cache_key(input: &KokoroCacheKeyInput) -> Result<String, String> {
    let canonical = canonical_cache_key_json(input)?;
    Ok(sha256_hex(canonical.as_bytes()))
}

fn sha256_file_cached(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Could not read Kokoro model metadata ({}): {e}", path.display()))?;
    let key = ModelHashCacheKey {
        path: path.to_path_buf(),
        len: meta.len(),
        modified: meta.modified().ok(),
    };
    let cache = MODEL_SHA_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Ok(hit.clone());
        }
    }
    let mut file = File::open(path)
        .map_err(|e| format!("Could not open Kokoro model ({}): {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Could not read Kokoro model ({}): {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Ok(mut guard) = cache.lock() {
        guard.insert(key, digest.clone());
    }
    Ok(digest)
}

/// Resolve model SHA-256 + quantization from an explicit Kokoro directory
/// (read-only metadata + cached SHA-256).
pub fn resolve_model_identity_from_dir(dir: &Path) -> Result<KokoroModelIdentity, String> {
    if !dir.is_dir() {
        return Err(format!("Kokoro model directory not found: {}", dir.display()));
    }
    let fp32 = dir.join("kokoro-v1.0.onnx");
    let int8 = dir.join("kokoro-v1.0.int8.onnx");
    let (model_path, quantization) = if fp32.is_file() {
        (fp32, "fp32")
    } else if int8.is_file() {
        (int8, "int8")
    } else {
        return Err("No Kokoro ONNX model file found (expected kokoro-v1.0.onnx or kokoro-v1.0.int8.onnx).".into());
    };
    let model_sha256 = sha256_file_cached(&model_path)?;
    Ok(KokoroModelIdentity {
        model_sha256,
        quantization: quantization.to_string(),
    })
}

/// Resolve the active local Kokoro model identity from `PAGEMASTER_KOKORO_DIR`
/// or `%LOCALAPPDATA%\PageMasterStudio\models\kokoro` (read-only).
pub fn resolve_active_model_identity() -> Result<KokoroModelIdentity, String> {
    let dir = if let Some(explicit) = std::env::var_os("PAGEMASTER_KOKORO_DIR") {
        let trimmed = explicit.to_string_lossy().trim().to_string();
        if trimmed.is_empty() {
            return Err("PAGEMASTER_KOKORO_DIR must not be empty.".into());
        }
        PathBuf::from(trimmed)
    } else if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        PathBuf::from(local)
            .join("PageMasterStudio")
            .join("models")
            .join("kokoro")
    } else {
        return Err("Local Kokoro directory could not be resolved.".into());
    };
    #[cfg(windows)]
    {
        if dir.exists() {
            crate::reject_reparse_or_file_chain(&dir, "Kokoro model directory")?;
        }
    }
    resolve_model_identity_from_dir(&dir)
}

/// Strictly validate `RIFF..WAVE` PCM16 mono 24 kHz WAV bytes.
pub fn validate_pcm16_mono_24khz_wav(bytes: &[u8]) -> Result<(), String> {
    let (ext, _) = validate_audio_bytes(bytes)?;
    if ext != "wav" {
        return Err("Cached narration must be a WAV file.".into());
    }
    if bytes.len() < 44 {
        return Err("Cached WAV header is truncated.".into());
    }
    if &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("Cached WAV is missing RIFF/WAVE signature.".into());
    }
    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if riff_size < 36 || riff_size.saturating_add(8) != bytes.len() {
        return Err("Cached WAV RIFF length is invalid.".into());
    }
    let limit = riff_size + 8;
    let mut offset = 12usize;
    let mut fmt_ok = false;
    let mut data_len = 0usize;

    while offset + 8 <= limit {
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let data_start = offset + 8;
        let data_end = data_start
            .checked_add(chunk_size)
            .ok_or_else(|| "Cached WAV chunk length overflows.".to_string())?;
        if data_end > limit {
            return Err("Cached WAV chunk extends past RIFF boundary.".into());
        }
        if chunk_id == b"fmt " {
            if fmt_ok || chunk_size < 16 {
                return Err("Cached WAV fmt chunk is truncated.".into());
            }
            let audio_format = u16::from_le_bytes([bytes[data_start], bytes[data_start + 1]]);
            let channels = u16::from_le_bytes([bytes[data_start + 2], bytes[data_start + 3]]);
            let sample_rate = u32::from_le_bytes([
                bytes[data_start + 4],
                bytes[data_start + 5],
                bytes[data_start + 6],
                bytes[data_start + 7],
            ]);
            let byte_rate = u32::from_le_bytes([
                bytes[data_start + 8],
                bytes[data_start + 9],
                bytes[data_start + 10],
                bytes[data_start + 11],
            ]);
            let block_align = u16::from_le_bytes([bytes[data_start + 12], bytes[data_start + 13]]);
            let bits_per_sample =
                u16::from_le_bytes([bytes[data_start + 14], bytes[data_start + 15]]);
            if audio_format != 1
                || channels != 1
                || sample_rate != CACHE_SAMPLE_RATE
                || bits_per_sample != 16
                || block_align != 2
                || byte_rate != CACHE_SAMPLE_RATE * 2
            {
                return Err("Cached WAV must be PCM16 mono 24 kHz.".into());
            }
            fmt_ok = true;
        } else if chunk_id == b"data" {
            if data_len != 0 || chunk_size == 0 || chunk_size % 2 != 0 {
                return Err("Cached WAV data chunk must be non-empty 16-bit PCM.".into());
            }
            data_len = chunk_size;
        }
        // Chunks are padded to even byte offsets in RIFF.
        offset = data_end.saturating_add(chunk_size % 2);
    }

    if offset != limit { return Err("Cached WAV contains an incomplete chunk.".into()); }
    if !fmt_ok {
        return Err("Cached WAV is missing fmt chunk.".into());
    }
    if data_len == 0 {
        return Err("Cached WAV is missing data chunk.".into());
    }
    Ok(())
}

/// Strictly validate timing metadata JSON:
/// - `<= 64 KiB`
/// - `mode` MUST be `"exact"`, `"measured-segments"`, or `"unavailable"`
/// - rejects `"estimated"`, `"sentence-aligned"`, or fabricated offsets
/// - verifies `textSha256` and `audioSha256` whenever present
/// Returns the validated `mode` string.
pub fn validate_timings_payload(
    raw_bytes: &[u8],
    expected_text_sha256: &str,
    expected_audio_sha256: &str,
) -> Result<String, String> {
    if raw_bytes.is_empty() || raw_bytes.len() > MAX_TIMINGS_JSON_BYTES {
        return Err("Timing metadata size is out of bounds.".into());
    }
    let text = std::str::from_utf8(raw_bytes)
        .map_err(|e| format!("Timing metadata is not valid UTF-8: {e}"))?;
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("Timing metadata is invalid JSON: {e}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "Timing metadata must be a JSON object.".to_string())?;
    let mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Timing metadata missing mode.".to_string())?;

    if let Some(tsha) = obj.get("textSha256").and_then(|v| v.as_str()) {
        if tsha != expected_text_sha256 {
            return Err("Timing metadata textSha256 mismatch.".into());
        }
    }
    if let Some(asha) = obj.get("audioSha256").and_then(|v| v.as_str()) {
        if asha != expected_audio_sha256 {
            return Err("Timing metadata audioSha256 mismatch.".into());
        }
    }

    match mode {
        TIMING_MODE_UNAVAILABLE => {
            if obj
                .get("cues")
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty())
            {
                return Err("Unavailable timing metadata must not include fabricated cues.".into());
            }
            if obj
                .get("segments")
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty())
            {
                return Err(
                    "Unavailable timing metadata must not include segments.".into(),
                );
            }
            Ok(TIMING_MODE_UNAVAILABLE.to_string())
        }
        TIMING_MODE_EXACT => {
            if obj.get("textSha256").and_then(|v| v.as_str()) != Some(expected_text_sha256)
                || obj.get("audioSha256").and_then(|v| v.as_str()) != Some(expected_audio_sha256)
            {
                return Err("Exact timing metadata requires matching textSha256 and audioSha256.".into());
            }
            let duration_ms = obj
                .get("durationMs")
                .and_then(|v| v.as_u64())
                .filter(|&d| d > 0)
                .ok_or_else(|| "Exact timing metadata requires positive durationMs.".to_string())?;
            let cues = obj
                .get("cues")
                .and_then(|v| v.as_array())
                .filter(|a| !a.is_empty())
                .ok_or_else(|| "Exact timing metadata requires non-empty cues.".to_string())?;
            let mut prev_end = 0u64;
            for (idx, cue_val) in cues.iter().enumerate() {
                let cue = cue_val
                    .as_object()
                    .ok_or_else(|| "Exact timing cue must be an object.".to_string())?;
                if cue.get("i").and_then(|v| v.as_u64()) != Some(idx as u64) {
                    return Err("Exact timing cue index out of sequence.".into());
                }
                let s = cue
                    .get("s")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Exact timing cue missing s.".to_string())?;
                let e = cue
                    .get("e")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Exact timing cue missing e.".to_string())?;
                if s < prev_end || e <= s || e > duration_ms.saturating_add(2) {
                    return Err("Exact timing cue offsets are invalid or non-monotonic.".into());
                }
                prev_end = e;
            }
            Ok(TIMING_MODE_EXACT.to_string())
        }
        TIMING_MODE_MEASURED_SEGMENTS => {
            if obj.get("textSha256").and_then(|v| v.as_str()) != Some(expected_text_sha256)
                || obj.get("audioSha256").and_then(|v| v.as_str()) != Some(expected_audio_sha256)
            {
                return Err(
                    "Measured-segments timing metadata requires matching textSha256 and audioSha256."
                        .into(),
                );
            }
            if obj
                .get("cues")
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty())
            {
                return Err("Measured-segments metadata must not fabricate word cues.".into());
            }
            let segments = obj
                .get("segments")
                .and_then(|v| v.as_array())
                .filter(|a| !a.is_empty())
                .ok_or_else(|| "Measured-segments metadata requires non-empty segments.".to_string())?;
            let mut prev_sample_end = 0u64;
            let mut prev_src_end = 0u64;
            for (idx, seg_val) in segments.iter().enumerate() {
                let seg = seg_val
                    .as_object()
                    .ok_or_else(|| "Measured segment must be an object.".to_string())?;
                if seg.get("i").and_then(|v| v.as_u64()) != Some(idx as u64) {
                    return Err("Measured segment index out of sequence.".into());
                }
                let src_start = seg
                    .get("sourceStart")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Measured segment missing sourceStart.".to_string())?;
                let src_end = seg
                    .get("sourceEnd")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Measured segment missing sourceEnd.".to_string())?;
                let start_sample = seg
                    .get("startSample")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Measured segment missing startSample.".to_string())?;
                let end_sample = seg
                    .get("endSample")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "Measured segment missing endSample.".to_string())?;
                if src_start < prev_src_end
                    || src_end <= src_start
                    || start_sample < prev_sample_end
                    || end_sample <= start_sample
                {
                    return Err("Measured segment boundaries are invalid or non-monotonic.".into());
                }
                prev_src_end = src_end;
                prev_sample_end = end_sample;
            }
            Ok(TIMING_MODE_MEASURED_SEGMENTS.to_string())
        }
        other => Err(format!(
            "Unsupported timing metadata mode '{other}' (allowed: exact, measured-segments, unavailable)."
        )),
    }
}

fn is_regular_non_symlink(path: &Path) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("Could not inspect cache file ({}): {e}", path.display())),
    };
    let ft = meta.file_type();
    if ft.is_symlink() || !ft.is_file() {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Ok(false);
        }
    }
    Ok(true)
}

fn read_regular_file_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let parent = path.parent().ok_or("Cache entry has no parent")?;
    let root = crate::canonical_local_disk_dir(parent, "Kokoro cache directory")?;
    let (bytes, identity) = crate::read_handle_safe_regular_file(path, &root, max_bytes, max_bytes)?;
    #[cfg(windows)]
    if crate::normalized_path_key(path) != crate::normalized_path_key(&identity.final_path) {
        return Err("Cache entry path changed while reading.".into());
    }
    let _ = identity;
    Ok(bytes)
}

fn write_file_atomic_exclusive(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| "Cache destination has no parent directory.".to_string())?;
    crate::canonical_local_disk_dir(parent, "Kokoro cache directory")?;
    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("entry");
    let tmp_path = parent.join(format!(".tmp-{file_name}-{}", uuid::Uuid::new_v4()));

    let write_res = (|| -> Result<(), String> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Could not create exclusive temp file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("Could not write cache temp file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Could not sync cache temp file: {e}"))?;
        drop(f);
        fs::rename(&tmp_path, dest)
            .map_err(|e| format!("Could not atomically rename cache file: {e}"))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn owned_key(name: &str) -> Option<&str> {
    [".meta.json", ".timings.json", ".wav"].into_iter()
        .find_map(|suffix| name.strip_suffix(suffix).filter(|key|is_sha256_hex(key)))
}
fn owned_temp(name:&str)->bool {
    let Some(rest)=name.strip_prefix(".tmp-") else{return false};
    // A UUID has exactly 36 ASCII bytes. Only writer-owned filenames qualify.
    if rest.len()<=37 || !rest.is_char_boundary(rest.len()-37){return false;}
    let (dest,tail)=rest.split_at(rest.len()-37);
    tail.starts_with('-') && uuid::Uuid::parse_str(&tail[1..]).is_ok() && owned_key(dest).is_some()
}
fn recover_owned_partial_entries(root:&Path)->Result<(),String>{
    for item in fs::read_dir(root).map_err(|_|"Cannot scan narration cache")?{
        let item=item.map_err(|_|"Cannot inspect narration cache entry")?;
        let name=item.file_name();let Some(name)=name.to_str() else{continue};
        if owned_temp(name){fs::remove_file(item.path()).map_err(|_|"Cannot recover cache-owned temp file")?;continue;}
        if let Some(key)=owned_key(name){
            let (wav,timings,meta)=entry_paths(root,key);
            if ![wav,timings,meta].iter().all(|p|p.is_file()) {remove_entry_files(root,key)?;}
        }
    }
    Ok(())
}
fn entry_paths(root: &Path, key: &str) -> (PathBuf, PathBuf, PathBuf) {
    (
        root.join(format!("{key}.wav")),
        root.join(format!("{key}.timings.json")),
        root.join(format!("{key}.meta.json")),
    )
}

fn remove_entry_files(root: &Path, key: &str) -> Result<(),String> {
    if !is_sha256_hex(key){return Err("Invalid cache-owned entry key".into());}
    let (wav, timings, meta) = entry_paths(root, key);
    for p in [meta, timings, wav] {
        match fs::remove_file(p){Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(_)=>return Err("Could not remove cache-owned file".into())}
    }
    Ok(())
}

fn entry_bytes_on_disk(root: &Path, key: &str) -> u64 {
    let (wav, timings, meta) = entry_paths(root, key);
    let mut total = 0u64;
    for p in [wav, timings, meta] {
        if let Ok(m) = fs::symlink_metadata(p) {
            if m.file_type().is_file() && !m.file_type().is_symlink() {
                total = total.saturating_add(m.len());
            }
        }
    }
    total
}

#[derive(Debug)]
pub struct KokoroCache {
    #[cfg(windows)]
    _lock: File,
    root: PathBuf,
    max_bytes: u64,
    max_entries: usize,
}

impl KokoroCache {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, String> {
        Self::open_with_limits(root, MAX_CACHE_BYTES, MAX_CACHE_ENTRIES)
    }

    pub fn open_with_limits(
        root: impl Into<PathBuf>,
        max_bytes: u64,
        max_entries: usize,
    ) -> Result<Self, String> {
        let root = root.into();
        if max_bytes == 0 || max_entries == 0 {
            return Err("Kokoro cache limits must be greater than zero.".into());
        }
        crate::reject_reparse_or_file_chain(&root, "Kokoro cache directory")?;
        fs::create_dir_all(&root).map_err(|e| format!("Could not create Kokoro cache folder: {e}"))?;
        let root = crate::canonical_local_disk_dir(&root, "Kokoro cache directory")?;
        // Serialize cache mutations across Windows processes; no shared user-media lock.
        #[cfg(windows)]
        let lock = {
            use std::os::windows::fs::OpenOptionsExt;
            let path = root.join("cache.lock");
            let f = OpenOptions::new().read(true).write(true).create(true)
                .share_mode(0).custom_flags(0x00200000).open(&path)
                .map_err(|_| "Kokoro cache is busy or its lock is unsafe.")?;
            let identity = crate::inspect_opened_file_handle(&f)?;
            if crate::normalized_path_key(&path) != crate::normalized_path_key(&identity.final_path) {
                return Err("Cache lock escaped its directory.".into());
            }
            f
        };
        recover_owned_partial_entries(&root)?;
        Ok(Self {
            #[cfg(windows)]
            _lock: lock,
            root,
            max_bytes,
            max_entries,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    /// Look up and strictly validate a cached narration entry.
    /// Corrupt, symlinked, or stale entries are deleted and reported as a miss.
    pub fn get(&self, key_input: &KokoroCacheKeyInput) -> Result<Option<KokoroCacheHit>, String> {
        crate::canonical_local_disk_dir(&self.root, "Kokoro cache directory")?;
        let key = compute_cache_key(key_input)?;
        let (wav_path, timings_path, meta_path) = entry_paths(&self.root, &key);

        let wav_exists = fs::symlink_metadata(&wav_path).is_ok();
        let timings_exists = fs::symlink_metadata(&timings_path).is_ok();
        let meta_exists = fs::symlink_metadata(&meta_path).is_ok();
        if !wav_exists && !timings_exists && !meta_exists {
            update_global_counters(&self.root, 0, 1, 0);
            return Ok(None);
        }
        if !wav_exists || !timings_exists || !meta_exists {
            remove_entry_files(&self.root, &key)?;
            update_global_counters(&self.root, 0, 1, 0);
            return Ok(None);
        }

        match self.load_and_validate_entry(&key, key_input) {
            Ok(mut hit) => {
                hit.meta.last_used_epoch_ms = now_epoch_ms();
                if let Ok(encoded) = serde_json::to_vec(&hit.meta) {
                    let _ = write_file_atomic_exclusive(&meta_path, &encoded);
                }
                update_global_counters(&self.root, 1, 0, 0);
                Ok(Some(hit))
            }
            Err(_) => {
                remove_entry_files(&self.root, &key)?;
                update_global_counters(&self.root, 0, 1, 0);
                Ok(None)
            }
        }
    }

    fn load_and_validate_entry(
        &self,
        key: &str,
        key_input: &KokoroCacheKeyInput,
    ) -> Result<KokoroCacheHit, String> {
        let (wav_path, timings_path, meta_path) = entry_paths(&self.root, key);
        let meta_bytes = read_regular_file_bounded(&meta_path, MAX_META_JSON_BYTES as u64)?;
        let meta: KokoroCacheMeta = serde_json::from_slice(&meta_bytes)
            .map_err(|e| format!("Corrupt Kokoro cache metadata: {e}"))?;

        if meta.schema_version != CACHE_SCHEMA_VERSION
            || meta.cache_key != key
            || meta.book_id != key_input.book_id
            || meta.page_id != key_input.page_id
            || meta.edition_scope != key_input.edition_scope
            || meta.rendered_text_sha256 != key_input.rendered_text_sha256
            || meta.runtime_sha256 != key_input.runtime_sha256
            || meta.model_sha256 != key_input.model_sha256
            || meta.quantization != key_input.quantization
            || meta.voice != key_input.voice
            || meta.speed_str != key_input.speed_str
            || meta.segment_mode != key_input.segment_mode
            || meta.sample_rate != CACHE_SAMPLE_RATE
            || !is_sha256_hex(&meta.audio_sha256)
            || !is_sha256_hex(&meta.timings_sha256)
        {
            return Err("Kokoro cache metadata does not match requested key.".into());
        }

        let wav_bytes = read_regular_file_bounded(&wav_path, MAX_WAV_BYTES)?;
        validate_pcm16_mono_24khz_wav(&wav_bytes)?;
        let actual_audio_sha = sha256_hex(&wav_bytes);
        if actual_audio_sha != meta.audio_sha256 {
            return Err("Kokoro cache WAV SHA-256 mismatch.".into());
        }

        let timings_bytes = read_regular_file_bounded(&timings_path, MAX_TIMINGS_JSON_BYTES as u64)?;
        let actual_timings_sha = sha256_hex(&timings_bytes);
        if actual_timings_sha != meta.timings_sha256 {
            return Err("Kokoro cache timings SHA-256 mismatch.".into());
        }
        let timing_mode = validate_timings_payload(
            &timings_bytes,
            &key_input.rendered_text_sha256,
            &actual_audio_sha,
        )?;
        if timing_mode != meta.timing_mode {
            return Err("Kokoro cache timing_mode mismatch.".into());
        }
        let timings_json = std::str::from_utf8(&timings_bytes)
            .map_err(|e| format!("Invalid UTF-8 in cached timings: {e}"))?
            .to_string();

        Ok(KokoroCacheHit {
            cache_key: key.to_string(),
            wav_bytes,
            timings_json,
            timing_mode,
            audio_sha256: actual_audio_sha,
            meta,
        })
    }

    pub(crate) fn discard(&self, input: &KokoroCacheKeyInput) -> Result<(), String> {
        let key = compute_cache_key(input)?;
        remove_entry_files(&self.root, &key)?;
        Ok(())
    }

    /// Validate and atomically store a narration entry, then enforce bounded LRU limits.
    pub fn put(
        &self,
        key_input: &KokoroCacheKeyInput,
        wav_bytes: &[u8],
        timings_bytes: &[u8],
    ) -> Result<KokoroCacheStoreResult, String> {
        crate::canonical_local_disk_dir(&self.root, "Kokoro cache directory")?;
        let key = compute_cache_key(key_input)?;
        validate_pcm16_mono_24khz_wav(wav_bytes)?;
        let audio_sha256 = sha256_hex(wav_bytes);
        let timing_mode = validate_timings_payload(
            timings_bytes,
            &key_input.rendered_text_sha256,
            &audio_sha256,
        )?;
        let timings_sha256 = sha256_hex(timings_bytes);

        let now = now_epoch_ms();
        let mut meta = KokoroCacheMeta {
            schema_version: CACHE_SCHEMA_VERSION,
            runtime_sha256: key_input.runtime_sha256.clone(),
            cache_key: key.clone(),
            book_id: key_input.book_id.clone(),
            page_id: key_input.page_id.clone(),
            edition_scope: key_input.edition_scope.clone(),
            rendered_text_sha256: key_input.rendered_text_sha256.clone(),
            audio_sha256: audio_sha256.clone(),
            timings_sha256,
            timing_mode: timing_mode.clone(),
            model_sha256: key_input.model_sha256.clone(),
            quantization: key_input.quantization.clone(),
            voice: key_input.voice.clone(),
            speed_str: key_input.speed_str.clone(),
            segment_mode: key_input.segment_mode,
            sample_rate: CACHE_SAMPLE_RATE,
            wav_bytes: wav_bytes.len() as u64,
            timings_bytes: timings_bytes.len() as u64,
            total_bytes: 0,
            created_epoch_ms: now,
            last_used_epoch_ms: now,
        };
        let initial_meta_bytes = serde_json::to_vec(&meta)
            .map_err(|e| format!("Could not serialize Kokoro cache meta: {e}"))?;
        meta.total_bytes = (wav_bytes.len() as u64)
            .saturating_add(timings_bytes.len() as u64)
            .saturating_add(initial_meta_bytes.len() as u64);
        let meta_bytes = serde_json::to_vec(&meta)
            .map_err(|e| format!("Could not serialize Kokoro cache meta: {e}"))?;
        meta.total_bytes = (wav_bytes.len() as u64)
            .saturating_add(timings_bytes.len() as u64)
            .saturating_add(meta_bytes.len() as u64);
        let final_meta_bytes = serde_json::to_vec(&meta)
            .map_err(|e| format!("Could not serialize Kokoro cache meta: {e}"))?;

        if final_meta_bytes.len() > MAX_META_JSON_BYTES || (wav_bytes.len() + timings_bytes.len() + final_meta_bytes.len()) as u64 > self.max_bytes {
            return Err("Narration entry exceeds cache bounds.".into());
        }
        let (wav_path, timings_path, meta_path) = entry_paths(&self.root, &key);
        write_file_atomic_exclusive(&wav_path, wav_bytes)?;
        if let Err(e) = write_file_atomic_exclusive(&timings_path, timings_bytes) {
            let _=remove_entry_files(&self.root, &key);
            return Err(e);
        }
        if let Err(e) = write_file_atomic_exclusive(&meta_path, &final_meta_bytes) {
            let _=remove_entry_files(&self.root, &key);
            return Err(e);
        }

        let evicted = match self.evict_lru(Some(&key)) {
            Ok(n)=>n,Err(e)=>{let _=remove_entry_files(&self.root,&key); return Err(e);}
        };
        if evicted > 0 {
            update_global_counters(&self.root, 0, 0, evicted);
        }

        Ok(KokoroCacheStoreResult {
            cache_key: key,
            timing_mode,
            audio_sha256,
            evicted,
            meta,
        })
    }

    fn scan_entries(&self) -> Result<Vec<(String, KokoroCacheMeta, u64)>, String> {
        crate::canonical_local_disk_dir(&self.root, "Kokoro cache directory")?;
        let mut out = Vec::new();
        let read_dir = match fs::read_dir(&self.root) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(format!("Could not read Kokoro cache dir: {e}")),
        };
        for item in read_dir {
            let entry = match item {
                Ok(e) => e,
                Err(_) => continue,
            };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(key) = name.strip_suffix(".meta.json") else {
                continue;
            };
            if !is_sha256_hex(key) {
                continue;
            }
            let Ok(bytes) = read_regular_file_bounded(&path, MAX_META_JSON_BYTES as u64) else {
                remove_entry_files(&self.root, key)?;
                continue;
            };
            let Ok(meta) = serde_json::from_slice::<KokoroCacheMeta>(&bytes) else {
                remove_entry_files(&self.root, key)?;
                continue;
            };
            let disk_bytes = entry_bytes_on_disk(&self.root, key);
            out.push((key.to_string(), meta, disk_bytes));
        }
        Ok(out)
    }

    /// Deterministically evict oldest entries by `(last_used_epoch_ms, created_epoch_ms, key)`.
    pub fn evict_lru(&self, protect_key: Option<&str>) -> Result<u64, String> {
        let mut entries = self.scan_entries()?;
        let mut total_bytes: u64 = entries.iter().map(|(_, _, b)| *b).sum();
        if entries.len() <= self.max_entries && total_bytes <= self.max_bytes {
            return Ok(0);
        }

        entries.sort_by(|a, b| {
            a.1.last_used_epoch_ms
                .cmp(&b.1.last_used_epoch_ms)
                .then_with(|| a.1.created_epoch_ms.cmp(&b.1.created_epoch_ms))
                .then_with(|| a.0.cmp(&b.0))
        });

        let mut remaining = entries.len();
        let mut evicted = 0u64;
        for (key, _, bytes) in entries {
            if remaining <= self.max_entries && total_bytes <= self.max_bytes {
                break;
            }
            if protect_key == Some(key.as_str()) {
                continue;
            }
            remove_entry_files(&self.root, &key)?;
            remaining = remaining.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(bytes);
            evicted = evicted.saturating_add(1);
        }
        Ok(evicted)
    }

    pub fn stats(&self) -> Result<KokoroCacheStats, String> {
        let entries = self.scan_entries()?;
        let total_bytes = entries.iter().map(|(_, _, b)| *b).sum();
        let counters = read_global_counters(&self.root);
        Ok(KokoroCacheStats {
            entries: entries.len(),
            total_bytes,
            max_bytes: self.max_bytes,
            hits: counters.hits,
            misses: counters.misses,
            evictions: counters.evictions,
            cache_dir: self.root.display().to_string(),
        })
    }

    /// Delete all cached entries and temp files under `self.root`, returning
    /// the number of entries removed.
    pub fn clear(&self) -> Result<u64, String> {
        crate::canonical_local_disk_dir(&self.root, "Kokoro cache directory")?;
        let mut removed_entries = 0u64;
        let read_dir = match fs::read_dir(&self.root) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                reset_global_counters(&self.root);
                return Ok(0);
            }
            Err(e) => return Err(format!("Could not read Kokoro cache dir: {e}")),
        };
        for item in read_dir {
            let Ok(entry) = item else { continue };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if owned_key(name).is_some() || owned_temp(name) {
                fs::remove_file(&path).map_err(|_|"Could not clear cache-owned entry")?;
                if name.ends_with(".meta.json") { removed_entries=removed_entries.saturating_add(1); }
            }
        }
        reset_global_counters(&self.root);
        Ok(removed_entries)
    }
}

/// Resolve the default persistent Kokoro cache root for this runtime layout.
pub fn resolve_cache_root(profile_dir: Option<&Path>) -> Result<PathBuf, String> {
    let dir = profile_dir.ok_or("No verified local PageMaster profile for narration cache.")?;
    let root = crate::canonical_local_disk_dir(dir, "PageMaster narration profile")?;
    Ok(root.join(CACHE_SUBDIR))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_pcm16_mono_24khz_wav(sample_count: usize) -> Vec<u8> {
        let data_len = (sample_count * 2) as u32;
        let riff_size = 36u32 + data_len;
        let mut out = Vec::with_capacity(44 + data_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_size.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
        out.extend_from_slice(&1u16.to_le_bytes()); // audio format = PCM
        out.extend_from_slice(&1u16.to_le_bytes()); // channels = 1
        out.extend_from_slice(&CACHE_SAMPLE_RATE.to_le_bytes()); // 24 kHz
        out.extend_from_slice(&(CACHE_SAMPLE_RATE * 2).to_le_bytes()); // byte rate
        out.extend_from_slice(&2u16.to_le_bytes()); // block align
        out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..sample_count {
            let sample = ((i as i32 * 97) % 10_000 - 5_000) as i16;
            out.extend_from_slice(&sample.to_le_bytes());
        }
        out
    }

    fn base_key_input() -> KokoroCacheKeyInput {
        KokoroCacheKeyInput {
            schema_version: CACHE_SCHEMA_VERSION,
            runtime_sha256: sha256_hex(b"test pinned runtime"),
            rendered_text_sha256: sha256_hex(b"Hello lantern garden."),
            edition_scope: EDITION_SCOPE_PRIVATE.to_string(),
            book_id: "book-1".to_string(),
            page_id: "page-2".to_string(),
            model_sha256: "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb"
                .to_string(),
            quantization: "int8".to_string(),
            voice: "kokoro:af_heart".to_string(),
            speed_str: format_speed(1.0),
            segment_mode: false,
            sample_rate: CACHE_SAMPLE_RATE,
        }
    }

    fn measured_segments_json(text_sha: &str, audio_sha: &str) -> Vec<u8> {
        serde_json::json!({
            "version": 1,
            "mode": TIMING_MODE_MEASURED_SEGMENTS,
            "durationMs": 500,
            "sampleRate": CACHE_SAMPLE_RATE,
            "textSha256": text_sha,
            "audioSha256": audio_sha,
            "segments": [
                {
                    "i": 0,
                    "sourceStart": 0,
                    "sourceEnd": 6,
                    "startSample": 0,
                    "endSample": 6000
                },
                {
                    "i": 1,
                    "sourceStart": 7,
                    "sourceEnd": 21,
                    "startSample": 6000,
                    "endSample": 12000
                }
            ]
        })
        .to_string()
        .into_bytes()
    }

    #[test]
    fn key_is_deterministic_and_sensitive_to_every_field() {
        let base = base_key_input();
        let base_key = compute_cache_key(&base).expect("base key");
        assert_eq!(base_key, compute_cache_key(&base).expect("repeat key"));
        assert!(is_sha256_hex(&base_key));

        let mut alt = base.clone();
        alt.rendered_text_sha256 = sha256_hex(b"Hello different garden.");
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.edition_scope = EDITION_SCOPE_LOCAL.to_string();
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.book_id = "book-2".to_string();
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.page_id = "page-3".to_string();
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.model_sha256 = sha256_hex(b"other-model");
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.quantization = "fp32".to_string();
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.voice = "kokoro:am_michael".to_string();
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.speed_str = format_speed(1.05);
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.segment_mode = true;
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut alt = base.clone();
        alt.runtime_sha256 = sha256_hex(b"changed pinned runner");
        assert_ne!(base_key, compute_cache_key(&alt).unwrap());

        let mut bad = base.clone();
        bad.schema_version = CACHE_SCHEMA_VERSION + 1;
        assert!(compute_cache_key(&bad).is_err());

        let mut bad = base.clone();
        bad.sample_rate = 16_000;
        assert!(compute_cache_key(&bad).is_err());
    }

    #[test]
    fn hit_skips_regeneration_and_preserves_exact_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let cache = KokoroCache::open(dir.path().join(CACHE_SUBDIR)).unwrap();
        let input = base_key_input();
        let wav = make_pcm16_mono_24khz_wav(12_000);
        let audio_sha = sha256_hex(&wav);
        let timings = measured_segments_json(&input.rendered_text_sha256, &audio_sha);

        assert!(cache.get(&input).unwrap().is_none());
        let stored = cache.put(&input, &wav, &timings).unwrap();
        assert_eq!(stored.audio_sha256, audio_sha);
        assert_eq!(stored.timing_mode, TIMING_MODE_MEASURED_SEGMENTS);

        let hit = cache.get(&input).unwrap().expect("expected cache hit");
        assert_eq!(hit.cache_key, stored.cache_key);
        assert_eq!(hit.wav_bytes, wav);
        assert_eq!(hit.audio_sha256, audio_sha);
        assert_eq!(hit.timing_mode, TIMING_MODE_MEASURED_SEGMENTS);

        let stats = cache.stats().unwrap();
        assert_eq!(stats.entries, 1);
        assert_eq!(stats.hits, 1);
        assert_eq!(stats.misses, 1);
        assert_eq!(stats.evictions, 0);
    }

    #[test]
    fn corrupt_wav_or_timings_are_evicted_and_recovered_as_miss() {
        let dir = tempfile::tempdir().unwrap();
        let cache = KokoroCache::open(dir.path().join(CACHE_SUBDIR)).unwrap();
        let input = base_key_input();
        let wav = make_pcm16_mono_24khz_wav(4_000);
        let timings = unavailable_timings_json("no duration output").into_bytes();

        let stored = cache.put(&input, &wav, &timings).unwrap();
        let (wav_path, timings_path, meta_path) = entry_paths(cache.root(), &stored.cache_key);
        // Flip one byte in WAV payload.
        let mut tampered = fs::read(&wav_path).unwrap();
        tampered[44] ^= 0xFF;
        fs::write(&wav_path, tampered).unwrap();

        assert!(cache.get(&input).unwrap().is_none());
        assert!(!wav_path.exists());
        assert!(!timings_path.exists());
        assert!(!meta_path.exists());

        // Reject fabricated timing modes on insert.
        let fake_mode = serde_json::json!({
            "mode": "sentence-aligned",
            "cues": [{"i": 0, "s": 0, "e": 100}]
        })
        .to_string()
        .into_bytes();
        assert!(cache.put(&input, &wav, &fake_mode).is_err());

        // Re-insert valid entry, then corrupt timings JSON.
        let stored2 = cache.put(&input, &wav, &timings).unwrap();
        let (_, tpath2, mpath2) = entry_paths(cache.root(), &stored2.cache_key);
        fs::write(&tpath2, b"{\"mode\":\"estimated\"}").unwrap();
        assert!(cache.get(&input).unwrap().is_none());
        assert!(!tpath2.exists());
        assert!(!mpath2.exists());
    }

    #[test]
    fn bounded_lru_evicts_oldest_used_entry() {
        let dir = tempfile::tempdir().unwrap();
        let cache = KokoroCache::open_with_limits(dir.path().join(CACHE_SUBDIR), MAX_CACHE_BYTES, 2)
            .unwrap();
        let wav = make_pcm16_mono_24khz_wav(1_000);
        let timings = unavailable_timings_json("unit test").into_bytes();

        let mut k1 = base_key_input();
        k1.page_id = "page-1".to_string();
        let mut k2 = base_key_input();
        k2.page_id = "page-2".to_string();
        let mut k3 = base_key_input();
        k3.page_id = "page-3".to_string();

        let s1 = cache.put(&k1, &wav, &timings).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let s2 = cache.put(&k2, &wav, &timings).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        // Touch k1 so k2 becomes least-recently used.
        assert!(cache.get(&k1).unwrap().is_some());
        std::thread::sleep(std::time::Duration::from_millis(5));
        let s3 = cache.put(&k3, &wav, &timings).unwrap();
        assert_eq!(s3.evicted, 1);

        let (_, _, m1) = entry_paths(cache.root(), &s1.cache_key);
        let (_, _, m2) = entry_paths(cache.root(), &s2.cache_key);
        let (_, _, m3) = entry_paths(cache.root(), &s3.cache_key);
        assert!(m1.exists(), "most-recently-used k1 should stay");
        assert!(!m2.exists(), "least-recently-used k2 should be evicted");
        assert!(m3.exists(), "fresh k3 should stay");
        assert_eq!(cache.stats().unwrap().entries, 2);
    }

    #[test]
    fn byte_limit_eviction_and_atomic_no_leftover_temps() {
        let dir = tempfile::tempdir().unwrap();
        let wav = make_pcm16_mono_24khz_wav(2_000); // ~4044 B
        let timings = unavailable_timings_json("byte limit test").into_bytes();
        let cache = KokoroCache::open_with_limits(dir.path().join(CACHE_SUBDIR), 7_000, 10).unwrap();

        let mut k1 = base_key_input();
        k1.page_id = "p1".to_string();
        let mut k2 = base_key_input();
        k2.page_id = "p2".to_string();

        cache.put(&k1, &wav, &timings).unwrap();
        let s2 = cache.put(&k2, &wav, &timings).unwrap();
        assert_eq!(s2.evicted, 1);
        assert!(cache.stats().unwrap().total_bytes <= 7_000);

        for entry in fs::read_dir(cache.root()).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().to_string();
            assert!(!name.starts_with(".tmp-"), "leftover temp file: {name}");
        }
    }

    #[test]
    fn prefetch_cancel_state_is_monotonic_and_supersedes_tokens() {
        let state = PrefetchCancelState::default();
        assert_eq!(state.current_generation(), 0);
        let t1 = state.begin_job();
        assert_eq!(t1, 1);
        assert!(!state.is_cancelled(t1));

        let t2 = state.begin_job();
        assert_eq!(t2, 2);
        assert!(state.is_cancelled(t1));
        assert!(!state.is_cancelled(t2));

        let t3 = state.cancel();
        assert_eq!(t3, 3);
        assert!(state.is_cancelled(t2));
        assert!(!state.is_cancelled(t3));
    }

    #[test]
    fn wav_validator_rejects_wrong_sample_rate_and_stereo() {
        let mut bad_sr = make_pcm16_mono_24khz_wav(100);
        bad_sr[24..28].copy_from_slice(&16_000u32.to_le_bytes());
        assert!(validate_pcm16_mono_24khz_wav(&bad_sr).is_err());

        let mut stereo = make_pcm16_mono_24khz_wav(100);
        stereo[22..24].copy_from_slice(&2u16.to_le_bytes());
        assert!(validate_pcm16_mono_24khz_wav(&stereo).is_err());

        let ok = make_pcm16_mono_24khz_wav(100);
        assert!(validate_pcm16_mono_24khz_wav(&ok).is_ok());
    }

    #[test]
    fn model_identity_resolves_int8_and_fp32_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let int8 = dir.path().join("kokoro-v1.0.int8.onnx");
        fs::write(&int8, b"fake-int8-weights").unwrap();
        let id_int8 = resolve_model_identity_from_dir(dir.path()).unwrap();
        assert_eq!(id_int8.quantization, "int8");
        assert_eq!(id_int8.model_sha256, sha256_hex(b"fake-int8-weights"));

        let fp32 = dir.path().join("kokoro-v1.0.onnx");
        fs::write(&fp32, b"fake-fp32-weights").unwrap();
        let id_fp32 = resolve_model_identity_from_dir(dir.path()).unwrap();
        assert_eq!(id_fp32.quantization, "fp32");
        assert_eq!(id_fp32.model_sha256, sha256_hex(b"fake-fp32-weights"));
    }

    #[test]
    fn clear_removes_all_entries_and_resets_stats() {
        let dir = tempfile::tempdir().unwrap();
        let cache = KokoroCache::open(dir.path().join(CACHE_SUBDIR)).unwrap();
        let wav = make_pcm16_mono_24khz_wav(500);
        let timings = unavailable_timings_json("clear test").into_bytes();
        cache.put(&base_key_input(), &wav, &timings).unwrap();
        assert_eq!(cache.stats().unwrap().entries, 1);

        let user = cache.root().join("unrelated.wav");
        fs::write(&user, b"not cache-owned").unwrap();
        let cleared = cache.clear().unwrap();
        assert_eq!(fs::read(&user).unwrap(), b"not cache-owned");
        assert_eq!(cleared, 1);
        let stats = cache.stats().unwrap();
        assert_eq!(stats.entries, 0);
        assert_eq!(stats.total_bytes, 0);
        assert_eq!(stats.hits, 0);
        assert_eq!(stats.misses, 0);
    }
}
