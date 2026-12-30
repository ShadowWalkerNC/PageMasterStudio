//! Opt-in local-only redacted structured diagnostics.
//!
//! Defaults strictly to OFF (`enabled: false`).
//! `remote_upload` is hard-locked to `false` and cannot be enabled by callers or disk edits.
//! Never records book titles, story text, family names, child activity, account IDs, or IPs.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

pub const DIAGNOSTICS_DIR_NAME: &str = "diagnostics";
pub const CONFIG_FILE_NAME: &str = "config.json";
pub const EVENTS_FILE_NAME: &str = "events.jsonl";
pub const MAX_EVENTS: usize = 200;
pub const MAX_BYTES: usize = 262_144;
pub const MAX_DETAIL_CHARS: usize = 160;
pub const MAX_CATEGORY_CHARS: usize = 40;
pub const MAX_EVENT_CODE_CHARS: usize = 64;

fn io_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticsConfig {
    pub enabled: bool,
    pub remote_upload: bool,
    pub max_events: usize,
    pub max_bytes: usize,
}

impl Default for DiagnosticsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            remote_upload: false,
            max_events: MAX_EVENTS,
            max_bytes: MAX_BYTES,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiagnosticEvent {
    pub ts_unix_s: u64,
    pub category: String,
    pub event_code: String,
    pub duration_ms: Option<u64>,
    pub ok: bool,
    pub redacted_meta: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DiagnosticsExport {
    pub enabled: bool,
    pub remote_upload: bool,
    pub event_count: usize,
    pub total_bytes: usize,
    pub events: Vec<DiagnosticEvent>,
}

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn ensure_safe_diagnostics_dir(app_data_dir: &Path, create: bool) -> Result<PathBuf, String> {
    let dir = app_data_dir.join(DIAGNOSTICS_DIR_NAME);
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err("Diagnostics path is not a regular local directory.".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if create {
                fs::create_dir_all(&dir)
                    .map_err(|err| format!("Could not create diagnostics directory: {err}"))?;
                let meta = fs::symlink_metadata(&dir)
                    .map_err(|err| format!("Could not verify diagnostics directory: {err}"))?;
                if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                    return Err("Diagnostics directory failed safety check.".to_string());
                }
            }
        }
        Err(e) => return Err(format!("Could not inspect diagnostics directory: {e}")),
    }
    Ok(dir)
}

fn ensure_safe_file_if_present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                return Err("Diagnostics file path is not an ordinary local file.".to_string());
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Could not inspect diagnostics file: {e}")),
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Diagnostics file has no parent directory.".to_string())?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid diagnostics filename.".to_string())?;
    let tmp = parent.join(format!("{name}.tmp"));
    let mut file = fs::File::create(&tmp)
        .map_err(|e| format!("Could not create temporary diagnostics file: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("Could not write temporary diagnostics file: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("Could not sync temporary diagnostics file: {e}"))?;
    drop(file);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)
        .map_err(|e| format!("Could not finalize diagnostics file: {e}"))?;
    Ok(())
}

fn load_config_unlocked(app_data_dir: &Path) -> Result<DiagnosticsConfig, String> {
    let dir = ensure_safe_diagnostics_dir(app_data_dir, false)?;
    let cfg_path = dir.join(CONFIG_FILE_NAME);
    if !ensure_safe_file_if_present(&cfg_path)? {
        return Ok(DiagnosticsConfig::default());
    }
    let meta = fs::symlink_metadata(&cfg_path)
        .map_err(|e| format!("Could not stat diagnostics config: {e}"))?;
    if meta.len() > 8_192 {
        return Ok(DiagnosticsConfig::default());
    }
    let raw = fs::read_to_string(&cfg_path)
        .map_err(|e| format!("Could not read diagnostics config: {e}"))?;
    let mut cfg: DiagnosticsConfig = serde_json::from_str(&raw).unwrap_or_default();
    // Hard-locked local-only policy: remote upload can never be enabled.
    cfg.remote_upload = false;
    cfg.max_events = MAX_EVENTS;
    cfg.max_bytes = MAX_BYTES;
    Ok(cfg)
}

fn validate_token(raw: &str, max_len: usize, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return Err(format!("Invalid diagnostics {label} length."));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err(format!("Invalid diagnostics {label} characters."));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn now_unix_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn is_path_delim(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '<' | '>')
}

fn is_ipv4_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != ':');
    let host = match trimmed.split_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => trimmed,
    };
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u8>().is_ok())
}

fn looks_like_email(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '(' | ')' | '<' | '>' | '[' | ']'));
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

fn starts_with_secret_prefix(token: &str) -> bool {
    let t = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']' | '='));
    let prefixes = ["sk-", "ghp_", "github_pat_", "AIza", "xoxb-", "xoxp-", "AKIA"];
    prefixes.iter().any(|p| t.starts_with(p) && t.len() > p.len() + 3)
}

fn redact_paths_and_bearer(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < chars.len() {
        let rest: String = chars[i..].iter().collect();
        let prev_is_boundary = i == 0 || is_path_delim(chars[i - 1]) || matches!(chars[i - 1], ':' | '=');

        // Bearer <token>
        if prev_is_boundary
            && rest
                .get(..7)
                .is_some_and(|p| p.eq_ignore_ascii_case("bearer "))
        {
            out.push_str("[REDACTED_TOKEN]");
            i += 7;
            while i < chars.len() && !is_path_delim(chars[i]) {
                i += 1;
            }
            continue;
        }

        // Windows drive path: C:\... or C:/...
        if prev_is_boundary
            && i + 2 < chars.len()
            && chars[i].is_ascii_alphabetic()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '\\' || chars[i + 2] == '/')
        {
            out.push_str("[REDACTED_PATH]");
            i += 3;
            while i < chars.len() && !is_path_delim(chars[i]) {
                i += 1;
            }
            continue;
        }

        // UNC path: \\server\share
        if prev_is_boundary && i + 2 < chars.len() && chars[i] == '\\' && chars[i + 1] == '\\' {
            out.push_str("[REDACTED_PATH]");
            i += 2;
            while i < chars.len() && !is_path_delim(chars[i]) {
                i += 1;
            }
            continue;
        }

        // POSIX absolute user/system paths
        if prev_is_boundary {
            let posix_prefixes = ["/Users/", "/home/", "/var/", "/tmp/", "/etc/"];
            if let Some(p) = posix_prefixes.iter().find(|p| rest.starts_with(**p)) {
                out.push_str("[REDACTED_PATH]");
                i += p.len();
                while i < chars.len() && !is_path_delim(chars[i]) {
                    i += 1;
                }
                continue;
            }
        }

        let ch = chars[i];
        if ch.is_control() {
            out.push(' ');
        } else {
            out.push(ch);
        }
        i += 1;
    }

    out
}

/// Deterministic scrubber removing paths, emails, IPv4 addresses, and secret tokens.
pub fn scrub_detail(raw: &str) -> String {
    let pass1 = redact_paths_and_bearer(raw);
    let mut cleaned_tokens = Vec::new();
    for tok in pass1.split_whitespace() {
        if tok == "[REDACTED_PATH]" || tok == "[REDACTED_TOKEN]" {
            cleaned_tokens.push(tok.to_string());
        } else if looks_like_email(tok) {
            cleaned_tokens.push("[REDACTED_EMAIL]".to_string());
        } else if is_ipv4_token(tok) {
            cleaned_tokens.push("[REDACTED_IP]".to_string());
        } else if starts_with_secret_prefix(tok) {
            cleaned_tokens.push("[REDACTED_TOKEN]".to_string());
        } else if let Some((k, v)) = tok.split_once('=') {
            if starts_with_secret_prefix(v) {
                cleaned_tokens.push(format!("{k}=[REDACTED_TOKEN]"));
            } else if looks_like_email(v) {
                cleaned_tokens.push(format!("{k}=[REDACTED_EMAIL]"));
            } else if is_ipv4_token(v) {
                cleaned_tokens.push(format!("{k}=[REDACTED_IP]"));
            } else {
                cleaned_tokens.push(tok.to_string());
            }
        } else {
            cleaned_tokens.push(tok.to_string());
        }
    }
    let joined = cleaned_tokens.join(" ");
    joined.chars().take(MAX_DETAIL_CHARS).collect()
}

fn load_events_unlocked(app_data_dir: &Path) -> Result<Vec<DiagnosticEvent>, String> {
    let dir = ensure_safe_diagnostics_dir(app_data_dir, false)?;
    let events_path = dir.join(EVENTS_FILE_NAME);
    if !ensure_safe_file_if_present(&events_path)? {
        return Ok(Vec::new());
    }
    let meta = fs::symlink_metadata(&events_path)
        .map_err(|e| format!("Could not stat diagnostics events: {e}"))?;
    if meta.len() as usize > MAX_BYTES * 2 {
        return Err("Diagnostics log exceeded safe read bound; clear log to reset.".to_string());
    }
    let raw = fs::read_to_string(&events_path)
        .map_err(|e| format!("Could not read diagnostics events: {e}"))?;
    let mut events = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(mut ev) = serde_json::from_str::<DiagnosticEvent>(trimmed) {
            ev.redacted_meta = ev
                .redacted_meta
                .as_deref()
                .map(scrub_detail)
                .filter(|s| !s.is_empty());
            events.push(ev);
        }
    }
    Ok(events)
}

fn serialize_bounded(events: &mut Vec<DiagnosticEvent>) -> Result<String, String> {
    while events.len() > MAX_EVENTS {
        events.remove(0);
    }
    loop {
        let mut buf = String::new();
        for ev in events.iter() {
            let line = serde_json::to_string(ev)
                .map_err(|e| format!("Could not encode diagnostic event: {e}"))?;
            buf.push_str(&line);
            buf.push('\n');
        }
        if buf.len() <= MAX_BYTES || events.is_empty() {
            return Ok(buf);
        }
        events.remove(0);
    }
}

pub fn get_config(app_data_dir: &Path) -> Result<DiagnosticsConfig, String> {
    let _guard = io_lock().lock().map_err(|_| "Diagnostics lock poisoned")?;
    load_config_unlocked(app_data_dir)
}

pub fn set_enabled(app_data_dir: &Path, enabled: bool) -> Result<DiagnosticsConfig, String> {
    let _guard = io_lock().lock().map_err(|_| "Diagnostics lock poisoned")?;
    let dir = ensure_safe_diagnostics_dir(app_data_dir, true)?;
    let cfg = DiagnosticsConfig {
        enabled,
        remote_upload: false,
        max_events: MAX_EVENTS,
        max_bytes: MAX_BYTES,
    };
    let bytes = serde_json::to_vec_pretty(&cfg)
        .map_err(|e| format!("Could not encode diagnostics config: {e}"))?;
    atomic_write(&dir.join(CONFIG_FILE_NAME), &bytes)?;
    Ok(cfg)
}

/// Records a structured event when diagnostics are enabled.
/// Returns `Ok(false)` as a strict no-op when disabled.
pub fn record_event(
    app_data_dir: &Path,
    category: &str,
    event_code: &str,
    duration_ms: Option<u64>,
    ok: bool,
    detail: Option<&str>,
) -> Result<bool, String> {
    let _guard = io_lock().lock().map_err(|_| "Diagnostics lock poisoned")?;
    let cfg = load_config_unlocked(app_data_dir)?;
    if !cfg.enabled {
        return Ok(false);
    }
    let clean_category = validate_token(category, MAX_CATEGORY_CHARS, "category")?;
    let clean_code = validate_token(event_code, MAX_EVENT_CODE_CHARS, "event_code")?;
    let redacted_meta = detail
        .map(scrub_detail)
        .filter(|s| !s.is_empty());

    let dir = ensure_safe_diagnostics_dir(app_data_dir, true)?;
    let mut events = load_events_unlocked(app_data_dir)?;
    events.push(DiagnosticEvent {
        ts_unix_s: now_unix_s(),
        category: clean_category,
        event_code: clean_code,
        duration_ms,
        ok,
        redacted_meta,
    });
    let payload = serialize_bounded(&mut events)?;
    atomic_write(&dir.join(EVENTS_FILE_NAME), payload.as_bytes())?;
    Ok(true)
}

pub fn export_redacted(app_data_dir: &Path) -> Result<DiagnosticsExport, String> {
    let _guard = io_lock().lock().map_err(|_| "Diagnostics lock poisoned")?;
    let cfg = load_config_unlocked(app_data_dir)?;
    let mut events = load_events_unlocked(app_data_dir)?;
    let payload = serialize_bounded(&mut events)?;
    Ok(DiagnosticsExport {
        enabled: cfg.enabled,
        remote_upload: false,
        event_count: events.len(),
        total_bytes: payload.len(),
        events,
    })
}

pub fn clear(app_data_dir: &Path) -> Result<u64, String> {
    let _guard = io_lock().lock().map_err(|_| "Diagnostics lock poisoned")?;
    let dir = ensure_safe_diagnostics_dir(app_data_dir, false)?;
    let events_path = dir.join(EVENTS_FILE_NAME);
    if !ensure_safe_file_if_present(&events_path)? {
        return Ok(0);
    }
    let count = load_events_unlocked(app_data_dir)?.len() as u64;
    fs::remove_file(&events_path)
        .map_err(|e| format!("Could not remove diagnostics log: {e}"))?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_off_and_remote_upload_locked_false() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = get_config(dir.path()).unwrap();
        assert!(!cfg.enabled);
        assert!(!cfg.remote_upload);
        assert_eq!(cfg.max_events, MAX_EVENTS);
        assert_eq!(cfg.max_bytes, MAX_BYTES);
    }

    #[test]
    fn record_event_is_noop_when_disabled() {
        let dir = tempfile::tempdir().unwrap();
        let recorded = record_event(
            dir.path(),
            "reader",
            "page_open",
            Some(12),
            true,
            Some("ok"),
        )
        .unwrap();
        assert!(!recorded);
        assert!(!dir.path().join(DIAGNOSTICS_DIR_NAME).exists());
    }

    #[test]
    fn config_tamper_cannot_enable_remote_upload() {
        let dir = tempfile::tempdir().unwrap();
        let diag_dir = dir.path().join(DIAGNOSTICS_DIR_NAME);
        fs::create_dir_all(&diag_dir).unwrap();
        fs::write(
            diag_dir.join(CONFIG_FILE_NAME),
            br#"{"enabled":true,"remote_upload":true,"max_events":99999,"max_bytes":9999999}"#,
        )
        .unwrap();
        let cfg = get_config(dir.path()).unwrap();
        assert!(cfg.enabled);
        assert!(!cfg.remote_upload);
        assert_eq!(cfg.max_events, MAX_EVENTS);
        assert_eq!(cfg.max_bytes, MAX_BYTES);
    }

    #[test]
    fn scrubber_redacts_emails_ips_paths_tokens_and_truncates() {
        let raw = "user=alice@example.com ip=192.168.1.42 win=C:\\Users\\Alice\\book.db mac=/Users/alice/x nix=/home/bob/y t1=sk-1234567890 t2=ghp_abcdef1234 Bearer eyJabc.def.ghi";
        let scrubbed = scrub_detail(raw);
        assert!(!scrubbed.contains("alice@example.com"));
        assert!(!scrubbed.contains("192.168.1.42"));
        assert!(!scrubbed.contains("C:\\Users\\Alice"));
        assert!(!scrubbed.contains("/Users/alice"));
        assert!(!scrubbed.contains("/home/bob"));
        assert!(!scrubbed.contains("sk-1234567890"));
        assert!(!scrubbed.contains("ghp_abcdef1234"));
        assert!(!scrubbed.contains("eyJabc.def.ghi"));
        assert!(scrubbed.contains("[REDACTED_EMAIL]"));
        assert!(scrubbed.contains("[REDACTED_IP]"));
        assert!(scrubbed.contains("[REDACTED_PATH]"));
        assert!(scrubbed.contains("[REDACTED_TOKEN]"));

        let long = "a".repeat(MAX_DETAIL_CHARS + 50);
        assert_eq!(scrub_detail(&long).chars().count(), MAX_DETAIL_CHARS);
    }

    #[test]
    fn bounded_eviction_enforces_max_events_and_max_bytes() {
        let dir = tempfile::tempdir().unwrap();
        set_enabled(dir.path(), true).unwrap();
        for i in 0..(MAX_EVENTS + 25) {
            assert!(
                record_event(
                    dir.path(),
                    "reader",
                    "turn_page",
                    Some(i as u64),
                    true,
                    Some(&format!("seq_{i}")),
                )
                .unwrap()
            );
        }
        let exported = export_redacted(dir.path()).unwrap();
        assert!(!exported.remote_upload);
        assert_eq!(exported.event_count, MAX_EVENTS);
        assert!(exported.total_bytes <= MAX_BYTES);
        assert_eq!(exported.events[0].duration_ms, Some(25));
        assert_eq!(
            exported.events.last().unwrap().duration_ms,
            Some((MAX_EVENTS + 24) as u64)
        );
    }

    #[test]
    fn export_clear_and_invalid_tokens() {
        let dir = tempfile::tempdir().unwrap();
        set_enabled(dir.path(), true).unwrap();
        assert!(
            record_event(
                dir.path(),
                "bad category",
                "ok_code",
                None,
                true,
                None
            )
            .is_err()
        );
        assert!(
            record_event(
                dir.path(),
                "reader",
                "Title With Spaces",
                None,
                true,
                None
            )
            .is_err()
        );
        assert!(
            record_event(
                dir.path(),
                "tts",
                "load_fail",
                Some(42),
                false,
                Some("err at C:\\Users\\Kid\\voice.wav")
            )
            .unwrap()
        );
        let cleared = clear(dir.path()).unwrap();
        assert_eq!(cleared, 1);
        assert_eq!(export_redacted(dir.path()).unwrap().event_count, 0);
        assert_eq!(clear(dir.path()).unwrap(), 0);
        assert!(get_config(dir.path()).unwrap().enabled);
    }
}
