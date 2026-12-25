//! Offline local voice synthesis via optional local Kokoro-82M ONNX neural
//! runtime (`%LOCALAPPDATA%\PageMasterStudio\models\kokoro` or explicit
//! `PAGEMASTER_KOKORO_DIR`) and Windows built-in SAPI (`System.Speech`).
//!
//! Zero network calls, zero new crates, zero shell interpolation of user text:
//! text, output path, voice name, and speed/rate are passed strictly via
//! temporary UTF-8 files and environment variables.

use crate::db::validate_audio_bytes;
use crate::richtext::{parse_blocks, Block};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
#[cfg(windows)]
use std::path::PathBuf;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const LIST_OFFLINE_VOICES_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  [void][System.Reflection.Assembly]::Load('System.Speech, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
} catch {
  if ($null -eq [System.Reflection.Assembly]::LoadWithPartialName('System.Speech')) {
    throw 'Could not load System.Speech assembly.'
  }
}
function Escape-Json([string]$val) {
  if ($null -eq $val) { return '""' }
  $sb = [System.Text.StringBuilder]::new($val.Length + 2)
  [void]$sb.Append('"')
  for ($i = 0; $i -lt $val.Length; $i++) {
    $ch = $val[$i]
    $code = [int][char]$ch
    if ($ch -eq '"') { [void]$sb.Append('\"') }
    elseif ($ch -eq '\') { [void]$sb.Append('\\') }
    elseif ($code -eq 8) { [void]$sb.Append('\b') }
    elseif ($code -eq 9) { [void]$sb.Append('\t') }
    elseif ($code -eq 10) { [void]$sb.Append('\n') }
    elseif ($code -eq 12) { [void]$sb.Append('\f') }
    elseif ($code -eq 13) { [void]$sb.Append('\r') }
    elseif ($code -lt 32) { [void]$sb.Append('\u' + $code.ToString('x4')) }
    else { [void]$sb.Append($ch) }
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}
$s = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $items = [System.Collections.Generic.List[string]]::new()
  foreach ($v in $s.GetInstalledVoices()) {
    if ($v.Enabled) {
      $n = Escape-Json([string]$v.VoiceInfo.Name)
      $c = Escape-Json([string]$v.VoiceInfo.Culture.Name)
      $g = Escape-Json([string]$v.VoiceInfo.Gender.ToString())
      $items.Add('{"name":' + $n + ',"culture":' + $c + ',"gender":' + $g + '}')
    }
  }
  [Console]::Out.WriteLine('[' + [string]::Join(',', $items) + ']')
} finally {
  $s.Dispose()
}"#;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
const SYNTHESIZE_WAV_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [void][System.Reflection.Assembly]::Load('System.Speech, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
} catch {
  if ($null -eq [System.Reflection.Assembly]::LoadWithPartialName('System.Speech')) {
    throw 'Could not load System.Speech assembly.'
  }
}
$textPath = $env:PAGEMASTER_TTS_TEXT_FILE
$outPath = $env:PAGEMASTER_TTS_OUT_FILE
$voice = $env:PAGEMASTER_TTS_VOICE
$rate = [int]$env:PAGEMASTER_TTS_RATE
$text = [System.IO.File]::ReadAllText($textPath, [System.Text.Encoding]::UTF8)
$s = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  if (-not [string]::IsNullOrWhiteSpace($voice)) {
    $s.SelectVoice($voice)
  }
  $s.Rate = $rate
  $s.SetOutputToWaveFile($outPath)
  $s.Speak($text)
  $s.SetOutputToNull()
} finally {
  $s.Dispose()
}"#;

pub const KOKORO_VOICE_PREFIX: &str = "kokoro:";
pub const ENGINE_KOKORO_LOCAL: &str = "kokoro-local";
pub const ENGINE_WINDOWS_SAPI: &str = "windows-sapi";

fn default_sapi_engine() -> String {
    ENGINE_WINDOWS_SAPI.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OfflineVoice {
    pub name: String,
    pub culture: String,
    pub gender: String,
    #[serde(default = "default_sapi_engine")]
    pub engine: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, PartialEq)]
struct KokoroRuntime {
    python_exe: PathBuf,
    runner_script: PathBuf,
    model_path: PathBuf,
    voices_path: PathBuf,
}

pub fn is_kokoro_voice(voice_name: Option<&str>) -> bool {
    voice_name.is_some_and(|v| v.starts_with(KOKORO_VOICE_PREFIX))
}

pub fn kokoro_rate_to_speed(rate: i32) -> f32 {
    let clamped = rate.clamp(-4, 4);
    1.0 + (clamped as f32 * 0.05)
}

fn validate_kokoro_voice_id(voice_name: &str) -> Result<&str, String> {
    let id = voice_name
        .strip_prefix(KOKORO_VOICE_PREFIX)
        .ok_or_else(|| "Invalid Kokoro voice identifier.".to_string())?;
    if id.is_empty()
        || id.len() > 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("Invalid Kokoro voice identifier.".to_string());
    }
    Ok(id)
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
        return Ok(None);
    }
    if crate::reject_reparse_or_file_chain(&dir, "Kokoro model directory").is_err() {
        return Ok(None);
    }
    if !dir.is_dir() {
        return Ok(None);
    }
    Ok(Some(dir))
}

#[cfg(windows)]
fn kokoro_runtime_from_dir(dir: &Path) -> Result<KokoroRuntime, String> {
    let python_exe = dir.join("venv").join("Scripts").join("python.exe");
    let runner_script = dir.join("kokoro_synth.py");
    let voices_path = dir.join("voices-v1.0.bin");
    let int8_model = dir.join("kokoro-v1.0.int8.onnx");
    let full_model = dir.join("kokoro-v1.0.onnx");
    let model_path = if int8_model.is_file() {
        int8_model
    } else if full_model.is_file() {
        full_model
    } else {
        return Err(
            "Local Kokoro model file is missing (expected kokoro-v1.0.int8.onnx or kokoro-v1.0.onnx)."
                .into(),
        );
    };
    if !python_exe.is_file() {
        return Err("Local Kokoro Python environment is missing (venv\\Scripts\\python.exe).".into());
    }
    if !runner_script.is_file() {
        return Err("Local Kokoro helper script is missing (kokoro_synth.py).".into());
    }
    if !voices_path.is_file() {
        return Err("Local Kokoro voices file is missing (voices-v1.0.bin).".into());
    }
    Ok(KokoroRuntime {
        python_exe,
        runner_script,
        model_path,
        voices_path,
    })
}

#[cfg(windows)]
fn resolve_kokoro_runtime() -> Result<Option<KokoroRuntime>, String> {
    let explicit = std::env::var("PAGEMASTER_KOKORO_DIR").ok();
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let Some(dir) = resolve_kokoro_dir_from(explicit.as_deref(), local_app_data.as_deref())? else {
        return Ok(None);
    };
    if explicit.is_some() {
        return kokoro_runtime_from_dir(&dir).map(Some);
    }
    Ok(kokoro_runtime_from_dir(&dir).ok())
}

#[cfg(windows)]
fn hidden_kokoro_command(runtime: &KokoroRuntime) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new(&runtime.python_exe);
    cmd.args(["-P", "-B"])
        .arg(&runtime.runner_script)
        .env("PAGEMASTER_KOKORO_MODEL", &runtime.model_path)
        .env("PAGEMASTER_KOKORO_VOICES", &runtime.voices_path)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(windows)]
fn list_kokoro_voices(runtime: &KokoroRuntime) -> Result<Vec<OfflineVoice>, String> {
    let output = hidden_kokoro_command(runtime)
        .arg("--list-voices")
        .output()
        .map_err(|e| format!("Could not query local Kokoro voices: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Local Kokoro voice query failed: {}",
            stderr.trim()
        ));
    }
    let mut voices = parse_offline_voices_stdout(&output.stdout)?;
    for v in &mut voices {
        if v.engine.is_empty() || v.engine == ENGINE_WINDOWS_SAPI {
            v.engine = ENGINE_KOKORO_LOCAL.to_string();
        }
    }
    Ok(voices)
}

pub const MAX_TIMINGS_JSON_BYTES: usize = 64 * 1024;

#[cfg(windows)]
fn read_validated_timings_json(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TIMINGS_JSON_BYTES {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    if !parsed.is_object() || !parsed.get("cues").is_some_and(|v| v.is_array()) {
        return None;
    }
    Some(trimmed.to_string())
}

#[cfg(windows)]
fn synthesize_kokoro_with_runtime(
    runtime: &KokoroRuntime,
    raw_text: &str,
    voice_name: &str,
    rate: i32,
    out_path: &Path,
    scratch_dir: Option<&Path>,
) -> Result<Option<String>, String> {
    let voice_id = validate_kokoro_voice_id(voice_name)?;
    let spoken = story_to_spoken_text(raw_text);
    if spoken.trim().is_empty() {
        return Err("This page has no story text to narrate.".into());
    }
    let speed = kokoro_rate_to_speed(rate);
    let temp_base = match scratch_dir {
        Some(dir) => dir.to_path_buf(),
        None => std::env::temp_dir(),
    };
    let nonce = uuid::Uuid::new_v4();
    let text_file = temp_base.join(format!("pagemaster-kokoro-{nonce}.txt"));
    let timings_file = temp_base.join(format!("pagemaster-kokoro-{nonce}.timings.json"));
    fs::write(&text_file, spoken.as_bytes())
        .map_err(|e| format!("Could not prepare temporary narration text: {e}"))?;

    let output = hidden_kokoro_command(runtime)
        .env("PAGEMASTER_TTS_TEXT_FILE", &text_file)
        .env("PAGEMASTER_TTS_OUT_FILE", out_path)
        .env("PAGEMASTER_TTS_TIMINGS_FILE", &timings_file)
        .env("PAGEMASTER_TTS_VOICE", voice_id)
        .env("PAGEMASTER_TTS_SPEED", format!("{speed:.2}"))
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
    let timings_json = read_validated_timings_json(&timings_file);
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

/// Resolve the OS-supplied system directory, never PATH or an inherited
/// SystemRoot. A missing or invalid directory fails closed.
#[cfg(windows)]
fn windows_system_directory() -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    // The buffer is writable for its entire passed length; the returned
    // count excludes the terminal NUL on success.
    let count = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) };
    if count == 0 || count as usize >= buffer.len() {
        return Err("Could not resolve the Windows system directory for offline voices.".into());
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(
        &buffer[..count as usize],
    )))
}

#[cfg(windows)]
fn resolve_windows_powershell_paths(system_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
    use std::path::{Component, Prefix};
    if !system_dir.is_absolute()
        || !matches!(system_dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        || system_dir
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        || !system_dir
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("System32"))
    {
        return Err("Offline voices require the local Windows System32 directory.".into());
    }
    let ps_dir = system_dir.join("WindowsPowerShell").join("v1.0");
    Ok((ps_dir.join("powershell.exe"), ps_dir.join("Modules")))
}

#[cfg(windows)]
fn require_windows_powershell_paths(system_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
    let (exe, modules) = resolve_windows_powershell_paths(system_dir)?;
    if !exe.is_file() {
        return Err(
            "Windows PowerShell 5.1 is unavailable in System32; offline voices cannot start."
                .into(),
        );
    }
    if !modules.is_dir() {
        return Err(
            "Windows PowerShell system modules are unavailable; offline voices cannot start."
                .into(),
        );
    }
    Ok((exe, modules))
}

/// Encode a PowerShell script as UTF-16LE base64 for `-EncodedCommand` so
/// multiline scripts and embedded quotes never depend on command-line escaping.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn encode_powershell_utf16le_base64(script: &str) -> String {
    let mut utf16_le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16_le.extend_from_slice(&unit.to_le_bytes());
    }
    BASE64_STANDARD.encode(&utf16_le)
}

/// Parse UTF-8 JSON emitted by `LIST_OFFLINE_VOICES_SCRIPT`.
/// Fails closed on non-UTF-8 bytes or empty output so silent host failures are
/// never misreported as "0 installed voices".
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_offline_voices_stdout(stdout: &[u8]) -> Result<Vec<OfflineVoice>, String> {
    let text = std::str::from_utf8(stdout)
        .map_err(|e| format!("Could not decode offline voice list as UTF-8: {e}"))?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let trimmed = without_bom.trim();
    if trimmed.is_empty() {
        return Err(
            "Offline Windows voice query exited without output. Check whether Windows PowerShell / System.Speech is blocked by the current execution context."
                .into(),
        );
    }
    if trimmed == "[]" {
        return Ok(Vec::new());
    }
    if trimmed.starts_with('{') {
        let one: OfflineVoice = serde_json::from_str(trimmed)
            .map_err(|e| format!("Could not parse offline voice list: {e}"))?;
        return Ok(vec![one]);
    }
    serde_json::from_str(trimmed).map_err(|e| format!("Could not parse offline voice list: {e}"))
}

#[cfg(windows)]
fn hidden_powershell() -> Result<std::process::Command, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let (exe, modules) = require_windows_powershell_paths(&windows_system_directory()?)?;
    let mut cmd = std::process::Command::new(exe);
    cmd.env("PSModulePath", modules);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-WindowStyle",
        "Hidden",
    ])
    .stdin(std::process::Stdio::null())
    .creation_flags(CREATE_NO_WINDOW);
    Ok(cmd)
}

#[cfg(windows)]
fn list_sapi_voices() -> Result<Vec<OfflineVoice>, String> {
    let encoded = encode_powershell_utf16le_base64(LIST_OFFLINE_VOICES_SCRIPT);
    let output = hidden_powershell()?
        .args(["-EncodedCommand", &encoded])
        .output()
        .map_err(|e| format!("Could not query offline Windows voices: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        if detail.is_empty() {
            return Err(format!(
                "Could not list offline voices (exit status: {}).",
                output.status
            ));
        }
        return Err(format!("Could not list offline voices: {detail}"));
    }
    parse_offline_voices_stdout(&output.stdout)
}

#[cfg(windows)]
pub fn list_offline_voices() -> Result<Vec<OfflineVoice>, String> {
    let explicit_kokoro = std::env::var("PAGEMASTER_KOKORO_DIR").is_ok();
    let mut all_voices = Vec::new();
    match resolve_kokoro_runtime() {
        Ok(Some(rt)) => match list_kokoro_voices(&rt) {
            Ok(mut kv) => all_voices.append(&mut kv),
            Err(e) if explicit_kokoro => return Err(e),
            Err(_) => {}
        },
        Ok(None) => {}
        Err(e) if explicit_kokoro => return Err(e),
        Err(_) => {}
    }

    match list_sapi_voices() {
        Ok(mut sv) => all_voices.append(&mut sv),
        Err(e) if all_voices.is_empty() => return Err(e),
        Err(_) => {}
    }
    Ok(all_voices)
}

#[cfg(not(windows))]
pub fn list_offline_voices() -> Result<Vec<OfflineVoice>, String> {
    Ok(Vec::new())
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
    if let Some(voice) = voice_name.filter(|v| is_kokoro_voice(Some(v))) {
        let rt = resolve_kokoro_runtime()?.ok_or_else(|| {
            "Local Kokoro neural narration is not installed on this computer. Install the local model or choose a Windows system voice."
                .to_string()
        })?;
        return synthesize_kokoro_with_runtime(&rt, raw_text, voice, rate, out_path, scratch_dir);
    }
    let spoken = story_to_spoken_text(raw_text);
    if spoken.trim().is_empty() {
        return Err("This page has no story text to narrate.".into());
    }
    let clamped_rate = rate.clamp(-4, 4);
    // Resolve the host before writing private narration text.
    let mut cmd = hidden_powershell()?;

    let temp_base = match scratch_dir {
        Some(dir) => dir.to_path_buf(),
        None => std::env::temp_dir(),
    };
    let text_file = temp_base.join(format!("pagemaster-tts-{}.txt", uuid::Uuid::new_v4()));
    fs::write(&text_file, spoken.as_bytes())
        .map_err(|e| format!("Could not prepare temporary narration text: {e}"))?;

    let encoded = encode_powershell_utf16le_base64(SYNTHESIZE_WAV_SCRIPT);
    cmd.args(["-EncodedCommand", &encoded])
        .env("PAGEMASTER_TTS_TEXT_FILE", &text_file)
        .env("PAGEMASTER_TTS_OUT_FILE", out_path)
        .env("PAGEMASTER_TTS_VOICE", voice_name.unwrap_or(""))
        .env("PAGEMASTER_TTS_RATE", clamped_rate.to_string());

    let output = cmd.output();
    let _ = fs::remove_file(&text_file);

    let output = output.map_err(|e| format!("Could not run offline voice synthesis: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = fs::remove_file(out_path);
        return Err(format!("Offline voice synthesis failed: {}", stderr.trim()));
    }

    let wav_bytes =
        fs::read(out_path).map_err(|e| format!("Could not read synthesized audio file: {e}"))?;
    if let Err(e) = validate_audio_bytes(&wav_bytes) {
        let _ = fs::remove_file(out_path);
        return Err(e);
    }
    Ok(None)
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
    Err("Offline built-in voice synthesis is only available on Windows.".into())
}

#[cfg(not(windows))]
#[cfg_attr(not(test), allow(dead_code))]
pub fn synthesize_to_wav(
    _raw_text: &str,
    _voice_name: Option<&str>,
    _rate: i32,
    _out_path: &Path,
) -> Result<(), String> {
    Err("Offline built-in voice synthesis is only available on Windows.".into())
}

#[cfg(not(windows))]
pub fn synthesize_to_wav_in_dir(
    _raw_text: &str,
    _voice_name: Option<&str>,
    _rate: i32,
    _out_path: &Path,
    _scratch_dir: Option<&Path>,
) -> Result<(), String> {
    Err("Offline built-in voice synthesis is only available on Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn story_to_spoken_text_strips_markdown() {
        let raw = "# Night Sky\n\nThe **velvet** owl *flew* home.\n\nSweet dreams!";
        assert_eq!(
            story_to_spoken_text(raw),
            "Night Sky\n\nThe velvet owl flew home.\n\nSweet dreams!"
        );
    }

    #[test]
    fn parse_offline_voices_stdout_rejects_empty_output() {
        assert!(parse_offline_voices_stdout(b"").is_err());
        assert!(parse_offline_voices_stdout(b"   \r\n\t").is_err());
    }

    #[test]
    fn parse_offline_voices_stdout_accepts_explicit_empty_array() {
        let parsed = parse_offline_voices_stdout(b"[]\r\n").expect("explicit empty array");
        assert!(parsed.is_empty());
    }

    #[test]
    fn parse_offline_voices_stdout_accepts_array_and_single_object_with_utf8_and_bom() {
        let arr = "\u{feff}[{\"name\":\"Microsoft Ra\u{00fa}l Desktop\",\"culture\":\"es-MX\",\"gender\":\"Male\"},{\"name\":\"Microsoft Zira Desktop\",\"culture\":\"en-US\",\"gender\":\"Female\"}]\r\n";
        let voices = parse_offline_voices_stdout(arr.as_bytes()).expect("array with BOM & UTF-8");
        assert_eq!(voices.len(), 2);
        assert_eq!(voices[0].name, "Microsoft Ra\u{00fa}l Desktop");
        assert_eq!(voices[1].name, "Microsoft Zira Desktop");

        let single = br#"{"name":"Microsoft David Desktop","culture":"en-US","gender":"Male"}"#;
        let one = parse_offline_voices_stdout(single).expect("single voice object");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].name, "Microsoft David Desktop");
    }

    #[test]
    fn parse_offline_voices_stdout_rejects_non_utf8_cp437_bytes() {
        let bad_cp437 = b"[{\"name\":\"Microsoft Ra\xa3l Desktop\",\"culture\":\"es-MX\",\"gender\":\"Male\"}]\r\n";
        let err = parse_offline_voices_stdout(bad_cp437).expect_err("must reject CP437 bytes");
        assert!(err.contains("UTF-8"));
    }

    #[cfg(windows)]
    #[test]
    fn resolve_windows_powershell_paths_pins_system32_exe_and_modules() {
        let system_dir = Path::new("C:\\Windows\\System32");
        let (exe, mods) = resolve_windows_powershell_paths(system_dir).expect("local System32");
        let ps = system_dir.join("WindowsPowerShell").join("v1.0");
        assert_eq!(exe, ps.join("powershell.exe"));
        assert_eq!(mods, ps.join("Modules"));
        for invalid in [
            "",
            "System32",
            "C:System32",
            "\\\\server\\share\\System32",
            "C:\\Windows\\Other",
            "C:\\Windows\\Other\\..\\System32",
        ] {
            assert!(resolve_windows_powershell_paths(Path::new(invalid)).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn missing_windows_powershell_exe_or_modules_is_an_error() {
        let root =
            std::env::temp_dir().join(format!("pagemaster-tts-path-test-{}", uuid::Uuid::new_v4()));
        let system_dir = root.join("System32");
        let (exe, modules) = resolve_windows_powershell_paths(&system_dir).expect("test path");
        assert!(require_windows_powershell_paths(&system_dir)
            .unwrap_err()
            .contains("PowerShell 5.1"));
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"test fixture; never executed").unwrap();
        assert!(require_windows_powershell_paths(&system_dir)
            .unwrap_err()
            .contains("system modules"));
        fs::create_dir(&modules).unwrap();
        assert_eq!(
            require_windows_powershell_paths(&system_dir).unwrap(),
            (exe.clone(), modules.clone())
        );
        fs::remove_file(exe).unwrap();
        fs::remove_dir(modules).unwrap();
        fs::remove_dir(system_dir.join("WindowsPowerShell").join("v1.0")).unwrap();
        fs::remove_dir(system_dir.join("WindowsPowerShell")).unwrap();
        fs::remove_dir(system_dir).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn hidden_powershell_uses_os_system_directory_and_explicit_modules() {
        let system_dir = windows_system_directory().expect("Windows system directory");
        let (exe, modules) =
            require_windows_powershell_paths(&system_dir).expect("system PowerShell");
        let cmd = hidden_powershell().expect("configured command");
        assert_eq!(cmd.get_program(), exe.as_os_str());
        assert_eq!(
            cmd.get_envs()
                .find(|(key, _)| *key == "PSModulePath")
                .and_then(|(_, value)| value),
            Some(modules.as_os_str())
        );
    }

    #[test]
    fn encode_powershell_utf16le_base64_matches_known_utf16le_vector() {
        // "ok" in UTF-16LE is [0x6f, 0x00, 0x6b, 0x00] -> Base64 "bwBrAA=="
        assert_eq!(encode_powershell_utf16le_base64("ok"), "bwBrAA==");
    }

    #[test]
    fn scripts_avoid_utility_module_autoload_and_enforce_stop() {
        for script in [LIST_OFFLINE_VOICES_SCRIPT, SYNTHESIZE_WAV_SCRIPT] {
            assert!(script.contains("$ErrorActionPreference = 'Stop'"));
            assert!(script.contains("$ProgressPreference = 'SilentlyContinue'"));
            assert!(script.contains("System.Speech"));
            assert!(!script.contains("Add-Type"));
            assert!(!script.contains("ConvertTo-Json"));
            assert!(!script.contains("Where-Object"));
            assert!(!script.contains("ForEach-Object"));
            assert!(!script.contains("Write-Output"));
        }
        assert!(LIST_OFFLINE_VOICES_SCRIPT.contains("UTF8Encoding"));
        assert!(LIST_OFFLINE_VOICES_SCRIPT.contains("[Console]::Out.WriteLine"));
    }

    #[cfg(windows)]
    #[test]
    fn list_offline_voices_returns_windows_voices() {
        let voices = list_offline_voices().expect("list voices");
        assert!(
            !voices.is_empty(),
            "expected at least one built-in Windows voice"
        );
        assert!(voices.iter().all(|v| !v.name.is_empty()));
    }

    #[cfg(windows)]
    #[test]
    fn synthesizes_valid_wav_offline() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("sample.wav");
        synthesize_to_wav("# Hello\n**Brave** little fox.", None, 0, &out).expect("synthesize wav");
        let bytes = fs::read(&out).unwrap();
        assert!(bytes.len() > 44);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        let (ext, mime) = validate_audio_bytes(&bytes).unwrap();
        assert_eq!(ext, "wav");
        assert_eq!(mime, "audio/wav");
    }

    #[test]
    fn kokoro_voice_prefix_and_rate_to_speed_mapping() {
        assert!(is_kokoro_voice(Some("kokoro:af_heart")));
        assert!(!is_kokoro_voice(Some("Microsoft Zira Desktop")));
        assert!(!is_kokoro_voice(None));
        assert_eq!(validate_kokoro_voice_id("kokoro:af_heart").unwrap(), "af_heart");
        assert!(validate_kokoro_voice_id("kokoro:../evil").is_err());
        assert!(validate_kokoro_voice_id("kokoro:").is_err());
        assert!(validate_kokoro_voice_id("Microsoft David").is_err());
        assert!((kokoro_rate_to_speed(-10) - 0.80).abs() < 0.001);
        assert!((kokoro_rate_to_speed(-2) - 0.90).abs() < 0.001);
        assert!((kokoro_rate_to_speed(0) - 1.00).abs() < 0.001);
        assert!((kokoro_rate_to_speed(2) - 1.10).abs() < 0.001);
        assert!((kokoro_rate_to_speed(10) - 1.20).abs() < 0.001);
    }

    #[cfg(windows)]
    #[test]
    fn rejects_relative_or_invalid_explicit_kokoro_dir() {
        for bad in ["", "   ", "relative\\kokoro", "C:\\models\\..\\kokoro", "\\\\server\\share\\kokoro"] {
            assert!(
                resolve_kokoro_dir_from(Some(bad), None).is_err(),
                "expected rejection for {bad:?}"
            );
        }
        let missing_default = resolve_kokoro_dir_from(None, Some("C:\\nonexistent-pm-localappdata")).unwrap();
        assert!(missing_default.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn fails_closed_when_kokoro_voice_requested_without_installed_model() {
        let dir = tempfile::tempdir().unwrap();
        assert!(kokoro_runtime_from_dir(dir.path()).is_err());
        // Missing explicit directory errors out rather than silently returning None.
        let missing_dir = dir.path().join("absent");
        assert!(resolve_kokoro_dir_from(Some(missing_dir.to_str().unwrap()), None).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn fake_kokoro_helper_roundtrip_and_malformed_wav_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let py_dir = dir.path().join("venv").join("Scripts");
        fs::create_dir_all(&py_dir).unwrap();
        // Reuse the host Python executable strictly as a test harness stand-in.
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
            runner_script: dir.path().join("good_runner.py"),
            model_path: dir.path().join("kokoro-v1.0.int8.onnx"),
            voices_path: dir.path().join("voices-v1.0.bin"),
        };
        fs::write(&rt_good.model_path, b"fixture").unwrap();
        fs::write(&rt_good.voices_path, b"fixture").unwrap();
        fs::write(
            &rt_good.runner_script,
            br#"import os, struct
out = os.environ["PAGEMASTER_TTS_OUT_FILE"]
txt = open(os.environ["PAGEMASTER_TTS_TEXT_FILE"], "r", encoding="utf-8").read()
assert os.environ["PAGEMASTER_TTS_VOICE"] == "af_heart"
assert txt == "Hello lantern."
data = b"\x00\x00" * 16
hdr = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 24000, 48000, 2, 16) + b"data" + struct.pack("<I", len(data))
open(out, "wb").write(hdr + data)
"#,
        )
        .unwrap();

        let out_wav = dir.path().join("ok.wav");
        synthesize_kokoro_with_runtime(
            &rt_good,
            "**Hello** lantern.",
            "kokoro:af_heart",
            0,
            &out_wav,
            Some(dir.path()),
        )
        .expect("fake kokoro helper roundtrip");
        let bytes = fs::read(&out_wav).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");

        // Malformed output must fail closed and delete the bad file.
        let rt_bad = KokoroRuntime {
            runner_script: dir.path().join("bad_runner.py"),
            ..rt_good
        };
        fs::write(
            &rt_bad.runner_script,
            br#"import os
open(os.environ["PAGEMASTER_TTS_OUT_FILE"], "wb").write(b"NOT_A_WAV_FILE")
"#,
        )
        .unwrap();
        let bad_wav = dir.path().join("bad.wav");
        assert!(synthesize_kokoro_with_runtime(
            &rt_bad,
            "**Hello** lantern.",
            "kokoro:af_heart",
            0,
            &bad_wav,
            Some(dir.path()),
        )
        .is_err());
        assert!(!bad_wav.exists(), "invalid WAV must be removed on failure");
    }
}
