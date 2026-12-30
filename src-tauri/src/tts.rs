//! Offline local voice synthesis via owner-approved local Kokoro-82M ONNX
//! runtime (`%LOCALAPPDATA%\PageMasterStudio\models\kokoro` or explicit
//! `PAGEMASTER_KOKORO_DIR`).
//!
//! Owner decision (2026-12-27): new voice-over generation uses verified local
//! Kokoro ONLY with the three tested English voices: Heart, Sarah, and Michael.
//! No silent fallback to legacy Windows SAPI or cloud services. Existing saved
//! recordings, backups, and imported audio continue to play unchanged.
//!
//! Zero network calls, zero new crates, zero shell interpolation of user text:
//! text, output path, voice name, and speed are passed strictly via temporary
//! UTF-8 files and environment variables.

use crate::db::validate_audio_bytes;
use crate::richtext::{parse_blocks, Block};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

const KOKORO_RUNNER_SCRIPT: &str = include_str!("../scripts/kokoro_synth.py");

pub const KOKORO_VOICE_PREFIX: &str = "kokoro:";
pub const ENGINE_KOKORO_LOCAL: &str = "kokoro-local";
pub const DEFAULT_KOKORO_VOICE: &str = "kokoro:af_heart";
pub const PREVIEW_SAMPLE_TEXT: &str = "The warm lantern shines beside the quiet garden gate.";
pub const MAX_TIMINGS_JSON_BYTES: usize = 64 * 1024;

/// Official pinned SHA-256 hashes verified against local/pilot assets (Apache 2.0).
pub const PINNED_VOICES_SHA256: &str =
    "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d";
pub const PINNED_MODEL_FP32_SHA256: &str =
    "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a";
pub const PINNED_MODEL_INT8_SHA256: &str =
    "6e742170d309016e5891a994e1ce1559c702A2CCD0075E67EF7157974F6406CB";
/// Official model-files-v1.1 release digest (new CPU INT8 export).
pub const PINNED_MODEL_INT8_V11_SHA256: &str =
    "ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9c";

#[cfg(any(windows, test))]
fn is_pinned_int8_model_digest(actual: &str) -> bool {
    actual.eq_ignore_ascii_case(PINNED_MODEL_INT8_SHA256)
        || actual.eq_ignore_ascii_case(PINNED_MODEL_INT8_V11_SHA256)
}

/// Canonical owner-approved English voices (Heart, Sarah, Michael).
const APPROVED_KOKORO_VOICES: [(&str, &str, &str, &str); 3] = [
    ("af_heart", "en-US", "Female", "Kokoro · Heart (Warm Female)"),
    ("af_sarah", "en-US", "Female", "Kokoro · Sarah (Clear Female)"),
    ("am_michael", "en-US", "Male", "Kokoro · Michael (Warm Male)"),
];

fn default_kokoro_engine() -> String {
    ENGINE_KOKORO_LOCAL.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OfflineVoice {
    pub name: String,
    pub culture: String,
    pub gender: String,
    #[serde(default = "default_kokoro_engine")]
    pub engine: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, PartialEq)]
struct KokoroRuntime {
    python_exe: PathBuf,
    model_path: PathBuf,
    voices_path: PathBuf,
    supports_duration_outputs: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HashCacheKey {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

static SHA_CACHE: OnceLock<Mutex<HashMap<HashCacheKey, String>>> = OnceLock::new();

fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn sha256_hex_file_cached(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Could not read Kokoro asset metadata ({}): {e}", path.display()))?;
    let key = HashCacheKey {
        path: path.to_path_buf(),
        len: meta.len(),
        modified: meta.modified().ok(),
    };
    let cache = SHA_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Ok(hit.clone());
        }
    }
    let mut file = fs::File::open(path)
        .map_err(|e| format!("Could not open Kokoro asset ({}): {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Could not read Kokoro asset ({}): {e}", path.display()))?;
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

fn verify_pinned_file_sha256(path: &Path, expected_hex: &str, label: &str) -> Result<(), String> {
    let actual = sha256_hex_file_cached(path)?;
    if !actual.eq_ignore_ascii_case(expected_hex) {
        return Err(format!(
            "Local Kokoro {label} failed SHA-256 verification ({}). Expected pinned official asset; refusing to run unverified weights.",
            path.display()
        ));
    }
    Ok(())
}

pub fn is_kokoro_voice(voice_name: Option<&str>) -> bool {
    voice_name.is_some_and(|v| v.starts_with(KOKORO_VOICE_PREFIX))
}

pub fn is_approved_kokoro_voice(voice_name: &str) -> bool {
    validate_kokoro_voice_id(voice_name).is_ok()
}

pub fn kokoro_rate_to_speed(rate: i32) -> f32 {
    let clamped = rate.clamp(-4, 4);
    1.0 + (clamped as f32 * 0.05)
}

/// Strictly accept ONLY the three owner-approved English Kokoro voice IDs:
/// `kokoro:af_heart`, `kokoro:af_sarah`, and `kokoro:am_michael`.
pub fn validate_kokoro_voice_id(voice_name: &str) -> Result<&str, String> {
    let id = voice_name
        .strip_prefix(KOKORO_VOICE_PREFIX)
        .ok_or_else(|| {
            "New narration generation requires local Kokoro (Heart, Sarah, or Michael). Legacy Windows voices are disabled for new generation.".to_string()
        })?;
    if !APPROVED_KOKORO_VOICES.iter().any(|(vid, _, _, _)| *vid == id) {
        return Err(format!(
            "Voice '{voice_name}' is not enabled for narration. Choose Heart, Sarah, or Michael."
        ));
    }
    Ok(id)
}

fn normalize_requested_voice(voice_name: Option<&str>) -> Result<&str, String> {
    match voice_name.map(str::trim).filter(|s| !s.is_empty()) {
        None => validate_kokoro_voice_id(DEFAULT_KOKORO_VOICE),
        Some(v) => validate_kokoro_voice_id(v),
    }
}

fn unavailable_message(detail: &str) -> String {
    format!(
        "Local Kokoro voice-over is unavailable: {detail}. Install verified Kokoro model assets in %LOCALAPPDATA%\\PageMasterStudio\\models\\kokoro (or set PAGEMASTER_KOKORO_DIR). Existing recordings, Record, and Import Audio remain available."
    )
}

#[cfg(windows)]
fn is_local_absolute_dir(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    path.is_absolute()
        && matches!(
            path.components().next(),
            Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_))
        )
        && !path.components().any(|c| matches!(c, Component::ParentDir))
}

#[cfg(windows)]
fn resolve_kokoro_dir_from(
    explicit: Option<&str>,
    local_app_data: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    if let Some(raw) = explicit {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("PAGEMASTER_KOKORO_DIR must not be empty.".into());
        }
        let dir = PathBuf::from(trimmed);
        if !is_local_absolute_dir(&dir) {
            return Err(
                "PAGEMASTER_KOKORO_DIR must be an absolute local folder path without '..'.".into(),
            );
        }
        crate::reject_reparse_or_file_chain(&dir, "Kokoro model directory")?;
        if !dir.is_dir() {
            return Err(format!(
                "Kokoro model directory does not exist: {}",
                dir.display()
            ));
        }
        return Ok(Some(dir));
    }

    let Some(base) = local_app_data.filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };
    let dir = PathBuf::from(base)
        .join("PageMasterStudio")
        .join("models")
        .join("kokoro");
    if !dir.exists() {
        return Ok(None);
    }
    if !is_local_absolute_dir(&dir) {
        return Err("Default Kokoro model directory is not a valid local path.".into());
    }
    crate::reject_reparse_or_file_chain(&dir, "Kokoro model directory")?;
    if !dir.is_dir() {
        return Err("Default Kokoro model path is not a directory.".into());
    }
    Ok(Some(dir))
}

#[cfg(windows)]
fn kokoro_runtime_from_dir(dir: &Path) -> Result<KokoroRuntime, String> {
    let python_exe = dir.join("venv").join("Scripts").join("python.exe");
    let voices_path = dir.join("voices-v1.0.bin");
    let full_model = dir.join("kokoro-v1.0.onnx");
    let int8_model = dir.join("kokoro-v1.0.int8.onnx");

    if !python_exe.is_file() {
        return Err(
            "Local Kokoro Python environment is missing (venv\\Scripts\\python.exe).".into(),
        );
    }
    if !voices_path.is_file() {
        return Err("Local Kokoro voices file is missing (voices-v1.0.bin).".into());
    }
    let (model_path, expected_model_sha, supports_duration_outputs) = if full_model.is_file() {
        (full_model, PINNED_MODEL_FP32_SHA256, true)
    } else if int8_model.is_file() {
        (int8_model, PINNED_MODEL_INT8_SHA256, false)
    } else {
        return Err(
            "Local Kokoro model file is missing (expected kokoro-v1.0.onnx or kokoro-v1.0.int8.onnx)."
                .into(),
        );
    };

    if expected_model_sha == PINNED_MODEL_INT8_SHA256 {
        let actual = sha256_hex_file_cached(&model_path)?;
        if !is_pinned_int8_model_digest(&actual) {
            return Err(format!(
                "Local Kokoro model weights failed SHA-256 verification ({}). Refusing unverified weights.",
                model_path.display()
            ));
        }
    } else {
        verify_pinned_file_sha256(&model_path, expected_model_sha, "model weights")?;
    }
    verify_pinned_file_sha256(&voices_path, PINNED_VOICES_SHA256, "voices-v1.0.bin")?;

    Ok(KokoroRuntime {
        python_exe,
        model_path,
        voices_path,
        supports_duration_outputs,
    })
}

#[cfg(windows)]
fn resolve_kokoro_runtime() -> Result<KokoroRuntime, String> {
    let explicit = std::env::var("PAGEMASTER_KOKORO_DIR").ok();
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let Some(dir) = resolve_kokoro_dir_from(explicit.as_deref(), local_app_data.as_deref())
        .map_err(|e| unavailable_message(&e))?
    else {
        return Err(unavailable_message(
            "model directory not found",
        ));
    };
    kokoro_runtime_from_dir(&dir).map_err(|e| unavailable_message(&e))
}

// Cache identity is obtained from the same pinned runtime that synthesizes audio.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ValidatedCacheIdentity {
    pub model_sha256: String,
    pub runtime_sha256: String,
    pub supports_duration_outputs: bool,
}
#[cfg(windows)]
fn cache_identity(rt: &KokoroRuntime) -> Result<ValidatedCacheIdentity, String> {
    Ok(ValidatedCacheIdentity {
        model_sha256: sha256_hex_file_cached(&rt.model_path)?,
        runtime_sha256: sha256_hex_bytes(format!("{}\n{}", PINNED_VOICES_SHA256, KOKORO_RUNNER_SCRIPT).as_bytes()),
        supports_duration_outputs: rt.supports_duration_outputs,
    })
}
#[cfg(windows)]
pub(crate) fn validated_cache_identity() -> Result<ValidatedCacheIdentity, String> {
    cache_identity(&resolve_kokoro_runtime()?)
}
#[cfg(not(windows))]
pub(crate) fn validated_cache_identity() -> Result<ValidatedCacheIdentity, String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}
#[cfg(windows)]
pub(crate) fn synthesize_exact_cache_identity(raw_text: &str, voice: &str, rate: i32,
    out_path: &Path, scratch: &Path, expected: &ValidatedCacheIdentity) -> Result<Option<String>, String> {
    let rt = resolve_kokoro_runtime()?;
    if &cache_identity(&rt)? != expected { return Err("Narration runtime changed before synthesis.".into()); }
    let runner = write_temp_runner(Some(scratch))?;
    let result = synthesize_kokoro_with_runtime(&rt, &runner, raw_text, Some(voice), rate, out_path, Some(scratch));
    let _ = fs::remove_file(&runner);
    if &validated_cache_identity()? != expected { return Err("Narration runtime changed during synthesis.".into()); }
    result
}
#[cfg(not(windows))]
pub(crate) fn synthesize_exact_cache_identity(_raw: &str, _voice: &str, _rate: i32,
    _out: &Path, _scratch: &Path, _expected: &ValidatedCacheIdentity) -> Result<Option<String>, String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

#[cfg(windows)]
fn write_temp_runner(scratch_dir: Option<&Path>) -> Result<PathBuf, String> {
    let temp_base = match scratch_dir {
        Some(dir) => dir.to_path_buf(),
        None => std::env::temp_dir(),
    };
    fs::create_dir_all(&temp_base)
        .map_err(|e| format!("Could not prepare temporary narration folder: {e}"))?;
    let runner = temp_base.join(format!("pagemaster-kokoro-runner-{}.py", uuid::Uuid::new_v4()));
    fs::write(&runner, KOKORO_RUNNER_SCRIPT.as_bytes())
        .map_err(|e| format!("Could not write temporary Kokoro runner: {e}"))?;
    Ok(runner)
}

#[cfg(windows)]
fn hidden_kokoro_command(runtime: &KokoroRuntime, runner_script: &Path) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new(&runtime.python_exe);
    cmd.args(["-P", "-B"])
        .arg(runner_script)
        .env("PAGEMASTER_KOKORO_MODEL", &runtime.model_path)
        .env("PAGEMASTER_KOKORO_VOICES", &runtime.voices_path)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Parse UTF-8 JSON emitted by `--list-voices` and filter strictly to the three
/// owner-approved English voices in canonical order (Heart, Sarah, Michael).
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_approved_kokoro_voices_stdout(stdout: &[u8]) -> Result<Vec<OfflineVoice>, String> {
    let text = std::str::from_utf8(stdout)
        .map_err(|e| format!("Could not decode Kokoro voice list as UTF-8: {e}"))?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let trimmed = without_bom.trim();
    if trimmed.is_empty() {
        return Err("Local Kokoro voice query exited without output.".into());
    }
    let raw_list: Vec<OfflineVoice> = serde_json::from_str(trimmed)
        .map_err(|e| format!("Could not parse Kokoro voice list: {e}"))?;
    let mut ordered = Vec::with_capacity(3);
    for (vid, culture, gender, label) in APPROVED_KOKORO_VOICES {
        let full = format!("{KOKORO_VOICE_PREFIX}{vid}");
        if raw_list.iter().any(|v| v.name == full) {
            ordered.push(OfflineVoice {
                name: full,
                culture: culture.to_string(),
                gender: gender.to_string(),
                engine: ENGINE_KOKORO_LOCAL.to_string(),
                label: label.to_string(),
            });
        }
    }
    Ok(ordered)
}

#[cfg(windows)]
fn list_kokoro_voices(runtime: &KokoroRuntime) -> Result<Vec<OfflineVoice>, String> {
    let runner = write_temp_runner(None)?;
    let output = hidden_kokoro_command(runtime, &runner)
        .arg("--list-voices")
        .output();
    let _ = fs::remove_file(&runner);
    let output = output.map_err(|e| unavailable_message(&format!("Could not query local Kokoro voices: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(unavailable_message(&format!(
            "Local Kokoro voice query failed: {}",
            stderr.trim()
        )));
    }
    let voices = parse_approved_kokoro_voices_stdout(&output.stdout)?;
    if voices.is_empty() {
        return Err(unavailable_message(
            "Approved voices (Heart, Sarah, Michael) were not found in voices-v1.0.bin",
        ));
    }
    Ok(voices)
}

/// Strictly validate exact word timings emitted by `kokoro_synth.py`.
/// Rejects guessed modes ("estimated", "sentence-aligned"), unavailable markers,
/// stale text/audio hashes, mismatched voice or sample rate, out-of-bounds or
/// non-monotonic timestamps, and bad UTF-8 source offsets.
pub fn validate_exact_timings_json(
    raw_json: &str,
    spoken_text: &str,
    wav_bytes: &[u8],
    voice_id: &str,
) -> Option<String> {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TIMINGS_JSON_BYTES {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("mode")?.as_str()? != "exact" {
        return None;
    }
    if obj.get("voice")?.as_str()? != voice_id {
        return None;
    }
    let sample_rate = obj.get("sampleRate")?.as_u64()?;
    if sample_rate != 24_000 {
        return None;
    }
    let expected_text_sha = sha256_hex_bytes(spoken_text.as_bytes());
    let expected_audio_sha = sha256_hex_bytes(wav_bytes);
    if obj.get("textSha256")?.as_str()? != expected_text_sha {
        return None;
    }
    if obj.get("audioSha256")?.as_str()? != expected_audio_sha {
        return None;
    }
    let duration_ms = obj.get("durationMs")?.as_u64()?;
    if duration_ms == 0 {
        return None;
    }
    let cues = obj.get("cues")?.as_array()?;
    if cues.is_empty() {
        return None;
    }

    let mut prev_end_ms: u64 = 0;
    let mut prev_src_end: usize = 0;
    for (expected_idx, item) in cues.iter().enumerate() {
        let cue = item.as_object()?;
        if cue.get("i")?.as_u64()? != expected_idx as u64 {
            return None;
        }
        let word = cue.get("word")?.as_str()?;
        let src_start = cue.get("sourceStart")?.as_u64()? as usize;
        let src_end = cue.get("sourceEnd")?.as_u64()? as usize;
        if src_start < prev_src_end || src_end <= src_start || src_end > spoken_text.len() {
            return None;
        }
        if !spoken_text.is_char_boundary(src_start) || !spoken_text.is_char_boundary(src_end) {
            return None;
        }
        if &spoken_text[src_start..src_end] != word {
            return None;
        }
        let s_ms = cue.get("s")?.as_u64()?;
        let e_ms = cue.get("e")?.as_u64()?;
        if s_ms < prev_end_ms || e_ms <= s_ms || e_ms > duration_ms + 2 {
            return None;
        }
        prev_end_ms = e_ms;
        prev_src_end = src_end;
    }
    Some(trimmed.to_string())
}

/// Validate the exact 24kHz mono PCM16 WAV emitted by the local runner.
fn pcm16_frame_count(wav: &[u8]) -> Option<u64> {
    fn le16(w: &[u8], at: usize) -> Option<u16> {
        Some(u16::from_le_bytes(w.get(at..at+2)?.try_into().ok()?))
    }
    fn le32(w: &[u8], at: usize) -> Option<u32> {
        Some(u32::from_le_bytes(w.get(at..at+4)?.try_into().ok()?))
    }
    if wav.len() < 46 || wav.len() as u64 > crate::db::MAX_AUDIO_BYTES
        || wav.get(0..4)? != b"RIFF" || wav.get(8..16)? != b"WAVEfmt "
        || wav.get(36..40)? != b"data" || le32(wav,4)? as usize != wav.len()-8
        || le32(wav,16)? != 16 || le16(wav,20)? != 1 || le16(wav,22)? != 1
        || le32(wav,24)? != 24_000 || le32(wav,28)? != 48_000
        || le16(wav,32)? != 2 || le16(wav,34)? != 16
    { return None; }
    let bytes = le32(wav,40)? as usize;
    if bytes != wav.len()-44 || bytes % 2 != 0 { return None; }
    Some((bytes / 2) as u64)
}

/// The timing is not word alignment: each phrase was synthesized separately and
/// its exact non-overlapping PCM frames are joined into the playable recording.
pub fn validate_measured_segment_timings_json(
    raw_json: &str, spoken_text: &str, wav_bytes: &[u8], voice_id: &str,
) -> Option<String> {
    let raw=raw_json.trim();
    if raw.is_empty() || raw.len()>MAX_TIMINGS_JSON_BYTES { return None; }
    let v:serde_json::Value=serde_json::from_str(raw).ok()?;
    let o=v.as_object()?;
    let voice=voice_id.strip_prefix(KOKORO_VOICE_PREFIX).unwrap_or(voice_id);
    if !APPROVED_KOKORO_VOICES.iter().any(|(v,_,_,_)| *v==voice) { return None; }
    if o.get("version")?.as_u64()?!=1 || o.get("mode")?.as_str()? != "measured-segments"
        || o.get("voice")?.as_str()? != voice || o.get("sampleRate")?.as_u64()?!=24_000
        || o.get("timingSource")?.as_str()? != "separate local Kokoro phrases concatenated at measured PCM frame boundaries"
        || o.get("textSha256")?.as_str()? != sha256_hex_bytes(spoken_text.as_bytes())
        || o.get("audioSha256")?.as_str()? != sha256_hex_bytes(wav_bytes)
    { return None; }
    let frames=pcm16_frame_count(wav_bytes)?;
    let duration_ms=o.get("durationMs")?.as_u64()?;
    if duration_ms==0 || duration_ms.abs_diff((frames+12)/24)>1 { return None; }
    let segments=o.get("segments")?.as_array()?;
    if !(2..=96).contains(&segments.len()) { return None; }
    let mut previous_source=0usize;
    let mut previous_sample=0u64;
    for (i,segment) in segments.iter().enumerate() {
        let c=segment.as_object()?;
        if c.get("i")?.as_u64()? != i as u64 { return None; }
        let ss=usize::try_from(c.get("sourceStart")?.as_u64()?).ok()?;
        let ee=usize::try_from(c.get("sourceEnd")?.as_u64()?).ok()?;
        let start=c.get("startSample")?.as_u64()?;
        let end=c.get("endSample")?.as_u64()?;
        if ss<previous_source || ee<=ss || ee>spoken_text.len()
            || !spoken_text.is_char_boundary(ss) || !spoken_text.is_char_boundary(ee)
            || start!=previous_sample || end<=start || end>frames
        {return None;}
        let source=spoken_text.get(ss..ee)?;
        if source.trim()!=source || source!=c.get("text")?.as_str()?
            || !spoken_text.get(previous_source..ss)?.chars().all(char::is_whitespace)
        {return None;}
        previous_source=ee;
        previous_sample=end;
    }
    if previous_sample!=frames || !spoken_text.get(previous_source..)?.chars().all(char::is_whitespace) {return None;}
    Some(raw.to_string())
}

/// Existing exact timings remain separate. Unavailable/guessed formats are never admitted.
pub fn validate_narration_timings_json(raw:&str, spoken_text:&str, wav:&[u8], voice:&str)->Option<String>{
    let voice=voice.strip_prefix(KOKORO_VOICE_PREFIX).unwrap_or(voice);
    validate_exact_timings_json(raw,spoken_text,wav,voice)
        .or_else(||validate_measured_segment_timings_json(raw,spoken_text,wav,voice))
}

#[cfg(windows)]
fn read_validated_exact_timings(
    path: &Path,
    spoken_text: &str,
    wav_bytes: &[u8],
    voice_id: &str,
) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    validate_exact_timings_json(&raw, spoken_text, wav_bytes, voice_id)
}

#[cfg(windows)]
fn synthesize_kokoro_with_runtime(
    runtime: &KokoroRuntime,
    runner_script: &Path,
    raw_text: &str,
    voice_name: Option<&str>,
    rate: i32,
    out_path: &Path,
    scratch_dir: Option<&Path>,
) -> Result<Option<String>, String> {
    let voice_id = normalize_requested_voice(voice_name)?;
    let spoken = story_to_spoken_text(raw_text);
    if spoken.trim().is_empty() {
        return Err("This page has no story text to narrate.".into());
    }
    let speed = kokoro_rate_to_speed(rate);
    let temp_base = match scratch_dir {
        Some(dir) => dir.to_path_buf(),
        None => std::env::temp_dir(),
    };
    fs::create_dir_all(&temp_base)
        .map_err(|e| format!("Could not prepare temporary narration folder: {e}"))?;
    let nonce = uuid::Uuid::new_v4();
    let text_file = temp_base.join(format!("pagemaster-kokoro-{nonce}.txt"));
    let timings_file = temp_base.join(format!("pagemaster-kokoro-{nonce}.timings.json"));
    fs::write(&text_file, spoken.as_bytes())
        .map_err(|e| format!("Could not prepare temporary narration text: {e}"))?;

    let output = hidden_kokoro_command(runtime, runner_script)
        .env("PAGEMASTER_TTS_TEXT_FILE", &text_file)
        .env("PAGEMASTER_TTS_OUT_FILE", out_path)
        .env("PAGEMASTER_TTS_TIMINGS_FILE", &timings_file)
        .env("PAGEMASTER_TTS_VOICE", voice_id)
        .env("PAGEMASTER_TTS_SPEED", format!("{speed:.2}"))
        .env("PAGEMASTER_TTS_SEGMENT_MODE", if runtime.supports_duration_outputs {"0"} else {"1"})
        .output();
    let _ = fs::remove_file(&text_file);

    let output = output.map_err(|e| format!("Could not run local Kokoro narration: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = fs::remove_file(out_path);
        let _ = fs::remove_file(&timings_file);
        return Err(format!("Local Kokoro narration failed: {}", stderr.trim()));
    }

    let wav_bytes =
        fs::read(out_path).map_err(|e| format!("Could not read generated audio file: {e}"))?;
    if let Err(e) = validate_audio_bytes(&wav_bytes) {
        let _ = fs::remove_file(out_path);
        let _ = fs::remove_file(&timings_file);
        return Err(e);
    }
    let timings_json = if runtime.supports_duration_outputs {
        read_validated_exact_timings(&timings_file, &spoken, &wav_bytes, voice_id)
    } else {
        fs::read_to_string(&timings_file).ok().and_then(|raw|
            validate_measured_segment_timings_json(&raw, &spoken, &wav_bytes, voice_id))
    };
    let _ = fs::remove_file(&timings_file);
    Ok(timings_json)
}

/// Convert canonical story text (`# Heading`, `**bold**`, `*italic*`) into clean
/// plain paragraphs suitable for offline speech synthesis.
pub fn story_to_spoken_text(raw: &str) -> String {
    let blocks = parse_blocks(raw);
    let mut paragraphs = Vec::with_capacity(blocks.len());
    for block in blocks {
        let runs = match block {
            Block::Heading(r) | Block::Paragraph(r) => r,
        };
        let mut line = String::new();
        for run in runs {
            line.push_str(&run.text);
        }
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            paragraphs.push(trimmed.to_string());
        }
    }
    paragraphs.join("\n\n")
}

/// List available verified local Kokoro voices (Heart, Sarah, Michael).
/// Fails closed if local Kokoro runtime or pinned assets are missing or unverified.
/// Never falls back to legacy Windows SAPI or cloud services.
#[cfg(windows)]
pub fn list_offline_voices() -> Result<Vec<OfflineVoice>, String> {
    let rt = resolve_kokoro_runtime()?;
    list_kokoro_voices(&rt)
}

#[cfg(not(windows))]
pub fn list_offline_voices() -> Result<Vec<OfflineVoice>, String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

/// Synthesize a generic fictional preview sample for the selected Kokoro voice
/// and return a `data:audio/wav;base64,...` URI without touching any book or DB row.
#[cfg(windows)]
pub fn synthesize_preview_data_uri(
    voice_name: Option<&str>,
    rate: i32,
    scratch_dir: Option<&Path>,
) -> Result<String, String> {
    let _ = normalize_requested_voice(voice_name)?;
    let rt = resolve_kokoro_runtime()?;
    let runner = write_temp_runner(scratch_dir)?;
    let temp_base = match scratch_dir {
        Some(dir) => dir.to_path_buf(),
        None => std::env::temp_dir(),
    };
    let out_wav = temp_base.join(format!("pagemaster-kokoro-preview-{}.wav", uuid::Uuid::new_v4()));
    let res = synthesize_kokoro_with_runtime(
        &rt,
        &runner,
        PREVIEW_SAMPLE_TEXT,
        voice_name,
        rate,
        &out_wav,
        scratch_dir,
    );
    let _ = fs::remove_file(&runner);
    if let Err(e) = res {
        let _ = fs::remove_file(&out_wav);
        return Err(e);
    }
    let wav_bytes =
        fs::read(&out_wav).map_err(|e| format!("Could not read preview audio file: {e}"))?;
    let _ = fs::remove_file(&out_wav);
    let (_, mime) = validate_audio_bytes(&wav_bytes)?;
    Ok(format!("data:{mime};base64,{}", BASE64_STANDARD.encode(&wav_bytes)))
}

#[cfg(not(windows))]
pub fn synthesize_preview_data_uri(
    _voice_name: Option<&str>,
    _rate: i32,
    _scratch_dir: Option<&Path>,
) -> Result<String, String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

#[cfg(windows)]
#[cfg_attr(not(test), allow(dead_code))]
pub fn synthesize_to_wav(
    raw_text: &str,
    voice_name: Option<&str>,
    rate: i32,
    out_path: &Path,
) -> Result<(), String> {
    synthesize_to_wav_in_dir(raw_text, voice_name, rate, out_path, None)
}

#[cfg(windows)]
#[allow(dead_code)]
pub fn synthesize_to_wav_in_dir(
    raw_text: &str,
    voice_name: Option<&str>,
    rate: i32,
    out_path: &Path,
    scratch_dir: Option<&Path>,
) -> Result<(), String> {
    synthesize_to_wav_with_timings_in_dir(raw_text, voice_name, rate, out_path, scratch_dir)
        .map(|_| ())
}

#[cfg(windows)]
pub fn synthesize_to_wav_with_timings_in_dir(
    raw_text: &str,
    voice_name: Option<&str>,
    rate: i32,
    out_path: &Path,
    scratch_dir: Option<&Path>,
) -> Result<Option<String>, String> {
    let _ = normalize_requested_voice(voice_name)?;
    let rt = resolve_kokoro_runtime()?;
    let runner = write_temp_runner(scratch_dir)?;
    let res = synthesize_kokoro_with_runtime(
        &rt,
        &runner,
        raw_text,
        voice_name,
        rate,
        out_path,
        scratch_dir,
    );
    let _ = fs::remove_file(&runner);
    res
}

#[cfg(not(windows))]
#[cfg_attr(not(test), allow(dead_code))]
pub fn synthesize_to_wav_with_timings_in_dir(
    _raw_text: &str,
    _voice_name: Option<&str>,
    _rate: i32,
    _out_path: &Path,
    _scratch_dir: Option<&Path>,
) -> Result<Option<String>, String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

#[cfg(not(windows))]
#[cfg_attr(not(test), allow(dead_code))]
pub fn synthesize_to_wav(
    _raw_text: &str,
    _voice_name: Option<&str>,
    _rate: i32,
    _out_path: &Path,
) -> Result<(), String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

#[cfg(not(windows))]
pub fn synthesize_to_wav_in_dir(
    _raw_text: &str,
    _voice_name: Option<&str>,
    _rate: i32,
    _out_path: &Path,
    _scratch_dir: Option<&Path>,
) -> Result<(), String> {
    Err(unavailable_message("local Kokoro runner currently targets Windows"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn int8_model_accepts_only_two_exact_pinned_releases() {
        assert!(is_pinned_int8_model_digest(PINNED_MODEL_INT8_SHA256));
        assert!(is_pinned_int8_model_digest(PINNED_MODEL_INT8_V11_SHA256));
        assert!(is_pinned_int8_model_digest(
            &PINNED_MODEL_INT8_V11_SHA256.to_ascii_uppercase()
        ));
        assert!(!is_pinned_int8_model_digest(PINNED_MODEL_FP32_SHA256));
        assert!(!is_pinned_int8_model_digest(""));
        assert!(!is_pinned_int8_model_digest(
            "ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9d"
        ));
    }

    #[test]
    fn story_to_spoken_text_strips_markdown() {
        let raw = "# Night Sky\n\nThe **velvet** owl *flew* home.\n\nSweet dreams!";
        assert_eq!(
            story_to_spoken_text(raw),
            "Night Sky\n\nThe velvet owl flew home.\n\nSweet dreams!"
        );
    }

    #[test]
    fn restricts_generation_strictly_to_heart_sarah_michael_and_rejects_legacy_voices() {
        assert_eq!(validate_kokoro_voice_id("kokoro:af_heart").unwrap(), "af_heart");
        assert_eq!(validate_kokoro_voice_id("kokoro:af_sarah").unwrap(), "af_sarah");
        assert_eq!(validate_kokoro_voice_id("kokoro:am_michael").unwrap(), "am_michael");
        assert_eq!(normalize_requested_voice(None).unwrap(), "af_heart");
        assert_eq!(normalize_requested_voice(Some("")).unwrap(), "af_heart");
        assert_eq!(normalize_requested_voice(Some("  ")).unwrap(), "af_heart");

        // Legacy Windows SAPI voices and unapproved Kokoro voices must fail closed.
        for rejected in [
            "Microsoft David Desktop",
            "Microsoft Zira Desktop",
            "kokoro:af_bella",
            "kokoro:af_nicole",
            "kokoro:bf_emma",
            "kokoro:bm_george",
            "kokoro:../evil",
            "kokoro:",
        ] {
            assert!(
                validate_kokoro_voice_id(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
        assert!((kokoro_rate_to_speed(-10) - 0.80).abs() < 0.001);
        assert!((kokoro_rate_to_speed(0) - 1.00).abs() < 0.001);
        assert!((kokoro_rate_to_speed(10) - 1.20).abs() < 0.001);
    }

    #[test]
    fn parse_approved_kokoro_voices_filters_to_canonical_three_in_order() {
        let raw = r#"[
            {"name":"kokoro:bm_george","culture":"en-GB","gender":"Male","engine":"kokoro-local","label":"George"},
            {"name":"kokoro:am_michael","culture":"en-US","gender":"Male","engine":"kokoro-local","label":"Michael"},
            {"name":"kokoro:af_bella","culture":"en-US","gender":"Female","engine":"kokoro-local","label":"Bella"},
            {"name":"kokoro:af_sarah","culture":"en-US","gender":"Female","engine":"kokoro-local","label":"Sarah"},
            {"name":"kokoro:af_heart","culture":"en-US","gender":"Female","engine":"kokoro-local","label":"Heart"}
        ]"#;
        let parsed = parse_approved_kokoro_voices_stdout(raw.as_bytes()).expect("parse approved");
        let ids: Vec<&str> = parsed.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(
            ids,
            vec!["kokoro:af_heart", "kokoro:af_sarah", "kokoro:am_michael"]
        );
        assert!(parse_approved_kokoro_voices_stdout(b"").is_err());
        assert!(parse_approved_kokoro_voices_stdout(b"\xff\xfe").is_err());
    }

    #[test]
    fn validate_exact_timings_accepts_bound_exact_and_rejects_guessed_or_stale() {
        let text = "Red fish swim.";
        let wav = b"RIFF\x24\x00\x00\x00WAVEfmt ";
        let t_sha = sha256_hex_bytes(text.as_bytes());
        let a_sha = sha256_hex_bytes(wav);

        let valid = serde_json::json!({
            "version": 1,
            "mode": "exact",
            "durationMs": 1100,
            "sampleRate": 24000,
            "voice": "af_heart",
            "textSha256": t_sha,
            "audioSha256": a_sha,
            "cues": [
                { "i": 0, "word": "Red", "sourceStart": 0, "sourceEnd": 3, "s": 100, "e": 350 },
                { "i": 1, "word": "fish", "sourceStart": 4, "sourceEnd": 8, "s": 400, "e": 650 },
                { "i": 2, "word": "swim", "sourceStart": 9, "sourceEnd": 13, "s": 700, "e": 1080 }
            ]
        });
        assert!(validate_exact_timings_json(&valid.to_string(), text, wav, "af_heart").is_some());

        // Reject guessed/estimated/sentence-aligned/unavailable modes.
        for mode in ["estimated", "sentence-aligned", "unavailable", "unknown"] {
            let mut bad = valid.clone();
            bad["mode"] = serde_json::json!(mode);
            assert!(
                validate_exact_timings_json(&bad.to_string(), text, wav, "af_heart").is_none(),
                "must reject mode={mode}"
            );
        }
        // Reject stale text, stale audio, wrong voice, wrong sample rate.
        assert!(validate_exact_timings_json(&valid.to_string(), "Changed text.", wav, "af_heart").is_none());
        assert!(validate_exact_timings_json(&valid.to_string(), text, b"OTHER_WAV", "af_heart").is_none());
        assert!(validate_exact_timings_json(&valid.to_string(), text, wav, "af_sarah").is_none());
        let mut bad_sr = valid.clone();
        bad_sr["sampleRate"] = serde_json::json!(16000);
        assert!(validate_exact_timings_json(&bad_sr.to_string(), text, wav, "af_heart").is_none());

        // Reject non-monotonic timestamps, out-of-bounds end, wrong source slice, empty cues.
        let mut non_mono = valid.clone();
        non_mono["cues"][1]["s"] = serde_json::json!(300);
        assert!(validate_exact_timings_json(&non_mono.to_string(), text, wav, "af_heart").is_none());

        let mut oob = valid.clone();
        oob["cues"][2]["e"] = serde_json::json!(1500);
        assert!(validate_exact_timings_json(&oob.to_string(), text, wav, "af_heart").is_none());

        let mut bad_slice = valid.clone();
        bad_slice["cues"][1]["word"] = serde_json::json!("bird");
        assert!(validate_exact_timings_json(&bad_slice.to_string(), text, wav, "af_heart").is_none());

        let mut empty_cues = valid.clone();
        empty_cues["cues"] = serde_json::json!([]);
        assert!(validate_exact_timings_json(&empty_cues.to_string(), text, wav, "af_heart").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_relative_invalid_missing_or_tampered_kokoro_runtime() {
        for bad in ["", "   ", "relative\\kokoro", "C:\\models\\..\\kokoro", "\\\\server\\share\\kokoro"] {
            assert!(
                resolve_kokoro_dir_from(Some(bad), None).is_err(),
                "expected rejection for {bad:?}"
            );
        }
        let dir = tempfile::tempdir().unwrap();
        assert!(kokoro_runtime_from_dir(dir.path()).is_err());

        // Tampered weights must fail pinned SHA-256 verification.
        let py_dir = dir.path().join("venv").join("Scripts");
        fs::create_dir_all(&py_dir).unwrap();
        fs::write(py_dir.join("python.exe"), b"stub").unwrap();
        fs::write(dir.path().join("kokoro-v1.0.int8.onnx"), b"tampered-model").unwrap();
        fs::write(dir.path().join("voices-v1.0.bin"), b"tampered-voices").unwrap();
        let err = kokoro_runtime_from_dir(dir.path()).expect_err("must reject tampered hash");
        assert!(err.contains("SHA-256 verification"));
    }

    #[test]
    fn measured_segments_validate_exact_wav_and_complete_utf8_source() {
        let text="Café.\n\nMoon!";
        let frames=7_200u32;
        let data_bytes=frames*2;
        let mut wav=Vec::new();
        wav.extend_from_slice(b"RIFF");wav.extend_from_slice(&(36+data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&24_000u32.to_le_bytes());wav.extend_from_slice(&48_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");wav.extend_from_slice(&data_bytes.to_le_bytes());
        wav.resize(44+data_bytes as usize,1);
        let json=serde_json::json!({
          "version":1,"mode":"measured-segments","sampleRate":24000,"durationMs":300,
          "voice":"af_heart","textSha256":sha256_hex_bytes(text.as_bytes()),"audioSha256":sha256_hex_bytes(&wav),
          "timingSource":"separate local Kokoro phrases concatenated at measured PCM frame boundaries",
          "segments":[
            {"i":0,"text":"Café.","sourceStart":0,"sourceEnd":6,"startSample":0,"endSample":2400},
            {"i":1,"text":"Moon!","sourceStart":8,"sourceEnd":13,"startSample":2400,"endSample":7200}
          ]});
        assert!(validate_narration_timings_json(&json.to_string(),text,&wav,"kokoro:af_heart").is_some());
        assert!(validate_exact_timings_json(&json.to_string(),text,&wav,"af_heart").is_none());
        let mut bad=json.clone();bad["segments"][1]["startSample"]=serde_json::json!(2401);
        assert!(validate_measured_segment_timings_json(&bad.to_string(),text,&wav,"af_heart").is_none());
        let mut bad=json.clone();bad["segments"][1]["sourceStart"]=serde_json::json!(9);
        assert!(validate_measured_segment_timings_json(&bad.to_string(),text,&wav,"af_heart").is_none());
        assert!(validate_measured_segment_timings_json(&json.to_string(),"Changed page.",&wav,"af_heart").is_none());
        let n=wav.len()-1;wav[n]=2;
        assert!(validate_measured_segment_timings_json(&json.to_string(),text,&wav,"af_heart").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn fake_kokoro_helper_roundtrip_and_malformed_wav_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let sys_python = std::process::Command::new("where")
            .arg("python")
            .output()
            .expect("locate python");
        let first_py = String::from_utf8_lossy(&sys_python.stdout)
            .lines()
            .next()
            .unwrap()
            .trim()
            .to_string();
        let rt_good = KokoroRuntime {
            python_exe: PathBuf::from(&first_py),
            model_path: dir.path().join("kokoro-v1.0.int8.onnx"),
            voices_path: dir.path().join("voices-v1.0.bin"),
            supports_duration_outputs: true,
        };
        fs::write(&rt_good.model_path, b"fixture").unwrap();
        fs::write(&rt_good.voices_path, b"fixture").unwrap();
        let runner_good = dir.path().join("good_runner.py");
        fs::write(
            &runner_good,
            br#"import hashlib, json, os, struct
out = os.environ["PAGEMASTER_TTS_OUT_FILE"]
tfile = os.environ["PAGEMASTER_TTS_TIMINGS_FILE"]
txt = open(os.environ["PAGEMASTER_TTS_TEXT_FILE"], "r", encoding="utf-8").read()
assert os.environ["PAGEMASTER_TTS_VOICE"] == "af_sarah"
assert txt == "Hello lantern."
data = b"\x00\x00" * 16
hdr = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 24000, 48000, 2, 16) + b"data" + struct.pack("<I", len(data))
wav = hdr + data
open(out, "wb").write(wav)
payload = {
    "version": 1,
    "mode": "exact",
    "durationMs": 500,
    "sampleRate": 24000,
    "voice": "af_sarah",
    "textSha256": hashlib.sha256(txt.encode("utf-8")).hexdigest(),
    "audioSha256": hashlib.sha256(wav).hexdigest(),
    "cues": [
        {"i": 0, "word": "Hello", "sourceStart": 0, "sourceEnd": 5, "s": 10, "e": 200},
        {"i": 1, "word": "lantern", "sourceStart": 6, "sourceEnd": 13, "s": 210, "e": 490}
    ]
}
open(tfile, "w", encoding="utf-8").write(json.dumps(payload))
"#,
        )
        .unwrap();

        let out_wav = dir.path().join("ok.wav");
        let timings = synthesize_kokoro_with_runtime(
            &rt_good,
            &runner_good,
            "**Hello** lantern.",
            Some("kokoro:af_sarah"),
            0,
            &out_wav,
            Some(dir.path()),
        )
        .expect("fake kokoro helper roundtrip");
        assert!(timings.is_some());
        let bytes = fs::read(&out_wav).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");

        // Legacy voice must fail before invoking helper.
        assert!(synthesize_kokoro_with_runtime(
            &rt_good,
            &runner_good,
            "Hello.",
            Some("Microsoft David Desktop"),
            0,
            &dir.path().join("legacy.wav"),
            Some(dir.path()),
        )
        .is_err());

        // Malformed output must fail closed and delete the bad file.
        let runner_bad = dir.path().join("bad_runner.py");
        fs::write(
            &runner_bad,
            br#"import os
open(os.environ["PAGEMASTER_TTS_OUT_FILE"], "wb").write(b"NOT_A_WAV_FILE")
"#,
        )
        .unwrap();
        let bad_wav = dir.path().join("bad.wav");
        assert!(synthesize_kokoro_with_runtime(
            &rt_good,
            &runner_bad,
            "**Hello** lantern.",
            Some("kokoro:af_heart"),
            0,
            &bad_wav,
            Some(dir.path()),
        )
        .is_err());
        assert!(!bad_wav.exists(), "invalid WAV must be removed on failure");
    }

    #[cfg(windows)]
    #[test]
    fn kokoro_runner_script_lists_three_voices_and_rejects_ambiguous_alignment() {
        let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let kdir = PathBuf::from(local).join("PageMasterStudio").join("models").join("kokoro");
        let py = kdir.join("venv").join("Scripts").join("python.exe");
        if !py.is_file() || !kdir.join("voices-v1.0.bin").is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let runner = dir.path().join("kokoro_synth.py");
        fs::write(&runner, KOKORO_RUNNER_SCRIPT.as_bytes()).unwrap();
        let out = std::process::Command::new(&py)
            .args(["-P", "-B"])
            .arg(&runner)
            .arg("--list-voices")
            .env("PAGEMASTER_KOKORO_MODEL", kdir.join("kokoro-v1.0.int8.onnx"))
            .env("PAGEMASTER_KOKORO_VOICES", kdir.join("voices-v1.0.bin"))
            .output()
            .expect("run --list-voices");
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        let voices = parse_approved_kokoro_voices_stdout(&out.stdout).expect("parse 3 voices");
        assert_eq!(voices.len(), 3);
        assert_eq!(voices[0].name, "kokoro:af_heart");
        assert_eq!(voices[1].name, "kokoro:af_sarah");
        assert_eq!(voices[2].name, "kokoro:am_michael");

        // Negative alignment checks on the exact checked-in runner script.
        let check = std::process::Command::new(&py)
            .args(["-P", "-B", "-c"])
            .arg(format!(
                r#"import sys; sys.path.insert(0, r'{}'); import kokoro_synth as ks
for bad in ['123 dogs.', 'well-known', 'NASA launched.', 'Red  fish.', '']:
    try:
        ks.align_exact_words(bad, [{{'phoneme':'x','start':0.0,'end':0.1}}], None, 1.0)
        raise AssertionError('should have rejected ' + repr(bad))
    except ks.AlignmentUnavailable:
        pass
try:
    ks.align_exact_words('Red fish.', [], None, 1.0)
    raise AssertionError('should reject empty timings')
except ks.AlignmentUnavailable:
    pass
print('ALL_REJECTED')"#,
                dir.path().display()
            ))
            .output()
            .expect("run alignment negative checks");
        assert!(check.status.success(), "stderr: {}", String::from_utf8_lossy(&check.stderr));
        assert!(String::from_utf8_lossy(&check.stdout).contains("ALL_REJECTED"));
    }
}
