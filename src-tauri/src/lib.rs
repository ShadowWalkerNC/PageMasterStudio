pub mod backup;
pub mod diagnostics;
mod offline_pack;
mod kokoro_cache;
pub mod db;
pub mod ebook_import;
pub mod export_epub;
pub mod export_pdf;
pub mod longform_epub;
mod longform_preview;
mod longform_shelf;
pub mod models;
pub mod publication;
pub mod richtext;
pub mod tts;
pub mod studio;
pub mod update_core;
mod asset_library;

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use db::{Database, db_path};
use models::{
    Book, BookWithPages, NewBookInput, Page, ReaderPageState, SavePageInput, UpdateBookInput,
};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;

pub const ENV_REVIEW_DATA_DIR: &str = "PAGEMASTER_DATA_DIR";
pub const ENV_REVIEW_WEBVIEW2_DIR: &str = "PAGEMASTER_WEBVIEW2_DIR";
const MAX_MANUSCRIPT_BYTES: u64 = 1_048_576; // 1 MiB plain-text manuscript cap
const MAX_EPUB_IMPORT_BYTES: usize = 72 * 1024 * 1024;
const MAX_ART_BATCH: usize = 64;
const MAX_ART_TRAY_ITEMS: usize = 128;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RuntimeDataLayout {
    pub is_review_mode: bool,
    pub app_data_dir: Option<PathBuf>,
    pub webview_data_dir: Option<PathBuf>,
    pub cache_dir: Option<PathBuf>,
    pub config_dir: Option<PathBuf>,
    pub log_dir: Option<PathBuf>,
    pub dialog_files_dir: Option<PathBuf>,
}

fn normalized_path_key(path: &Path) -> Option<Vec<String>> {
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                parts.push(p.as_os_str().to_str()?.to_ascii_lowercase());
            }
            Component::RootDir => {
                if parts.is_empty() {
                    parts.push("/".to_string());
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if parts.len() <= 1 {
                    return None;
                }
                parts.pop();
            }
            Component::Normal(seg) => {
                parts.push(seg.to_str()?.to_ascii_lowercase());
            }
        }
    }
    if parts.is_empty() { None } else { Some(parts) }
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    let (Some(ka), Some(kb)) = (normalized_path_key(a), normalized_path_key(b)) else {
        return true; // fail closed if a path cannot be normalized cleanly
    };
    let common = ka.len().min(kb.len());
    common > 0 && ka[..common] == kb[..common]
}

fn is_reparse_metadata(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn reject_reparse_or_file_chain(path: &Path, label: &str) -> Result<(), String> {
    let mut cur = PathBuf::new();
    let mut saw_normal = false;
    for comp in path.components() {
        cur.push(comp.as_os_str());
        if matches!(comp, Component::Normal(_)) {
            saw_normal = true;
        }
        if !saw_normal {
            continue;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_reparse_metadata(&meta) {
                    return Err(format!(
                        "{label} rejects symlink/junction/reparse path: {}",
                        cur.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!(
                        "{label} path component is not a directory: {}",
                        cur.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => {
                return Err(format!(
                    "{label} could not inspect path {}: {e}",
                    cur.display()
                ));
            }
        }
    }
    Ok(())
}

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

/// Resolve deepest existing ancestor via `std::fs::canonicalize` (handles 8.3 short names & aliases).
/// Fails closed if no existing ancestor can be resolved or canonicalization fails.
fn canonical_deepest_existing(path: &Path) -> Result<PathBuf, String> {
    let mut existing = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let name = existing
            .file_name()
            .ok_or_else(|| format!("Cannot resolve canonical ancestor for {}", path.display()))?
            .to_os_string();
        tail.push(name);
        if !existing.pop() {
            return Err(format!("Cannot locate existing root for {}", path.display()));
        }
    }
    let canonical = std::fs::canonicalize(&existing).map_err(|e| {
        format!(
            "Cannot canonicalize path ancestor {} (for {}): {e}",
            existing.display(),
            path.display()
        )
    })?;
    let mut resolved = strip_windows_verbatim(canonical);
    for seg in tail.into_iter().rev() {
        resolved.push(seg);
    }
    Ok(resolved)
}

fn validate_strict_review_dir(
    raw: &OsStr,
    label: &str,
    protected_dirs: &[PathBuf],
) -> Result<PathBuf, String> {
    let s = raw
        .to_str()
        .ok_or_else(|| format!("{label} must be valid UTF-8."))?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} must not be empty when set."));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err(format!("{label} contains invalid path characters."));
    }

    let candidate = Path::new(trimmed);
    let mut clean = PathBuf::new();
    let mut saw_root = false;
    let mut normal_count = 0_usize;

    #[cfg(windows)]
    let mut saw_disk_prefix = false;

    for comp in candidate.components() {
        match comp {
            Component::Prefix(p) => {
                #[cfg(windows)]
                {
                    if !matches!(p.kind(), std::path::Prefix::Disk(_)) {
                        return Err(format!(
                            "{label} must be a local disk path (e.g. C:\\Portfolio-QA\\...), not UNC or device syntax."
                        ));
                    }
                    saw_disk_prefix = true;
                }
                clean.push(p.as_os_str());
            }
            Component::RootDir => {
                #[cfg(windows)]
                if !saw_disk_prefix {
                    return Err(format!("{label} must include a drive letter (e.g. C:\\...)."));
                }
                saw_root = true;
                clean.push(comp.as_os_str());
            }
            Component::CurDir | Component::ParentDir => {
                return Err(format!(
                    "{label} must be a clean absolute path without '.' or '..' segments."
                ));
            }
            Component::Normal(seg) => {
                let seg_str = seg
                    .to_str()
                    .ok_or_else(|| format!("{label} segment must be valid UTF-8."))?;
                if seg_str.is_empty()
                    || seg_str.starts_with('$')
                    || seg_str.ends_with(' ')
                    || seg_str.ends_with('.')
                {
                    return Err(format!("{label} contains an invalid directory name segment."));
                }
                normal_count += 1;
                clean.push(seg);
            }
        }
    }

    #[cfg(windows)]
    if !saw_disk_prefix || !saw_root {
        return Err(format!("{label} must be a full absolute path."));
    }
    #[cfg(not(windows))]
    if !saw_root {
        return Err(format!("{label} must be a full absolute path."));
    }

    if normal_count < 2 {
        return Err(format!(
            "{label} must point to a dedicated subdirectory at least two levels below drive root."
        ));
    }

    let canonical_clean = canonical_deepest_existing(&clean)
        .map_err(|e| format!("{label} failed canonical path verification: {e}"))?;
    for protected in protected_dirs {
        if paths_overlap(&clean, protected) {
            return Err(format!(
                "{label} ({}) overlaps protected application path ({}).",
                clean.display(),
                protected.display()
            ));
        }
        let cp = canonical_deepest_existing(protected).map_err(|e| {
            format!(
                "{label} cannot verify separation from protected path ({}): {e}",
                protected.display()
            )
        })?;
        if paths_overlap(&canonical_clean, &cp) {
            return Err(format!(
                "{label} ({}) resolves to protected application path ({}).",
                canonical_clean.display(),
                cp.display()
            ));
        }
    }

    reject_reparse_or_file_chain(&clean, label)?;
    Ok(clean)
}

pub(crate) fn resolve_runtime_layout(
    raw_data_dir: Option<&OsStr>,
    raw_webview_dir: Option<&OsStr>,
    protected_dirs: &[PathBuf],
) -> Result<RuntimeDataLayout, String> {
    match (raw_data_dir, raw_webview_dir) {
        (None, None) => Ok(RuntimeDataLayout::default()),
        (None, Some(_)) => Err(format!(
            "{ENV_REVIEW_WEBVIEW2_DIR} cannot be set without {ENV_REVIEW_DATA_DIR}."
        )),
        (Some(raw_root), maybe_wv) => {
            let review_root =
                validate_strict_review_dir(raw_root, ENV_REVIEW_DATA_DIR, protected_dirs)?;
            let app_data_dir = review_root.join("app-data");
            let cache_dir = review_root.join("cache");
            let config_dir = review_root.join("config");
            let log_dir = review_root.join("logs");
            let dialog_files_dir = review_root.join("files");

            let webview_data_dir = match maybe_wv {
                Some(wv_raw) => {
                    let wv = validate_strict_review_dir(
                        wv_raw,
                        ENV_REVIEW_WEBVIEW2_DIR,
                        protected_dirs,
                    )?;
                    for sibling in [
                        &app_data_dir,
                        &cache_dir,
                        &config_dir,
                        &log_dir,
                        &dialog_files_dir,
                    ] {
                        if paths_overlap(&wv, sibling) {
                            return Err(format!(
                                "{ENV_REVIEW_WEBVIEW2_DIR} ({}) must not overlap isolated app subfolder ({}).",
                                wv.display(),
                                sibling.display()
                            ));
                        }
                    }
                    wv
                }
                None => review_root.join("webview2"),
            };

            let all_dirs = [
                &app_data_dir,
                &webview_data_dir,
                &cache_dir,
                &config_dir,
                &log_dir,
                &dialog_files_dir,
            ];
            let mut pre_canon: Vec<PathBuf> = Vec::with_capacity(all_dirs.len());
            for dir in all_dirs {
                reject_reparse_or_file_chain(dir, ENV_REVIEW_DATA_DIR)?;
                pre_canon.push(canonical_deepest_existing(dir).map_err(|e| {
                    format!("Could not canonicalize review subfolder before create: {e}")
                })?);
            }
            for i in 0..pre_canon.len() {
                for j in (i + 1)..pre_canon.len() {
                    if paths_overlap(&pre_canon[i], &pre_canon[j]) {
                        return Err(format!(
                            "Isolated review directories overlap canonically: {} vs {}",
                            pre_canon[i].display(),
                            pre_canon[j].display()
                        ));
                    }
                }
            }
            let mut post_canon: Vec<PathBuf> = Vec::with_capacity(all_dirs.len());
            for dir in all_dirs {
                std::fs::create_dir_all(dir).map_err(|e| {
                    format!("Could not create isolated review directory {}: {e}", dir.display())
                })?;
                reject_reparse_or_file_chain(dir, ENV_REVIEW_DATA_DIR)?;
                let canon_dir = strip_windows_verbatim(std::fs::canonicalize(dir).map_err(|e| {
                    format!(
                        "Could not canonicalize created isolated review directory {}: {e}",
                        dir.display()
                    )
                })?);
                for protected in protected_dirs {
                    let cp = canonical_deepest_existing(protected).map_err(|e| {
                        format!(
                            "Could not verify canonical separation from protected path ({}): {e}",
                            protected.display()
                        )
                    })?;
                    if paths_overlap(&canon_dir, &cp) {
                        return Err(format!(
                            "Isolated review directory ({}) resolved to protected path ({}).",
                            canon_dir.display(),
                            cp.display()
                        ));
                    }
                }
                post_canon.push(canon_dir);
            }
            for i in 0..post_canon.len() {
                for j in (i + 1)..post_canon.len() {
                    if paths_overlap(&post_canon[i], &post_canon[j]) {
                        return Err(format!(
                            "Created isolated review directories overlap canonically: {} vs {}",
                            post_canon[i].display(),
                            post_canon[j].display()
                        ));
                    }
                }
            }

            Ok(RuntimeDataLayout {
                is_review_mode: true,
                app_data_dir: Some(app_data_dir),
                webview_data_dir: Some(webview_data_dir),
                cache_dir: Some(cache_dir),
                config_dir: Some(config_dir),
                log_dir: Some(log_dir),
                dialog_files_dir: Some(dialog_files_dir),
            })
        }
    }
}

fn default_protected_dirs(identifier: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join(identifier));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join(identifier));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let base = PathBuf::from(profile).join("AppData");
        dirs.push(base.join("Roaming").join(identifier));
        dirs.push(base.join("Local").join(identifier));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            dirs.push(exe_dir.to_path_buf());
        }
    }
    dirs
}

fn resolve_runtime_layout_from_env(identifier: &str) -> Result<RuntimeDataLayout, String> {
    let raw_data = std::env::var_os(ENV_REVIEW_DATA_DIR);
    let raw_wv = std::env::var_os(ENV_REVIEW_WEBVIEW2_DIR);
    let protected = default_protected_dirs(identifier);
    resolve_runtime_layout(raw_data.as_deref(), raw_wv.as_deref(), &protected)
}

fn file_dialog<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    window: &tauri::Window<R>,
    review_files_dir: Option<&Path>,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    let builder = app.dialog().file().set_parent(window);
    match review_files_dir {
        Some(dir) => builder.set_directory(dir),
        None => builder,
    }
}

#[derive(Clone, Default)]
struct DirtyFlag(Arc<AtomicBool>);
#[derive(Clone, Default)]
struct OfflinePackImportLock(Arc<Mutex<()>>);

// ponytail: in-memory book-scoped tray keyed by UUID so frontend never sends raw host paths; cleared on modal close/app exit.
struct ArtTrayEntry {
    book_id: String,
    path: PathBuf,
}

#[derive(Clone, Default)]
struct ArtTray(Arc<Mutex<HashMap<String, ArtTrayEntry>>>);

#[derive(serde::Serialize)]
struct ArtTrayItem {
    tray_id: String,
    name: String,
    preview_data_uri: String,
}

async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

#[tauri::command]
fn get_runtime_mode(layout: State<'_, RuntimeDataLayout>) -> bool {
    layout.is_review_mode
}

fn require_review_mode(layout: &RuntimeDataLayout, feature: &str) -> Result<(), String> {
    if !layout.is_review_mode {
        return Err(format!(
            "{feature} is gated to explicit isolated review mode to avoid mutating normal-profile v4 databases."
        ));
    }
    Ok(())
}

pub fn sanitize_filename(raw: &str) -> String {
    let mut slug = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            slug.push(c);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let trimmed = slug.trim_end_matches('-');
    if trimmed.is_empty() {
        "pagemaster-book".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Export an EPUB 3 file for `source` to `path` (shared by GUI & `pagemaster-cli`).
pub fn export_book_epub_to_path(
    db: &Database,
    source: &BookWithPages,
    path: &Path,
) -> Result<(), String> {
    export_epub::save_epub_to_path(db, source, path)
}

/// Export a `.pagemaster` ZIP backup for `source` to `path` (shared by GUI & `pagemaster-cli`).
pub fn export_book_backup_to_path(
    db: &Database,
    source: &BookWithPages,
    path: &Path,
) -> Result<(), String> {
    backup::save_backup_to_path(db, source, path)
}

/// Import a `.pagemaster` ZIP or legacy `.json` backup from `path` into `db`.
pub fn import_book_backup_from_path(
    db: &Database,
    path: &Path,
) -> Result<BookWithPages, String> {
    backup::import_backup_from_path(db, path)
}

/// Import a `.json` publication from `path` into `db`.
pub fn import_book_publication_from_path(
    db: &Database,
    path: &Path,
) -> Result<BookWithPages, String> {
    let pub_data = publication::load_from_path(path)?;
    db.import_publication(&pub_data)
}

/// Validate that `source` forms a valid publication (non-empty title/author/pages, safe fields).
pub fn validate_book_publication(source: &BookWithPages) -> Result<(), String> {
    publication::from_book(source).map(|_| ())
}

/// Validate an asset-bearing backup without changing JSON publication rules.
pub fn validate_book_backup(source: &BookWithPages, private: bool) -> Result<(), String> {
    publication::from_source(source, !private).map(|_| ())
}

/// Save a `.json` publication for `source` to `path`.
pub fn export_book_publication_to_path(
    db: &Database,
    source: &BookWithPages,
    path: &Path,
) -> Result<(), String> {
    db.require_portable_export_allowed(&source.book.id)?;
    publication::save_to_path(source, path)
}

#[cfg(all(test,windows))]
#[test]
fn review_artwork_path_rejects_outside_and_oversized_files(){
    let dir=tempfile::tempdir().unwrap();
    // Windows CI may give TEMP an 8.3 alias. Construct every selected file
    // from the same long path as the canonical picker root.
    let profile = canonical_local_disk_dir(dir.path(), "Test profile").unwrap();
    let root=profile.join("files");std::fs::create_dir(&root).unwrap();
    let file=root.join("image.png");std::fs::write(&file,b"abc").unwrap();
    assert_eq!(read_review_artwork(&file,&root).unwrap(),b"abc");
    assert!(read_review_artwork(&profile.join("outside.png"),&root).is_err());
    assert!(read_review_artwork(&root.join("..").join("files").join("image.png"),&root).is_err());
    let large=root.join("large.png");std::fs::File::create(&large).unwrap().set_len(asset_library::MAX_ASSET_BYTES as u64+1).unwrap();
    assert!(read_review_artwork(&large,&root).is_err());
    let selected=profile.join("owner-image.png");std::fs::write(&selected,b"original").unwrap();
    assert_eq!(read_selected_artwork(&selected,None).unwrap(),b"original");
    assert!(read_selected_artwork(&selected,Some(&root)).is_err());
    assert!(read_selected_artwork(&large,None).is_err());
}

#[cfg(all(test,windows))]
#[test]
#[ignore = "physical hardlink creation denied by review sandbox; run on supported NTFS"]
fn review_artwork_physical_hardlink_rejected(){
    let dir=tempfile::tempdir().unwrap();
    let root=dir.path().join("files");std::fs::create_dir(&root).unwrap();
    let file=root.join("image.png");std::fs::write(&file,b"abc").unwrap();
    let linked=root.join("linked.png");std::fs::hard_link(&file,&linked).unwrap();
    assert!(read_review_artwork(&file,&root).is_err());
    assert!(read_review_artwork(&linked,&root).is_err());
}

#[cfg(all(test,windows))]
#[test]
fn local_artwork_catalog_is_profile_scoped_and_reopens(){
    let dir=tempfile::tempdir().unwrap();
    let root=canonical_local_disk_dir(dir.path(),"Test artwork profile").unwrap();
    let catalog=ReviewAssetCatalog::default();
    let missing=LocalArtworkProfile{root:None,review:false};
    assert!(with_local_artwork(&catalog,&missing,asset_library::list_assets).is_err());
    assert!(!dir.path().join("local-artwork.sqlite3").exists());
    let owner=LocalArtworkProfile{root:Some(root.clone()),review:false};
    assert!(with_local_artwork(&catalog,&owner,asset_library::list_assets).unwrap().is_empty());
    assert!(dir.path().join("local-artwork.sqlite3").is_file());
    assert!(!dir.path().join("review-artwork.sqlite3").exists());
    let review=LocalArtworkProfile{root:Some(root),review:true};
    assert!(with_local_artwork(&catalog,&review,asset_library::list_assets).is_err());
    assert!(!dir.path().join("review-artwork.sqlite3").exists());
    drop(catalog);
    let isolated=ReviewAssetCatalog::default();
    assert!(with_local_artwork(&isolated,&review,asset_library::list_assets).unwrap().is_empty());
    assert!(dir.path().join("review-artwork.sqlite3").is_file());
    let restarted=ReviewAssetCatalog::default();
    assert!(with_local_artwork(&restarted,&owner,asset_library::list_assets).unwrap().is_empty());
}

#[derive(Clone, Default)]
struct ReviewAssetCatalog(Arc<Mutex<Option<LocalArtworkDb>>>);
struct LocalArtworkDb{path:PathBuf,conn:rusqlite::Connection,pin:std::fs::File,_root:std::fs::File,identity:String}
const ARTWORK_DB_CAP:u64=640*1024*1024;

// Created only during native Tauri setup from the same resolved database
// profile; never received from WebView arguments or a hosted request.
#[derive(Clone)]
struct LocalArtworkProfile {root:Option<PathBuf>,review:bool}

fn with_local_artwork<T>(catalog: &ReviewAssetCatalog, profile:&LocalArtworkProfile, f: impl FnOnce(&rusqlite::Connection)->Result<T,String>) -> Result<T,String> {
    #[cfg(not(windows))]
    {let _=(catalog,profile,f);return Err("Safe profile-local artwork catalog is currently supported on Windows only.".into());}
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let parent=profile.root.as_ref().ok_or("Safe local artwork profile unavailable.")?;
        let canonical=canonical_local_disk_dir(parent,"Local artwork profile")?;
        if normalized_path_key(&canonical)!=normalized_path_key(parent){return Err("Local artwork profile path changed.".into());}
        let filename=if profile.review{"review-artwork.sqlite3"}else{"local-artwork.sqlite3"};
        let path=parent.join(filename);
        let mut guard=catalog.0.lock().map_err(|_|"Artwork library unavailable")?;
        if guard.as_ref().is_some_and(|db|db.path!=path){return Err("Artwork catalog profile changed; restart the local app.".into());}
        // Do not recover through untrusted sidecar files (including interrupted
        // transactions); preserve them and hold only the gallery, not the book DB.
        for suffix in ["-journal","-wal","-shm"]{
            if !matches!(std::fs::symlink_metadata(parent.join(format!("{filename}{suffix}"))),Err(e) if e.kind()==std::io::ErrorKind::NotFound){
                return Err("Artwork catalog has unexpected recovery files; review before reopening.".into());
            }
        }
        if guard.is_none() {
            let root_pin=longform_shelf::pin_directory(parent)?;
            let exists=match std::fs::symlink_metadata(&path) {
                Ok(meta)=>{if !meta.is_file()||is_reparse_metadata(&meta)||meta.len()>ARTWORK_DB_CAP{return Err("Unsafe artwork catalog path".into());}true},
                Err(e) if e.kind()==std::io::ErrorKind::NotFound=>false,
                Err(_)=>return Err("Could not inspect artwork catalog".into()),
            };
            let mut opts=std::fs::OpenOptions::new();opts.read(true).write(true).share_mode(3).custom_flags(0x00200000);
            if !exists{opts.create_new(true);}
            let pin=opts.open(&path).map_err(|_|"Cannot pin local artwork catalog")?;
            let identity=inspect_opened_file_handle(&pin)?;
            if normalized_path_key(&identity.final_path)!=normalized_path_key(&path)||identity.byte_len>ARTWORK_DB_CAP{
                return Err("Artwork catalog escaped profile or size budget.".into());
            }
            let flags=rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE|rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;
            let conn=rusqlite::Connection::open_with_flags(&path,flags).map_err(|_|"Cannot open pinned artwork catalog")?;
            conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;")
                .map_err(|_|"Cannot configure local artwork catalog")?;
            let mode:String=conn.query_row("PRAGMA journal_mode=DELETE",[],|row|row.get(0)).map_err(|_|"Cannot configure artwork journal")?;
            if !mode.eq_ignore_ascii_case("delete"){return Err("Unexpected artwork journal mode".into());}
            let size:u64=conn.query_row("PRAGMA page_size",[],|row|row.get(0)).map_err(|_|"Cannot inspect artwork page size")?;
            if size==0{return Err("Invalid artwork page size".into());}
            conn.execute_batch(&format!("PRAGMA max_page_count={};",ARTWORK_DB_CAP/size)).map_err(|_|"Cannot bound artwork catalog")?;
            asset_library::init_catalog(&conn).map_err(|_|"Cannot initialize artwork catalog")?;
            *guard=Some(LocalArtworkDb{path,conn,pin,_root:root_pin,identity:identity.identity_key()});
        }
        let db=guard.as_ref().ok_or("Artwork catalog unavailable")?;
        let now=inspect_opened_file_handle(&db.pin)?;
        if now.identity_key()!=db.identity || normalized_path_key(&now.final_path)!=normalized_path_key(&db.path) || now.byte_len>ARTWORK_DB_CAP{
            return Err("Artwork catalog identity changed.".into());
        }
        f(&db.conn)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileHandleIdentity {
    pub volume: u64,
    pub file_index_hi: u64,
    pub file_index_lo: u64,
    pub byte_len: u64,
    pub final_path: PathBuf,
}

impl FileHandleIdentity {
    pub fn identity_key(&self) -> String {
        format!("{:x}:{:x}:{:x}", self.volume, self.file_index_hi, self.file_index_lo)
    }
}

pub(crate) fn validate_handle_info(attributes: u32, links: u32) -> Result<(), String> {
    if links != 1 {
        return Err("Hardlinked files (multiple directory links) are rejected for safety.".into());
    }
    if (attributes & 0x0400) != 0 {
        return Err("Reparse points / symlinks are rejected for safety.".into());
    }
    if (attributes & 0x0010) != 0 {
        return Err("Expected a regular file, not a directory.".into());
    }
    Ok(())
}

pub(crate) fn path_strictly_inside_root(candidate: &Path, canonical_root: &Path) -> bool {
    let (Some(kc), Some(kr)) = (normalized_path_key(candidate), normalized_path_key(canonical_root)) else {
        return false;
    };
    kc.len() > kr.len() && kc[..kr.len()] == kr[..]
}

fn validate_local_disk_path_syntax(path: &Path, label: &str) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("{label} must be an absolute local disk path."));
    }
    #[cfg(windows)]
    let mut saw_disk = false;
    let mut saw_root = false;
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                #[cfg(windows)]
                {
                    if !matches!(p.kind(), std::path::Prefix::Disk(_)) {
                        return Err(format!("{label} must be a local disk path (UNC/device paths are rejected)."));
                    }
                    saw_disk = true;
                }
                let _ = p;
            }
            Component::RootDir => {
                #[cfg(windows)]
                if !saw_disk {
                    return Err(format!("{label} must specify a local drive letter."));
                }
                saw_root = true;
            }
            Component::CurDir | Component::ParentDir => {
                return Err(format!("{label} rejects '.' and '..' path traversal segments."));
            }
            Component::Normal(_) => {}
        }
    }
    if !saw_root {
        return Err(format!("{label} must be a full absolute path."));
    }
    #[cfg(windows)]
    if !saw_disk {
        return Err(format!("{label} must specify a local drive letter."));
    }
    Ok(())
}

pub(crate) fn canonical_local_disk_dir(path: &Path, label: &str) -> Result<PathBuf, String> {
    validate_local_disk_path_syntax(path, label)?;
    reject_reparse_or_file_chain(path, label)?;
    let canon_raw = std::fs::canonicalize(path)
        .map_err(|e| format!("{label} could not be resolved: {e}"))?;
    #[cfg(windows)]
    if let Some(s) = canon_raw.to_str() {
        if s.starts_with(r"\\?\UNC\") || s.starts_with(r"\\.\") {
            return Err(format!("{label} must reside on a local disk, not UNC or device namespace."));
        }
    }
    let canon = strip_windows_verbatim(canon_raw);
    validate_local_disk_path_syntax(&canon, label)?;
    let meta = std::fs::symlink_metadata(&canon)
        .map_err(|e| format!("{label} could not be inspected: {e}"))?;
    if is_reparse_metadata(&meta) || !meta.is_dir() {
        return Err(format!("{label} must be a real local directory."));
    }
    Ok(canon)
}

#[cfg(windows)]
pub(crate) fn inspect_opened_file_handle(file: &std::fs::File) -> Result<FileHandleIdentity, String> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Info {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_hi: u32,
        size_lo: u32,
        links: u32,
        index_hi: u32,
        index_lo: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut Info) -> i32;
        fn GetFinalPathNameByHandleW(
            handle: *mut std::ffi::c_void,
            buf: *mut u16,
            buf_len: u32,
            flags: u32,
        ) -> u32;
    }
    let handle = file.as_raw_handle();
    let mut result = std::mem::MaybeUninit::<Info>::uninit();
    let ok = unsafe { GetFileInformationByHandle(handle, result.as_mut_ptr()) };
    if ok == 0 {
        return Err("Could not verify opened file handle identity.".into());
    }
    let info = unsafe { result.assume_init() };
    validate_handle_info(info.attributes, info.links)?;

    let mut buf = vec![0u16; 1024];
    let len = unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
    if len == 0 {
        return Err("Could not resolve final path from opened file handle.".into());
    }
    if (len as usize) >= buf.len() {
        buf.resize((len as usize) + 1, 0);
        let len2 = unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
        if len2 == 0 || (len2 as usize) >= buf.len() {
            return Err("Final file handle path exceeded supported length.".into());
        }
        buf.truncate(len2 as usize);
    } else {
        buf.truncate(len as usize);
    }
    let raw_os = std::ffi::OsString::from_wide(&buf);
    let raw_str = raw_os
        .to_str()
        .ok_or_else(|| "Final file path is not valid UTF-8.".to_string())?;
    if raw_str.starts_with(r"\\?\UNC\") || raw_str.starts_with(r"\\.\") {
        return Err("UNC and device file paths are rejected for bundle import.".into());
    }
    let final_path = strip_windows_verbatim(PathBuf::from(raw_str));
    validate_local_disk_path_syntax(&final_path, "Opened file handle")?;
    let byte_len = ((info.size_hi as u64) << 32) | (info.size_lo as u64);
    Ok(FileHandleIdentity {
        volume: info.volume as u64,
        file_index_hi: info.index_hi as u64,
        file_index_lo: info.index_lo as u64,
        byte_len,
        final_path,
    })
}

#[cfg(unix)]
pub(crate) fn inspect_opened_file_handle(file: &std::fs::File) -> Result<FileHandleIdentity, String> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().map_err(|_| "Could not verify opened file handle metadata.")?;
    if !meta.is_file() {
        return Err("Expected a regular file.".into());
    }
    if meta.nlink() != 1 {
        return Err("Hardlinked files (multiple directory links) are rejected for safety.".into());
    }
    Ok(FileHandleIdentity {
        volume: meta.dev(),
        file_index_hi: 0,
        file_index_lo: meta.ino(),
        byte_len: meta.len(),
        final_path: PathBuf::new(),
    })
}

#[cfg(not(any(windows, unix)))]
pub(crate) fn inspect_opened_file_handle(_file: &std::fs::File) -> Result<FileHandleIdentity, String> {
    Err("Unsupported platform for handle-safe local file verification.".into())
}

pub(crate) fn read_handle_safe_regular_file(
    path: &Path,
    canonical_root: &Path,
    max_bytes: u64,
    remaining_budget: u64,
) -> Result<(Vec<u8>, FileHandleIdentity), String> {
    validate_local_disk_path_syntax(path, "Selected file")?;
    let parent = path
        .parent()
        .ok_or_else(|| "Selected file has no parent directory.".to_string())?;
    reject_reparse_or_file_chain(parent, "Selected file folder")?;
    let pre_meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("Could not inspect {}: {e}", path.display()))?;
    if is_reparse_metadata(&pre_meta) || !pre_meta.is_file() {
        return Err(format!("Selected entry must be a regular non-reparse file: {}", path.display()));
    }

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ (1) + FILE_FLAG_OPEN_REPARSE_POINT (0x00200000) for no-follow open.
        options.share_mode(1).custom_flags(0x00200000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(0x0002_0000); // O_NOFOLLOW fallback guard
    }
    let file = options
        .open(path)
        .map_err(|e| format!("Could not open {}: {e}", path.display()))?;

    let before = inspect_opened_file_handle(&file)?;
    #[cfg(windows)]
    if !path_strictly_inside_root(&before.final_path, canonical_root) {
        return Err(format!(
            "Selected file resolved outside allowed bundle root: {}",
            before.final_path.display()
        ));
    }
    let cap = max_bytes.min(remaining_budget);
    if before.byte_len == 0 {
        return Err(format!("File is empty: {}", path.display()));
    }
    if before.byte_len > max_bytes {
        return Err(format!("File exceeds per-file size limit ({max_bytes} B): {}", path.display()));
    }
    if before.byte_len > remaining_budget {
        return Err("Bundle media exceeds the aggregate input byte budget.".into());
    }

    let mut bytes = Vec::with_capacity(before.byte_len as usize);
    (&file)
        .take(cap.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;

    let after = inspect_opened_file_handle(&file)?;
    if after.volume != before.volume
        || after.file_index_hi != before.file_index_hi
        || after.file_index_lo != before.file_index_lo
        || after.byte_len != before.byte_len
        || after.byte_len != bytes.len() as u64
        || after.final_path != before.final_path
    {
        return Err("Selected file changed while being read; import aborted.".into());
    }
    #[cfg(windows)]
    if !path_strictly_inside_root(&after.final_path, canonical_root) {
        return Err("Selected file escaped allowed bundle root while being read.".into());
    }
    let post_meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("Could not re-inspect {}: {e}", path.display()))?;
    if is_reparse_metadata(&post_meta) || !post_meta.is_file() {
        return Err("Selected file path was swapped during read; import aborted.".into());
    }
    let _ = canonical_root;
    Ok((bytes, after))
}

fn ensure_single_link(file: &std::fs::File) -> Result<(), String> {
    let _ = inspect_opened_file_handle(file)?;
    Ok(())
}

fn read_selected_artwork(path:&Path,review_root:Option<&Path>)->Result<Vec<u8>,String>{
    validate_local_disk_path_syntax(path,"Selected artwork").map_err(|_|"Select a regular local image")?;
    #[cfg(not(windows))]
    {let _=review_root;return Err("Same-handle local artwork admission is currently supported on Windows only.".into());}
    #[cfg(windows)]
    {
        let root=canonical_local_disk_dir(review_root.unwrap_or(path.parent().ok_or("Missing artwork folder")?),"Artwork files directory")
            .map_err(|_|"Select an image in a regular local folder")?;
        if !path_strictly_inside_root(path,&root){return Err("Select artwork inside the permitted files directory.".into());}
        let cap=asset_library::MAX_ASSET_BYTES as u64;
        let (bytes,identity)=read_handle_safe_regular_file(path,&root,cap,cap)
            .map_err(|_|"Selected artwork failed local file identity, confinement or size checks")?;
        if normalized_path_key(path)!=normalized_path_key(&identity.final_path){
            return Err("Selected artwork path changed during reading.".into());
        }
        Ok(bytes)
    }
}
#[cfg(all(test,windows))]
fn read_review_artwork(path:&Path,root:&Path)->Result<Vec<u8>,String>{read_selected_artwork(path,Some(root))}

/// Native picker is the only authority for the source path. No frontend path
/// argument or persistent library state. Keep selected content in one bounded
/// ephemeral preview and discard any stale picker completion.
// Read exactly the selected local file using the existing no-follow,
// single-link, bounded same-handle reader. Review confinement is checked
// against the handle's final path, not a prior path lookup.
fn read_selected_longform(path:&Path,review_root:Option<&Path>)->Result<longform_preview::Prepared,String>{
    if !path.extension().and_then(|v|v.to_str()).is_some_and(|e|e.eq_ignore_ascii_case("epub")){
        return Err("Select an EPUB file".into());
    }
    validate_local_disk_path_syntax(path,"Selected EPUB").map_err(|_|"Select a regular local EPUB file")?;
    #[cfg(not(windows))]
    { let _=review_root; return Err("Same-handle local EPUB confinement is currently supported on Windows only".into()); }
    #[cfg(windows)]
    {
        let root=canonical_local_disk_dir(review_root.unwrap_or(path.parent().ok_or("Selected EPUB has no parent")?),"EPUB files directory")
            .map_err(|_|"Selected EPUB directory is not a regular local directory")?;
        if !path_strictly_inside_root(path,&root){return Err("Select an EPUB inside the permitted files directory".into());}
        let cap=longform_epub::ARCHIVE_MAX as u64;
        let (bytes,identity)=read_handle_safe_regular_file(path,&root,cap,cap)
            .map_err(|_|"Selected EPUB failed regular-file, identity, confinement or size checks")?;
        if normalized_path_key(path)!=normalized_path_key(&identity.final_path){
            return Err("Selected EPUB path changed during reading".into());
        }
        longform_preview::inspect_selected_bytes(bytes)
    }
}
#[tauri::command]
async fn open_longform_preview(
    app:tauri::AppHandle,window:tauri::Window,owner:String,
    preview:State<'_,longform_preview::PreviewStore>,layout:State<'_,RuntimeDataLayout>
)->Result<Option<longform_preview::PreviewHeader>,String>{
    let review_root=if layout.is_review_mode {
        Some(layout.dialog_files_dir.clone().ok_or("Review files directory unavailable")?)
    }else{None};
    let (permit,caller)=preview.begin(owner)?;
    let result=run_blocking(move||{
        let result=(||{
            let picked=file_dialog(&app,&window,review_root.as_deref())
                .set_title("Read local EPUB (no import)").add_filter("EPUB",&["epub"])
                .blocking_pick_file();
            let Some(picked)=picked else{return Ok(None);};
            let path=picked.into_path().map_err(|_|"Invalid EPUB location")?;
            read_selected_longform(&path,review_root.as_deref()).map(Some)
        })();
        permit.finish(result)
    }).await;
    caller.complete();
    result
}
#[tauri::command]
async fn list_longform_library(shelf:State<'_,longform_shelf::ShelfStore>)->Result<longform_shelf::ShelfListing,String>{
    let shelf=shelf.inner().clone();run_blocking(move||shelf.list()).await
}
#[tauri::command]
async fn add_longform_library(
    shelf:State<'_,longform_shelf::ShelfStore>,preview:State<'_,longform_preview::PreviewStore>,owner:String,session:String
)->Result<longform_shelf::AddResult,String>{
    let shelf=shelf.inner().clone();let preview=preview.inner().clone();
    run_blocking(move||{let bytes=preview.admission_bytes(&owner,&session)?;shelf.add(&bytes)}).await
}
#[tauri::command]
async fn open_longform_library(
    shelf:State<'_,longform_shelf::ShelfStore>,preview:State<'_,longform_preview::PreviewStore>,owner:String,id:String
)->Result<Option<longform_preview::PreviewHeader>,String>{
    let shelf=shelf.inner().clone();
    let (permit,caller)=preview.begin(owner)?;
    let result=run_blocking(move||permit.finish(shelf.reopen(&id).map(Some))).await;
    caller.complete();result
}
#[tauri::command]
fn longform_chapter(preview:State<'_,longform_preview::PreviewStore>,session:String,index:usize,start:usize)
    ->Result<longform_preview::ChapterChunk,String>{preview.chapter(&session,index,start)}
#[derive(serde::Serialize)]
struct LongformRasterResponse {
    data_uri:String,width:u32,height:u32,source_width:u32,source_height:u32,
    source_sha256:String,edition_sha256:String,
}
#[tauri::command]
async fn longform_art(preview:State<'_,longform_preview::PreviewStore>,session:String,chapter:usize,resource_id:usize)
    ->Result<LongformRasterResponse,String>{
    let preview=preview.inner().clone();
    run_blocking(move||{
        let r=preview.art(&session,chapter,resource_id)?;
        Ok(LongformRasterResponse{data_uri:format!("data:image/png;base64,{}",BASE64.encode(r.png)),width:r.width,height:r.height,
            source_width:r.source_width,source_height:r.source_height,source_sha256:r.source_sha256,edition_sha256:r.edition_sha256})
    }).await
}
#[tauri::command]
fn close_longform_preview(preview:State<'_,longform_preview::PreviewStore>,owner:String)->Result<(),String>{preview.close(&owner)}

#[tauri::command]
async fn list_review_artwork(catalog:State<'_,ReviewAssetCatalog>,profile:State<'_,LocalArtworkProfile>)->Result<Vec<asset_library::AssetRecord>,String>{
    let catalog=catalog.inner().clone(); let profile=profile.inner().clone();
    run_blocking(move||with_local_artwork(&catalog,&profile,asset_library::list_assets)).await
}
#[tauri::command]
async fn import_review_artwork(app:tauri::AppHandle,window:tauri::Window,catalog:State<'_,ReviewAssetCatalog>,profile:State<'_,LocalArtworkProfile>,layout:State<'_,RuntimeDataLayout>,role:String,label:String,metadata:String)->Result<Option<asset_library::AssetRecord>,String>{
    if profile.root.is_none(){return Err("Safe local artwork profile unavailable.".into());}
    let files=if layout.is_review_mode{Some(layout.dialog_files_dir.clone().ok_or("Review files directory unavailable")?)}else{None};
    let selected_dir=files.clone();
    let picked=run_blocking(move||Ok(file_dialog(&app,&window,selected_dir.as_deref()).set_title("Import real artwork").add_filter("PNG, JPEG, WebP",&["png","jpg","jpeg","webp"]).blocking_pick_file())).await?;
    let Some(picked)=picked else{return Ok(None)};
    let path=picked.into_path().map_err(|_|"Invalid artwork location")?;
    let catalog=catalog.inner().clone(); let profile=profile.inner().clone();
    run_blocking(move||{
        let bytes=read_selected_artwork(&path,files.as_deref())?;
        with_local_artwork(&catalog,&profile,|conn|asset_library::import_asset(conn,&role,&label,&metadata,&bytes)).map(Some)
    }).await
}
#[tauri::command]
async fn thumbnail_review_artwork(catalog:State<'_,ReviewAssetCatalog>,profile:State<'_,LocalArtworkProfile>,id:String)->Result<String,String>{
    let catalog=catalog.inner().clone();let profile=profile.inner().clone();
    run_blocking(move||with_local_artwork(&catalog,&profile,|conn|asset_library::thumbnail_bytes(conn,&id).map(|bytes|format!("data:image/png;base64,{}",BASE64.encode(bytes))))).await
}
#[tauri::command]
async fn thumbnail_attached_reference(db:State<'_,Database>,profile:State<'_,LocalArtworkProfile>,book_id:String,asset_id:String)->Result<String,String>{
    if profile.root.is_none(){return Err("Safe local artwork profile unavailable.".into());}
    let db=db.inner().clone();
    run_blocking(move||{
        let bytes=db.read_reference_snapshot(&book_id,&asset_id)?;
        let (png,_,_)=asset_library::decode_thumbnail_png(&bytes)?;
        Ok(format!("data:image/png;base64,{}",BASE64.encode(png)))
    }).await
}
#[tauri::command]
async fn edit_review_artwork(catalog:State<'_,ReviewAssetCatalog>,profile:State<'_,LocalArtworkProfile>,id:String,label:String,metadata:String)->Result<asset_library::AssetRecord,String>{
    let catalog=catalog.inner().clone();let profile=profile.inner().clone();
    run_blocking(move||with_local_artwork(&catalog,&profile,|conn|asset_library::edit_asset(conn,&id,Some(&label),Some(&metadata)))).await
}

#[tauri::command]
async fn review_artwork_target(
    db:State<'_,Database>, profile:State<'_,LocalArtworkProfile>, dirty:State<'_,DirtyFlag>,
    book_id:String, page_id:Option<String>,
)->Result<db::ArtworkTarget,String>{
    if profile.root.is_none() || dirty.0.load(Ordering::SeqCst){return Err("Save or cancel edits before selecting an artwork target in your local library.".into());}
    let db=db.inner().clone();
    run_blocking(move||db.review_artwork_target(&book_id,page_id.as_deref())).await
}

#[tauri::command]
async fn assign_gallery_artwork(
    db:State<'_,Database>, catalog:State<'_,ReviewAssetCatalog>,profile:State<'_,LocalArtworkProfile>,
    dirty:State<'_,DirtyFlag>, asset_id:String, expected:db::ArtworkTarget, replace:bool,
)->Result<db::ArtworkTarget,String>{
    if profile.root.is_none() || dirty.0.load(Ordering::SeqCst){return Err("Save or cancel changes before assigning artwork in your local library.".into());}
    let db=db.inner().clone();let catalog=catalog.inner().clone();let profile=profile.inner().clone();let dirty=dirty.0.clone();
    run_blocking(move||{
        let (record,bytes)=with_local_artwork(&catalog,&profile,|conn|{
            let record=asset_library::get_asset(conn,&asset_id)?;
            let bytes=asset_library::preview_bytes(conn,&asset_id,asset_library::MAX_ASSET_BYTES)?;
            Ok((record,bytes))
        })?;
        if dirty.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes first.".into());}
        db.assign_review_artwork(&expected,replace,&record,&bytes)
    }).await
}

#[tauri::command]
async fn review_scene_reference_board(
    db:State<'_,Database>,profile:State<'_,LocalArtworkProfile>,dirty:State<'_,DirtyFlag>,
    book_id:String,page_id:Option<String>,
)->Result<db::SceneReferenceBoard,String>{
    if profile.root.is_none() || dirty.0.load(Ordering::SeqCst){return Err("Scene references require a saved local book target.".into());}
    let db=db.inner().clone();
    run_blocking(move||db.review_scene_reference_board(&book_id,page_id.as_deref())).await
}
#[tauri::command]
async fn save_scene_reference(
    db:State<'_,Database>,profile:State<'_,LocalArtworkProfile>,catalog:State<'_,ReviewAssetCatalog>,dirty:State<'_,DirtyFlag>,
    expected:db::SceneReferenceBoard,asset_id:String,replace:bool,
)->Result<db::SceneReferenceBoard,String>{
    if profile.root.is_none() || dirty.0.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes before attaching a reference.".into());}
    let db=db.inner().clone();let profile=profile.inner().clone();let catalog=catalog.inner().clone();let dirty=dirty.0.clone();
    run_blocking(move||{
        let (record,bytes)=with_local_artwork(&catalog,&profile,|conn|{
            let record=asset_library::get_asset(conn,&asset_id)?;
            if !db::SCENE_REFERENCE_ROLES.contains(&record.role.as_str()){return Err("Choose a valid reference asset role.".into());}
            let bytes=asset_library::preview_bytes(conn,&asset_id,asset_library::MAX_ASSET_BYTES)?;
            Ok((record,bytes))
        })?;
        if dirty.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes first.".into());}
        db.save_review_scene_reference(&expected,&record,&bytes,replace)
    }).await
}
#[tauri::command]
async fn remove_scene_reference(
    db:State<'_,Database>,profile:State<'_,LocalArtworkProfile>,dirty:State<'_,DirtyFlag>,
    expected:db::SceneReferenceBoard,role:String,confirm:bool,
)->Result<db::SceneReferenceBoard,String>{
    if profile.root.is_none() || dirty.0.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes before removing a reference.".into());}
    let db=db.inner().clone();let dirty=dirty.0.clone();
    run_blocking(move||{
        if dirty.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes first.".into());}
        db.remove_review_scene_reference(&expected,&role,confirm)
    }).await
}

#[tauri::command]
fn set_dirty_state(dirty: State<'_, DirtyFlag>, is_dirty: bool) {
    dirty.0.store(is_dirty, Ordering::SeqCst);
}

#[tauri::command]
fn confirm_close(window: tauri::Window, dirty: State<'_, DirtyFlag>) -> Result<(), String> {
    dirty.0.store(false, Ordering::SeqCst);
    window
        .destroy()
        .map_err(|e| format!("Could not close window: {e}"))
}

#[tauri::command]
async fn list_books(state: State<'_, Database>) -> Result<Vec<Book>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.list_books()).await
}

#[tauri::command]
async fn get_book(state: State<'_, Database>, id: String) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.get_book(&id)).await
}

#[tauri::command]
async fn create_book(
    state: State<'_, Database>,
    input: NewBookInput,
) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.create_book(&input)).await
}

#[tauri::command]
async fn delete_book(state: State<'_, Database>, id: String) -> Result<(), String> {
    let db = state.inner().clone();
    run_blocking(move || db.delete_book(&id)).await
}

#[tauri::command]
async fn update_book(state: State<'_, Database>, input: UpdateBookInput) -> Result<Book, String> {
    let db = state.inner().clone();
    run_blocking(move || db.update_book(&input)).await
}

#[tauri::command]
async fn create_private_edition(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    input: db::CreatePrivateEditionInput,
) -> Result<db::CreatePrivateEditionResult, String> {
    if input.art_profile.is_some() {
        require_review_mode(&layout, "Private character & visual theme profile")?;
    }
    let db = state.inner().clone();
    run_blocking(move || db.create_private_edition(&input)).await
}
#[tauri::command]
async fn get_private_edition_readiness(state: State<'_,Database>, id:String) -> Result<Option<Vec<db::PrivateEditionSceneReadiness>>,String>{
    let db=state.inner().clone();
    run_blocking(move || {
        if db.get_private_edition_meta(&id)?.is_none(){return Ok(None);}
        db.list_private_edition_scene_readiness(&id).map(Some)
    }).await
}

#[tauri::command]
async fn pick_cover_image(


    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Option<Book>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Choose Book Cover Image")
            .add_filter("Images (PNG, JPG, WebP)", &["png", "jpg", "jpeg", "webp"])
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected image location: {e}"))?;
    let db = state.inner().clone();
    let updated = run_blocking(move || db.set_cover_image(&id, &path)).await?;
    Ok(Some(updated))
}

#[tauri::command]
async fn remove_cover_image(state: State<'_, Database>, id: String) -> Result<Book, String> {
    let db = state.inner().clone();
    run_blocking(move || db.remove_cover_image(&id)).await
}

#[tauri::command]
async fn read_cover_image(
    state: State<'_, Database>,
    id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.read_cover_image_data_uri(&id)).await
}

#[tauri::command]
async fn save_page(state: State<'_, Database>, input: SavePageInput) -> Result<Page, String> {
    let db = state.inner().clone();
    run_blocking(move || db.save_page(&input)).await
}

#[tauri::command]
async fn pick_page_image(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    page_id: String,
) -> Result<Option<Page>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Choose Page Illustration")
            .add_filter("Images (PNG, JPG, WebP)", &["png", "jpg", "jpeg", "webp"])
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected image location: {e}"))?;
    let db = state.inner().clone();
    let updated = run_blocking(move || db.set_page_image(&id, &page_id, &path)).await?;
    Ok(Some(updated))
}

#[tauri::command]
async fn remove_page_image(
    state: State<'_, Database>,
    id: String,
    page_id: String,
) -> Result<Page, String> {
    let db = state.inner().clone();
    run_blocking(move || db.remove_page_image(&id, &page_id)).await
}

#[tauri::command]
async fn read_page_image(
    state: State<'_, Database>,
    id: String,
    page_id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.read_page_image_data_uri(&id, &page_id)).await
}

#[tauri::command]
async fn pick_page_audio(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    page_id: String,
) -> Result<Option<Page>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Choose Page Narration Audio")
            .add_filter(
                "Audio (WAV, MP3, OGG, M4A, WebM)",
                &["wav", "mp3", "ogg", "m4a", "webm"],
            )
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected audio location: {e}"))?;
    let db = state.inner().clone();
    let is_review_mode = layout.is_review_mode;
    let updated = run_blocking(move || {
        db.set_page_audio_in_mode(&id, &page_id, &path, is_review_mode)
    })
    .await?;
    Ok(Some(updated))
}

#[tauri::command]
async fn save_page_audio_bytes(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    page_id: String,
    audio_base64: String,
) -> Result<Page, String> {
    let db = state.inner().clone();
    let is_review_mode = layout.is_review_mode;
    run_blocking(move || {
        let bytes = BASE64
            .decode(audio_base64.trim())
            .map_err(|_| "Could not decode recorded audio data.".to_string())?;
        db.set_page_audio_bytes_in_mode(&id, &page_id, &bytes, is_review_mode)
    })
    .await
}

#[tauri::command]
async fn remove_page_audio(
    state: State<'_, Database>,
    id: String,
    page_id: String,
) -> Result<Page, String> {
    let db = state.inner().clone();
    run_blocking(move || db.remove_page_audio(&id, &page_id)).await
}

#[tauri::command]
async fn read_page_audio(
    state: State<'_, Database>,
    id: String,
    page_id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.read_page_audio_data_uri(&id, &page_id)).await
}

#[tauri::command]
async fn list_offline_voices() -> Result<Vec<tts::OfflineVoice>, String> {
    run_blocking(tts::list_offline_voices).await
}

#[tauri::command]
async fn preview_offline_voice(
    layout: State<'_, RuntimeDataLayout>,
    voice: Option<String>,
    rate: Option<i32>,
) -> Result<String, String> {
    let scratch_dir = layout.cache_dir.clone();
    let rate_val = rate.unwrap_or(0);
    run_blocking(move || {
        tts::synthesize_preview_data_uri(voice.as_deref(), rate_val, scratch_dir.as_deref())
    })
    .await
}

// No global/temp cache fallback: every cache belongs to the actual opened local profile.
#[derive(Clone)]
struct NarrationCacheState {
    profile: Option<PathBuf>,
    generation: kokoro_cache::PrefetchCancelState,
    gate: Arc<Mutex<()>>, // serializes begin/cancel/clear/storage commit
    synth: Arc<Mutex<()>>, // one local inference at a time
}
impl NarrationCacheState {
    fn new(profile: Option<PathBuf>) -> Self {
        Self { profile, generation: Default::default(), gate: Default::default(), synth: Default::default() }
    }
    fn open(&self) -> Result<kokoro_cache::KokoroCache, String> {
        kokoro_cache::KokoroCache::open(kokoro_cache::resolve_cache_root(self.profile.as_deref())?)
    }
    fn cancelled(&self, token: Option<u64>) -> bool { token.is_some_and(|t| self.generation.is_cancelled(t)) }
    fn begin(&self) -> Result<u64,String> {
        let _guard=self.gate.lock().map_err(|_| "Narration cache unavailable")?;
        Ok(self.generation.begin_job())
    }
    fn cancel(&self) -> Result<u64,String> {
        let _guard=self.gate.lock().map_err(|_| "Narration cache unavailable")?;
        Ok(self.generation.cancel())
    }
    fn clear(&self)->Result<u64,String>{
        let _gate=self.gate.lock().map_err(|_| "Narration cache unavailable")?;
        self.generation.cancel();
        self.open()?.clear()
    }
}

struct NarrationWorkDir(PathBuf);
impl NarrationWorkDir {
    fn new(profile: &Path) -> Result<Self,String> {
        let root = canonical_local_disk_dir(profile,"Local narration profile")?;
        let dir=root.join(format!(".kokoro-work-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).map_err(|_|"Could not create private narration work folder")?;
        Ok(Self(canonical_local_disk_dir(&dir,"Narration work folder")?))
    }
}
impl Drop for NarrationWorkDir {
    fn drop(&mut self) {
        // Only our own disposable, freshly created work folder; never recurse or
        // touch book assets, and do not follow symlinks/junctions.
        if canonical_local_disk_dir(&self.0,"Narration work folder").ok().as_ref()!=Some(&self.0){return;}
        if let Ok(entries)=std::fs::read_dir(&self.0){
            for entry in entries.flatten(){if let Ok(meta)=std::fs::symlink_metadata(entry.path()){
                if meta.is_file() && !is_reparse_metadata(&meta){let _=std::fs::remove_file(entry.path());}
            }}
        }
        let _=std::fs::remove_dir(&self.0);
    }
}
struct LocalPreparedAudio { bytes:Vec<u8>, timings:String, timing_mode:String, key:String, cache_hit:bool }
fn normalized_narration_voice(voice:Option<&str>)->Result<String,String>{
    let voice=voice.map(str::trim).filter(|v|!v.is_empty()).unwrap_or(tts::DEFAULT_KOKORO_VOICE);
    tts::validate_kokoro_voice_id(voice)?;
    Ok(voice.to_string())
}
fn narration_scope(db:&Database,id:&str)->Result<String,String>{
    Ok((if db.get_private_edition_meta(id)?.is_some() || db.get_offline_pack_receipt(id)?.is_some(){
        kokoro_cache::EDITION_SCOPE_PRIVATE
    }else{kokoro_cache::EDITION_SCOPE_LOCAL}).to_string())
}
fn checked_cache_timing(raw:&str, spoken:&str, wav:&[u8], voice:&str)->Option<String>{
    let parsed:serde_json::Value=serde_json::from_str(raw).ok()?;
    match parsed.get("mode")?.as_str()? {
        kokoro_cache::TIMING_MODE_UNAVAILABLE => Some(kokoro_cache::unavailable_timings_json("Verified timing unavailable")),
        kokoro_cache::TIMING_MODE_EXACT | kokoro_cache::TIMING_MODE_MEASURED_SEGMENTS =>
            tts::validate_narration_timings_json(raw,spoken,wav,voice),
        _=>None,
    }
}
fn next_narration_page(book:&BookWithPages,current:&str)->Option<Page>{
    let at=book.pages.iter().find(|p|p.id==current)?.position;
    book.pages.iter().filter(|p|p.position>at).min_by_key(|p|p.position).cloned()
}
// A prefetch only prepares bytes; actual book audio is attached exclusively by
// Generate voice's original compare-and-swap transaction. Clearing cache cannot
// invalidate active playback, which uses the separately stored page audio.
fn prepare_local_cached_audio<F>(cache:&NarrationCacheState, db:&Database, id:&str, page:&Page,
    voice:&str, rate:i32, token:Option<u64>, still_current:F)->Result<Option<LocalPreparedAudio>,String>
where F:Fn()->Result<bool,String>{
    let _synth=cache.synth.lock().map_err(|_|"Narration inference unavailable")?;
    let cache_generation=cache.generation.current_generation();
    if cache.cancelled(token){return Ok(None);}
    if !still_current()?{return Ok(None);}
    let spoken=tts::story_to_spoken_text(&page.text);
    if spoken.trim().is_empty(){return Err("This page has no story text to narrate.".into());}
    let identity=tts::validated_cache_identity()?;
    let input=kokoro_cache::KokoroCacheKeyInput{
        schema_version:kokoro_cache::CACHE_SCHEMA_VERSION,
        rendered_text_sha256:kokoro_cache::sha256_hex(spoken.as_bytes()),
        edition_scope:narration_scope(db,id)?,book_id:id.to_string(),page_id:page.id.clone(),
        model_sha256:identity.model_sha256.clone(),runtime_sha256:identity.runtime_sha256.clone(),
        quantization:(if identity.supports_duration_outputs{"fp32"}else{"int8"}).to_string(),
        voice:voice.to_string(),speed_str:kokoro_cache::format_speed(tts::kokoro_rate_to_speed(rate)),
        segment_mode:!identity.supports_duration_outputs,sample_rate:kokoro_cache::CACHE_SAMPLE_RATE,
    };
    {
        let _gate=cache.gate.lock().map_err(|_|"Narration cache unavailable")?;
        if cache.cancelled(token){return Ok(None);}
        let lookup=(||->Result<Option<LocalPreparedAudio>,String>{
            let store=cache.open()?;
            if let Some(hit)=store.get(&input)? {
                if let Some(timings)=checked_cache_timing(&hit.timings_json,&spoken,&hit.wav_bytes,voice){
                    if !still_current()?{return Ok(None);}
                    return Ok(Some(LocalPreparedAudio{bytes:hit.wav_bytes,timings,timing_mode:hit.timing_mode,key:hit.cache_key,cache_hit:true}));
                }
                store.discard(&input)?;
            }
            Ok(None)
        })();
        match lookup { Ok(Some(hit))=>return Ok(Some(hit)), Ok(None)=>{}, Err(e) if token.is_some()=>return Err(e), Err(_)=>{} }

    }
    if cache.cancelled(token)||!still_current()?{return Ok(None);}
    let work=NarrationWorkDir::new(cache.profile.as_deref().ok_or("No verified local profile")?)?;
    let path=work.0.join("narration.wav");
    let raw=tts::synthesize_exact_cache_identity(&page.text,voice,rate,&path,&work.0,&identity)?;
    let (bytes,_)=read_handle_safe_regular_file(&path,&work.0,15*1024*1024,15*1024*1024)?;
    kokoro_cache::validate_pcm16_mono_24khz_wav(&bytes)?;
    let timings=raw.as_deref().and_then(|v|checked_cache_timing(v,&spoken,&bytes,voice))
        .unwrap_or_else(||kokoro_cache::unavailable_timings_json("Verified timing unavailable"));
    let _gate=cache.gate.lock().map_err(|_|"Narration cache unavailable")?;
    if cache.cancelled(token)||!still_current()?{return Ok(None);}
    if narration_scope(db,id)?!=input.edition_scope{return Ok(None);}
    // An explicit Generate may finish while cache clear/cancel occurs; attach its
    // validated audio normally, but never repopulate a cleared cache from old work.
    let saved=if token.is_none() && cache.generation.is_cancelled(cache_generation){None}else{
        match cache.open().and_then(|store|store.put(&input,&bytes,timings.as_bytes())){
            Ok(saved)=>Some(saved),Err(e) if token.is_some()=>return Err(e),Err(_)=>None,
        }
    };
    let (key,timing_mode)=match saved{
        Some(s)=>(s.cache_key,s.timing_mode),
        None=>(kokoro_cache::compute_cache_key(&input)?,kokoro_cache::validate_timings_payload(timings.as_bytes(),&input.rendered_text_sha256,&kokoro_cache::sha256_hex(&bytes))?),
    };
    Ok(Some(LocalPreparedAudio{bytes,timings,timing_mode,key,cache_hit:false}))

}

#[tauri::command]
async fn prepare_next_page_narration(state:State<'_,Database>, cache:State<'_,NarrationCacheState>,
    dirty:State<'_,DirtyFlag>, id:String,current_page_id:String,voice:Option<String>,rate:Option<i32>)
    ->Result<kokoro_cache::KokoroPrepareResult,String>{
    let db=state.inner().clone();let cache=cache.inner().clone();let dirty=dirty.0.clone();
    let token=cache.begin()?;
    run_blocking(move||{
        let started=std::time::Instant::now();
        let report=|status:&str,page:Option<&Page>,audio:Option<&LocalPreparedAudio>,reason:Option<&str>|kokoro_cache::KokoroPrepareResult{
            status:status.to_string(),book_id:id.clone(),page_id:page.map(|p|p.id.clone()),cache_key:audio.map(|a|a.key.clone()),
            elapsed_ms:started.elapsed().as_millis().min(u64::MAX as u128) as u64,
            timing_mode:audio.map(|a|a.timing_mode.clone()),cache_hit:audio.is_some_and(|a|a.cache_hit),reason:reason.map(str::to_string)};
        if cache.cancelled(Some(token)){return Ok(report("cancelled",None,None,Some("superseded")));}
        if dirty.load(Ordering::SeqCst){return Ok(report("skipped",None,None,Some("save page edits first")));}
        let book=db.get_book(&id)?;
        if book.book.is_sample{return Ok(report("skipped",None,None,Some("sample is read-only")));}
        let Some(page)=next_narration_page(&book,&current_page_id) else{return Ok(report("skipped",None,None,Some("no next page")))};
        // Any existing page audio, including imported, Maya or stale audio, is
        // never overwritten or unnecessarily regenerated by speculative preparation.
        if page.audio_file.is_some()||publication::blank(&page.text){return Ok(report("skipped",Some(&page),None,Some("existing narration or empty page")));}
        let voice=normalized_narration_voice(voice.as_deref())?;let rate=rate.unwrap_or(0).clamp(-4,4);
        let same=||->Result<bool,String>{
            if dirty.load(Ordering::SeqCst){return Ok(false);}
            let book=db.get_book(&id)?;
            Ok(!book.book.is_sample && next_narration_page(&book,&current_page_id).is_some_and(|p|p.id==page.id&&p.text==page.text&&p.audio_file.is_none()))
        };
        let Some(audio)=prepare_local_cached_audio(&cache,&db,&id,&page,&voice,rate,Some(token),same)? else{
            return Ok(report("cancelled",Some(&page),None,Some("superseded or page changed")));
        };
        Ok(report(if audio.cache_hit{"hit"}else{"ready"},Some(&page),Some(&audio),None))
    }).await
}

#[tauri::command]
fn cancel_narration_prefetch(cache:State<'_,NarrationCacheState>)->Result<u64,String>{cache.cancel()}
#[tauri::command]
async fn get_kokoro_cache_stats(cache:State<'_,NarrationCacheState>)->Result<kokoro_cache::KokoroCacheStats,String>{
    let cache=cache.inner().clone();run_blocking(move||{let _gate=cache.gate.lock().map_err(|_|"Narration cache unavailable")?;cache.open()?.stats()}).await
}
#[tauri::command]
async fn clear_kokoro_cache(cache:State<'_,NarrationCacheState>)->Result<u64,String>{
    let cache=cache.inner().clone();run_blocking(move||cache.clear()).await
}

#[tauri::command]
async fn generate_page_tts(state:State<'_,Database>,cache:State<'_,NarrationCacheState>,dirty:State<'_,DirtyFlag>,
    id:String,page_id:String,voice:Option<String>,rate:Option<i32>)->Result<Page,String>{
    if dirty.0.load(Ordering::SeqCst){return Err("Save or discard unsaved page edits before generating narration.".into());}
    let db=state.inner().clone();let cache=cache.inner().clone();let dirty_flag=dirty.0.clone();
    run_blocking(move||{
        let book=db.get_book(&id)?;if book.book.is_sample{return Err("The sample book is read-only.".into());}
        let page=book.pages.iter().find(|p|p.id==page_id).ok_or("Page not found.")?;
        if publication::blank(&page.text){return Err("This page is empty. Save story text before generating narration.".into());}
        let voice=normalized_narration_voice(voice.as_deref())?;let rate=rate.unwrap_or(0).clamp(-4,4);
        let expected_text_sha256=studio::sha256_hex(page.text.as_bytes());
        let prior=page.audio_file.as_deref();
        let same=||->Result<bool,String>{
            if dirty_flag.load(Ordering::SeqCst){return Ok(false);}
            let now=db.get_book(&id)?;
            Ok(now.pages.iter().any(|p|p.id==page_id&&p.text==page.text&&p.audio_file.as_deref()==prior))
        };
        let audio=prepare_local_cached_audio(&cache,&db,&id,page,&voice,rate,None,same)?
            .ok_or("Page text or audio changed while narration was being prepared. Existing audio was kept.")?;
        if dirty_flag.load(Ordering::SeqCst){return Err("Unsaved edits were detected before saving narration. Existing audio was kept.".into());}
        let timings=if audio.timing_mode==kokoro_cache::TIMING_MODE_UNAVAILABLE{""}else{&audio.timings};
        let meta=Some(db::NarrationMetaWrite{source_kind:"kokoro-offline-tts",voice_name:&voice,speech_rate:rate,timings_json:timings});
        db.attach_page_audio_bytes_cas(&id,&page_id,&audio.bytes,&expected_text_sha256,prior,meta)
    }).await
}

#[tauri::command]
async fn get_studio_config(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<studio::IllustrationSettings, String> {
    require_review_mode(&layout, "Art Direction & Studio settings")?;
    let db = state.inner().clone();
    run_blocking(move || db.get_studio_config(&id)).await
}

#[tauri::command]
async fn save_studio_config(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    input: studio::SaveIllustrationSettingsInput,
) -> Result<studio::IllustrationSettings, String> {
    require_review_mode(&layout, "Art Direction & Studio settings")?;
    let db = state.inner().clone();
    run_blocking(move || db.save_studio_config(&input)).await
}

#[tauri::command]
async fn list_scene_prompts(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Vec<studio::ScenePromptNote>, String> {
    require_review_mode(&layout, "Scene prompt notes")?;
    let db = state.inner().clone();
    run_blocking(move || db.list_scene_prompts(&id)).await
}

#[tauri::command]
async fn save_scene_prompt(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    page_id: Option<String>,
    prompt_text: String,
) -> Result<studio::ScenePromptNote, String> {
    require_review_mode(&layout, "Scene prompt notes")?;
    let db = state.inner().clone();
    run_blocking(move || db.save_scene_prompt(&id, page_id.as_deref(), &prompt_text)).await
}

#[tauri::command]
async fn estimate_illustration_job(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    target_count: usize,
) -> Result<studio::IllustrationEstimate, String> {
    require_review_mode(&layout, "Illustration provider estimates")?;
    let db = state.inner().clone();
    run_blocking(move || {
        let count = target_count.clamp(1, 64);
        let cfg = db.get_studio_config(&id)?;
        if !cfg.enabled || cfg.provider == studio::PROVIDER_DISABLED {
            return Err("Enable an optional illustration provider in Art Direction & Provider Settings first.".into());
        }
        let adapter = studio::provider_for(&cfg.provider)?;
        Ok(adapter.estimate(&cfg.model, count))
    })
    .await
}

#[tauri::command]
async fn list_narration_status(
    state: State<'_, Database>,
    id: String,
) -> Result<Vec<db::PageNarrationStatus>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.list_page_narration_status(&id)).await
}

#[tauri::command]
async fn add_page(state: State<'_, Database>, id: String) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.add_page(&id)).await
}

#[tauri::command]
async fn delete_page(
    state: State<'_, Database>,
    id: String,
    page_id: String,
) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.delete_page(&id, &page_id)).await
}

#[tauri::command]
async fn reorder_page(
    state: State<'_, Database>,
    id: String,
    page_id: String,
    direction: String,
) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.reorder_page(&id, &page_id, &direction)).await
}

#[tauri::command]
async fn move_page(
    state: State<'_, Database>,
    id: String,
    page_id: String,
    target_position: i64,
) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.move_page(&id, &page_id, target_position)).await
}

#[tauri::command]
async fn pick_manuscript_text(
    app: tauri::AppHandle,
    window: tauri::Window,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<Option<String>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Choose Manuscript File")
            .add_filter("Plain Text / Markdown (.txt, .md)", &["txt", "md"])
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected manuscript location: {e}"))?;
    let text = run_blocking(move || {
        let file = std::fs::File::open(&path)
            .map_err(|e| format!("Could not open manuscript file: {e}"))?;
        let mut bytes = Vec::new();
        file.take(MAX_MANUSCRIPT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Could not read manuscript file: {e}"))?;
        if bytes.len() as u64 > MAX_MANUSCRIPT_BYTES {
            return Err("Manuscript file exceeds the 1 MiB text limit.".into());
        }
        let s = String::from_utf8(bytes)
            .map_err(|_| "Manuscript file must be UTF-8 plain text or Markdown.".to_string())?;
        Ok(s.strip_prefix('\u{feff}').unwrap_or(&s).to_string())
    })
    .await?;
    Ok(Some(text))
}

#[tauri::command]
async fn apply_manuscript_pages(
    state: State<'_, Database>,
    id: String,
    pages: Vec<String>,
) -> Result<BookWithPages, String> {
    let db = state.inner().clone();
    run_blocking(move || db.apply_manuscript_pages(&id, &pages)).await
}

#[tauri::command]
async fn get_reader_state(
    state: State<'_, Database>,
    id: String,
) -> Result<Vec<ReaderPageState>, String> {
    let db = state.inner().clone();
    run_blocking(move || db.list_reader_state(&id)).await
}

#[tauri::command]
async fn save_reader_state(
    state: State<'_, Database>,
    id: String,
    page_key: String,
    note_text: String,
    ink_json: String,
) -> Result<ReaderPageState, String> {
    let db = state.inner().clone();
    run_blocking(move || db.save_reader_state(&id, &page_key, &note_text, &ink_json)).await
}

#[tauri::command]
fn clear_art_tray(tray: State<'_, ArtTray>, id: String) -> Result<(), String> {
    let mut map = tray
        .0
        .lock()
        .map_err(|_| "Could not access artwork tray.".to_string())?;
    map.retain(|_, entry| entry.book_id != id);
    Ok(())
}

#[tauri::command]
async fn pick_art_batch(
    app: tauri::AppHandle,
    window: tauri::Window,
    tray: State<'_, ArtTray>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Vec<ArtTrayItem>, String> {
    if id.trim().is_empty() {
        return Err("Open a book before selecting artwork.".into());
    }
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Choose Page & Cover Artwork")
            .add_filter("Images (PNG, JPG, WebP)", &["png", "jpg", "jpeg", "webp"])
            .blocking_pick_files())
    })
    .await?;

    let Some(file_paths) = selected else {
        return Ok(Vec::new());
    };
    if file_paths.len() > MAX_ART_BATCH {
        return Err(format!("Select {MAX_ART_BATCH} images or fewer at a time."));
    }
    let mut paths = Vec::with_capacity(file_paths.len());
    for fp in file_paths {
        paths.push(
            fp.into_path()
                .map_err(|e| format!("Could not open selected image location: {e}"))?,
        );
    }

    let tray_state = tray.inner().clone();
    run_blocking(move || {
        let mut items = Vec::with_capacity(paths.len());
        let mut staged: Vec<(String, PathBuf)> = Vec::with_capacity(paths.len());
        for path in paths {
            let (bytes, ext) = db::read_validated_image_file(&path)?;
            let mime = db::mime_for_ext(ext)
                .ok_or_else(|| "Unsupported image format.".to_string())?;
            let tray_id = uuid::Uuid::new_v4().to_string();
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("artwork")
                .to_string();
            let preview_data_uri = format!("data:{mime};base64,{}", BASE64.encode(&bytes));
            staged.push((tray_id.clone(), path));
            items.push(ArtTrayItem {
                tray_id,
                name,
                preview_data_uri,
            });
        }
        let mut map = tray_state
            .0
            .lock()
            .map_err(|_| "Could not access artwork tray.".to_string())?;
        if map.len() + staged.len() > MAX_ART_TRAY_ITEMS {
            return Err(format!(
                "Art tray is full ({MAX_ART_TRAY_ITEMS} items). Close and reopen Import Story & Art to clear it."
            ));
        }
        for (tid, path) in staged {
            map.insert(
                tid,
                ArtTrayEntry {
                    book_id: id.clone(),
                    path,
                },
            );
        }
        Ok(items)
    })
    .await
}

#[tauri::command]
async fn assign_art_from_tray(
    state: State<'_, Database>,
    tray: State<'_, ArtTray>,
    id: String,
    tray_id: String,
    page_id: Option<String>,
) -> Result<BookWithPages, String> {
    let path = {
        let map = tray
            .0
            .lock()
            .map_err(|_| "Could not access artwork tray.".to_string())?;
        let entry = map
            .get(&tray_id)
            .ok_or_else(|| "Artwork item expired. Pick the image file again.".to_string())?;
        if entry.book_id != id {
            return Err("Artwork item belongs to a different book.".into());
        }
        entry.path.clone()
    };
    let db = state.inner().clone();
    run_blocking(move || {
        match page_id {
            None => {
                let _ = db.set_cover_image(&id, &path)?;
            }
            Some(pid) => {
                let _ = db.set_page_image(&id, &pid, &path)?;
            }
        }
        db.get_book(&id)
    })
    .await
}

#[tauri::command]
async fn export_publication(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    let book = run_blocking(move || {
        db.require_portable_export_allowed(&id)?;
        let book = db.get_book(&id)?;
        let _ = publication::from_book(&book)?;
        Ok(book)
    })
    .await?;

    let default_name = format!("{}.json", sanitize_filename(&book.book.title));
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Export Pagemaster Backup (JSON)")
            .set_file_name(&default_name)
            .add_filter("Pagemaster Backup (JSON)", &["json"])
            .blocking_save_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not use the selected file location: {e}"))?;
    let display = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book.json")
        .to_string();
    let db_for_export = state.inner().clone();
    run_blocking(move || export_book_publication_to_path(&db_for_export, &book, &path)).await?;
    Ok(Some(display))
}

#[tauri::command]
async fn export_epub(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    let book = run_blocking(move || {
        db.require_portable_export_allowed(&id)?;
        let book = db.get_book(&id)?;
        let _ = publication::from_book(&book)?;
        Ok(book)
    })
    .await?;

    let default_name = format!("{}.epub", sanitize_filename(&book.book.title));
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Export EPUB eBook")
            .set_file_name(&default_name)
            .add_filter("EPUB eBook", &["epub"])
            .blocking_save_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not use the selected file location: {e}"))?;
    let display = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book.epub")
        .to_string();
    let db_for_export = state.inner().clone();
    run_blocking(move || export_epub::save_epub_to_path(&db_for_export, &book, &path)).await?;
    Ok(Some(display))
}

#[tauri::command]
async fn preflight_pdf(
    state: State<'_, Database>,
    id: String,
    include_bleed: Option<bool>,
) -> Result<export_pdf::PdfPreflightReport, String> {
    let options = export_pdf::PdfExportOptions {
        include_bleed: include_bleed.unwrap_or(false),
    };
    let db = state.inner().clone();
    run_blocking(move || {
        let book = db.get_book(&id)?;
        let _ = publication::from_book(&book)?;
        export_pdf::preflight_pdf(&db, &book, options)
    })
    .await
}

#[tauri::command]
async fn export_pdf(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
    include_bleed: Option<bool>,
) -> Result<Option<String>, String> {
    let options = export_pdf::PdfExportOptions {
        include_bleed: include_bleed.unwrap_or(false),
    };
    let db = state.inner().clone();
    let book = run_blocking(move || {
        let book = db.get_book(&id)?;
        let _ = publication::from_book(&book)?;
        let report = export_pdf::preflight_pdf(&db, &book, options)?;
        if !report.ok_to_export {
            return Err(report.summary_error());
        }
        Ok(book)
    })
    .await?;

    let default_name = format!("{}.pdf", sanitize_filename(&book.book.title));
    let dialog_title = if options.include_bleed {
        "Export Print-Ready PDF (0.125 in Bleed)"
    } else {
        "Export Print-Ready PDF"
    };
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title(dialog_title)
            .set_file_name(&default_name)
            .add_filter("PDF Document", &["pdf"])
            .blocking_save_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not use the selected file location: {e}"))?;
    let display = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book.pdf")
        .to_string();
    let db_for_export = state.inner().clone();
    run_blocking(move || {
        export_pdf::save_pdf_to_path_with_options(&db_for_export, &book, &path, options)
    })
    .await?;
    Ok(Some(display))
}

#[tauri::command]
async fn import_publication(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<Option<BookWithPages>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Import Pagemaster Backup")
            .add_filter("Pagemaster Backup (JSON)", &["json"])
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected file location: {e}"))?;
    let db = state.inner().clone();
    let imported = run_blocking(move || {
        let pub_data = publication::load_from_path(&path)?;
        db.import_publication(&pub_data)
    })
    .await?;
    Ok(Some(imported))
}

#[tauri::command]
async fn export_backup(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    id: String,
) -> Result<Option<String>, String> {
    let db = state.inner().clone();
    let (book,private) = run_blocking(move || {
        db.require_backup_export_allowed(&id)?;
        let book = db.get_book(&id)?;
        let private=db.get_private_edition_meta(&id)?.is_some();
        validate_book_backup(&book, private)?;
        Ok((book,private))
    })
    .await?;

    let default_name = if private {"Private-Edition-Backup.pagemaster".to_string()} else {format!("{}.pagemaster", sanitize_filename(&book.book.title))};
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title(if private {"Save PRIVATE UNENCRYPTED backup (keep local)"} else {"Export Pagemaster Backup"})
            .set_file_name(&default_name)
            .add_filter("Pagemaster Backup (.pagemaster)", &["pagemaster"])
            .blocking_save_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not use the selected file location: {e}"))?;
    let display = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book.pagemaster")
        .to_string();
    let db_for_export = state.inner().clone();
    run_blocking(move || backup::save_backup_to_path(&db_for_export, &book, &path)).await?;
    Ok(Some(display))
}

#[tauri::command]
async fn import_backup(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<Option<BookWithPages>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app, &window, files_dir.as_deref())
            .set_title("Import Pagemaster Backup")
            .add_filter(
                "Pagemaster Backups (.pagemaster, .json)",
                &["pagemaster", "json"],
            )
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected file location: {e}"))?;
    let db = state.inner().clone();
    let imported = run_blocking(move || backup::import_backup_from_path(&db, &path)).await?;
    Ok(Some(imported))
}

// Native pickers are the only local-path authority; the downloaded descriptor
// never supplies a path, credential, URL to fetch, or publication permission.
fn read_selected_pack_file(path:&Path,review_root:Option<&Path>,extension:&str,cap:u64)->Result<Vec<u8>,String>{
    if !path.extension().and_then(|v|v.to_str()).is_some_and(|v|v.eq_ignore_ascii_case(extension)){
        return Err("Select the matching offline pack file type.".into());
    }
    validate_local_disk_path_syntax(path,"Selected offline pack file")?;
    #[cfg(not(windows))]
    {let _=(review_root,cap);return Err("Same-handle offline pack admission is currently supported on Windows only.".into());}
    #[cfg(windows)]
    {
        let root=canonical_local_disk_dir(review_root.unwrap_or(path.parent().ok_or("Missing pack folder")?),"Offline pack files directory")?;
        if !path_strictly_inside_root(path,&root){return Err("Choose the pack within the permitted files folder.".into());}
        let (bytes,identity)=read_handle_safe_regular_file(path,&root,cap,cap).map_err(|_|"Selected pack failed regular-file, identity, confinement or size checks")?;
        if normalized_path_key(path)!=normalized_path_key(&identity.final_path){return Err("Offline pack file path changed.".into());}
        Ok(bytes)
    }
}

// Headless callers supply the two explicit local paths. Same descriptor and
// handle checks as the GUI, never a URL, token or remote fetch.
fn read_offline_pack_inputs(descriptor_path:&Path,archive_path:&Path)->Result<(offline_pack::PackDescriptor,Vec<u8>),String>{
    let raw=read_selected_pack_file(descriptor_path,None,"json",offline_pack::DESCRIPTOR_LIMIT)?;
    let descriptor=offline_pack::PackDescriptor::decode(&raw)?;
    let bytes=read_selected_pack_file(archive_path,None,"pagemaster",descriptor.archive_bytes)?;
    Ok((descriptor,bytes))
}
pub fn inspect_offline_pack_paths(descriptor_path:&Path,archive_path:&Path)->Result<serde_json::Value,String>{
    let (descriptor,bytes)=read_offline_pack_inputs(descriptor_path,archive_path)?;
    descriptor.verify_archive(&bytes)?;
    Ok(serde_json::json!({"descriptor":descriptor,"archive_identity_verified":true,"content_import_validation_pending":true,"publication_clearance":false}))
}
pub fn import_offline_pack_from_paths(db:&Database,descriptor_path:&Path,archive_path:&Path)->Result<BookWithPages,String>{
    let (descriptor,bytes)=read_offline_pack_inputs(descriptor_path,archive_path)?;
    offline_pack::import_pack(db,&descriptor,&bytes)
}

#[cfg(all(test,windows))]
#[test]
fn offline_pack_selected_file_confinement_and_bounds(){
    let temp=tempfile::tempdir().unwrap();
    // Windows CI may give TEMP an 8.3 alias. Construct every selected file
    // from the same long path as the canonical picker root.
    let profile = canonical_local_disk_dir(temp.path(), "Test profile").unwrap();
    let root=profile.join("files");std::fs::create_dir(&root).unwrap();
    let descriptor=root.join("pack.json");std::fs::write(&descriptor,b"{}").unwrap();
    let archive=root.join("book.pagemaster");std::fs::write(&archive,b"test").unwrap();
    let outside=profile.join("outside.json");std::fs::write(&outside,b"{}").unwrap();
    assert_eq!(read_selected_pack_file(&descriptor,Some(&root),"json",16).unwrap(),b"{}");
    assert_eq!(read_selected_pack_file(&outside,None,"json",16).unwrap(),b"{}");
    assert!(read_selected_pack_file(&outside,Some(&root),"json",16).is_err());
    assert!(read_selected_pack_file(&archive,Some(&root),"json",16).is_err());
    assert!(read_selected_pack_file(&archive,Some(&root),"pagemaster",3).is_err());
}

#[tauri::command]
async fn import_offline_pack(
    app:tauri::AppHandle,window:tauri::Window,state:State<'_,Database>,
    layout:State<'_,RuntimeDataLayout>,dirty:State<'_,DirtyFlag>,admission:State<'_,OfflinePackImportLock>,
)->Result<Option<BookWithPages>,String>{
    let files=if layout.is_review_mode{Some(layout.dialog_files_dir.clone().ok_or("Review files directory unavailable")?)}else{None};
    let db=state.inner().clone();let dirty=dirty.0.clone();let admission=admission.0.clone();
    run_blocking(move||{
        // Worker owns the permit until import/cancel; detached caller cannot
        // release while mutation is active.
        let _permit=admission.try_lock().map_err(|_|"An offline pack import is already active.")?;
        if dirty.load(Ordering::SeqCst){return Err("Save or cancel unsaved changes before importing a pack.".into());}
        let selected=file_dialog(&app,&window,files.as_deref()).set_title("Choose downloaded PageMaster pack descriptor JSON")
            .add_filter("Pack descriptor JSON",&["json"]).blocking_pick_file();
        let Some(selected)=selected else{return Ok(None);};
        let path=selected.into_path().map_err(|_|"Invalid selected descriptor file")?;
        let bytes=read_selected_pack_file(&path,files.as_deref(),"json",offline_pack::DESCRIPTOR_LIMIT)?;
        let descriptor=offline_pack::PackDescriptor::decode(&bytes)?;
        // Explicit second user action, with the verified-descriptor title shown
        // before any database write or media copy. No links are followed.
        let title=format!("Choose matching archive for: {} (local reading copy)",descriptor.title);
        let selected=file_dialog(&app,&window,files.as_deref()).set_title(title)
            .add_filter("PageMaster offline book",&["pagemaster"]).blocking_pick_file();
        let Some(selected)=selected else{return Ok(None);};
        let path=selected.into_path().map_err(|_|"Invalid selected pack archive")?;
        let bytes=read_selected_pack_file(&path,files.as_deref(),"pagemaster",descriptor.archive_bytes)?;
        if dirty.load(Ordering::SeqCst){return Err("Unsaved changes detected; offline pack was not imported.".into());}
        offline_pack::import_pack(&db,&descriptor,&bytes).map(Some)
    }).await
}

#[tauri::command]
async fn get_offline_pack_receipt(state:State<'_,Database>,id:String)->Result<Option<offline_pack::PackReceipt>,String>{
    let db=state.inner().clone();
    run_blocking(move||db.get_offline_pack_receipt(&id)).await
}

#[tauri::command]
async fn pick_and_inspect_content_bundle(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    store: State<'_, studio::BundleStagingStore>,
    pick_mode: String,
    plain_split_mode: Option<studio::PlainManuscriptSplitMode>,
    pick_separate_media: bool,
) -> Result<Option<studio::BundleInspectionReport>, String> {
    require_review_mode(&layout, "Local content bundle import")?;
    let profile_dir = layout
        .app_data_dir
        .clone()
        .ok_or_else(|| "Isolated review profile folder unavailable.".to_string())?;
    // Keep an owned permit in every blocking worker. If the caller future is
    // cancelled, its Arc drops but the active worker retains admission until exit.
    let permit = std::sync::Arc::new(studio::try_acquire_bundle_inspect(&store)?);
    let files_dir = layout.dialog_files_dir.clone();
    let app_for_pick = app.clone();
    let win_for_pick = window.clone();
    let picker_permit = std::sync::Arc::clone(&permit);
    let selected = run_blocking(move || {
        let _permit = picker_permit;
        let dialog = file_dialog(&app_for_pick, &win_for_pick, files_dir.as_deref());
        let picked = if pick_mode == "folder" {
            dialog
                .set_title("Choose Content Bundle Folder")
                .blocking_pick_folder()
        } else {
            dialog
                .set_title("Choose page-manifest.json or Manuscript (.txt/.md)")
                .add_filter("Manifest or Manuscript", &["json", "txt", "md"])
                .blocking_pick_file()
        };
        Ok(picked)
    })
    .await?;
    let Some(target) = selected else {
        return Ok(None);
    };
    let target_path = target
        .into_path()
        .map_err(|e| format!("Could not open the selected bundle location: {e}"))?;

    let media_override = if pick_separate_media {
        let files_dir2 = layout.dialog_files_dir.clone();
        let media_permit = std::sync::Arc::clone(&permit);
        let media_sel = run_blocking(move || {
            let _permit = media_permit;
            Ok(file_dialog(&app, &window, files_dir2.as_deref())
                .set_title("Choose Numbered Images / Audio Folder (optional)")
                .blocking_pick_folder())
        })
        .await?;
        match media_sel {
            Some(mp) => Some(
                mp.into_path()
                    .map_err(|e| format!("Could not open the selected media folder: {e}"))?,
            ),
            None => None,
        }
    } else {
        None
    };

    let db = state.inner().clone();
    let store_clone = store.inner().clone();
    run_blocking(move || {
        let _permit = permit;
        let (mut report, staged) = studio::inspect_content_bundle(
            &target_path,
            media_override.as_deref(),
            plain_split_mode,
        )?;
        let existing_ids = db.find_books_by_bundle_sha256(&report.bundle_sha256)?;
        if !existing_ids.is_empty() {
            report.duplicate_of_existing_book = true;
            report.existing_duplicate_book_ids = existing_ids;
        }
        if let Some(s) = staged {
            studio::stage_bundle(&store_clone, report.bundle_token.clone(), s, profile_dir)?;
        }
        Ok(Some(report))
    })
    .await
}

#[tauri::command]
async fn commit_content_bundle(
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    dirty: State<'_, DirtyFlag>,
    store: State<'_, studio::BundleStagingStore>,
    bundle_token: String,
    expected_bundle_sha256: String,
    confirmed: bool,
    allow_duplicate: Option<bool>,
    retry_committed: Option<bool>,
) -> Result<BookWithPages, String> {
    require_review_mode(&layout, "Local content bundle import")?;
    if dirty.0.load(Ordering::SeqCst) {
        return Err("Save or discard unsaved edits before importing a content bundle.".into());
    }
    let profile_dir = layout
        .app_data_dir
        .clone()
        .ok_or_else(|| "Isolated review profile folder unavailable.".to_string())?;
    let db = state.inner().clone();
    let store_clone = store.inner().clone();
    let dirty_flag = dirty.0.clone();
    let allow_dup = allow_duplicate.unwrap_or(false);
    let retry = retry_committed.unwrap_or(false);
    run_blocking(move || {
        studio::commit_staged_bundle(
            &db,
            &store_clone,
            &profile_dir,
            &bundle_token,
            &expected_bundle_sha256,
            confirmed,
            allow_dup,
            retry,
            || {
                if dirty_flag.load(Ordering::SeqCst) {
                    Err("Save or discard unsaved edits before importing a content bundle.".into())
                } else {
                    Ok(())
                }
            },
        )
    })
    .await
}

#[tauri::command]
async fn discard_content_bundle(
    layout: State<'_, RuntimeDataLayout>,
    store: State<'_, studio::BundleStagingStore>,
    bundle_token: String,
) -> Result<(), String> {
    require_review_mode(&layout, "Local content bundle import")?;
    studio::discard_staged_bundle(&store, &bundle_token);
    Ok(())
}

fn resolved_app_data_dir(
    app: &tauri::AppHandle,
    layout: &RuntimeDataLayout,
) -> Result<PathBuf, String> {
    match &layout.app_data_dir {
        Some(dir) => Ok(dir.clone()),
        None => app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Could not resolve app data folder: {e}")),
    }
}

fn protected_app_data_dirs(identifier: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join(identifier));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join(identifier));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let base = PathBuf::from(profile).join("AppData");
        dirs.push(base.join("Roaming").join(identifier));
        dirs.push(base.join("Local").join(identifier));
    }
    dirs
}

fn validate_epub_import_source_path(
    path: &Path,
    app_data_dir: &Path,
    identifier: &str,
) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("Choose an EPUB file to inspect.".into());
    }
    validate_local_disk_path_syntax(path, "EPUB file")?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Choose a valid .epub file.".to_string())?;
    if file_name.eq_ignore_ascii_case(db::DB_FILE_NAME) {
        return Err("Internal PageMaster database files cannot be imported as EPUBs.".into());
    }
    if !path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("epub"))
    {
        return Err("Select an .epub file to inspect for import.".into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "EPUB file must reside inside a local folder.".to_string())?;
    reject_reparse_or_file_chain(parent, "EPUB folder")?;
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("Could not inspect EPUB file {}: {e}", path.display()))?;
    if is_reparse_metadata(&meta) || !meta.is_file() {
        return Err("EPUB import requires a regular local file (no symlinks or reparse points).".into());
    }
    if meta.len() == 0 {
        return Err("The selected EPUB file is empty.".into());
    }
    if meta.len() > MAX_EPUB_IMPORT_BYTES as u64 {
        return Err("EPUB archive exceeds the 72 MiB safety limit.".into());
    }
    let canon_file = strip_windows_verbatim(
        std::fs::canonicalize(path)
            .map_err(|e| format!("Could not resolve EPUB path {}: {e}", path.display()))?,
    );
    let canon_app_data = canonical_deepest_existing(app_data_dir)?;
    if paths_overlap(&canon_file, &canon_app_data) {
        return Err("EPUB import cannot read from internal PageMaster application storage.".into());
    }
    for protected in protected_app_data_dirs(identifier) {
        if let Ok(cp) = canonical_deepest_existing(&protected) {
            if paths_overlap(&canon_file, &cp) {
                return Err("EPUB import cannot read from protected PageMaster AppData storage.".into());
            }
        }
    }
    Ok(())
}

fn decode_epub_import_bytes(
    file_name: &str,
    bytes: Option<Vec<u8>>,
    bytes_base64: Option<String>,
) -> Result<Vec<u8>, String> {
    let trimmed_name = file_name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.contains('/')
        || trimmed_name.contains('\\')
        || !trimmed_name.to_ascii_lowercase().ends_with(".epub")
    {
        return Err("Only .epub files can be imported here.".into());
    }
    let raw = match (bytes, bytes_base64) {
        (Some(b), _) => b,
        (None, Some(b64)) => {
            let trimmed = b64.trim();
            let max_b64_len = (MAX_EPUB_IMPORT_BYTES / 3 + 4) * 4;
            if trimmed.len() > max_b64_len {
                return Err("EPUB archive exceeds the 72 MiB safety limit.".into());
            }
            BASE64
                .decode(trimmed)
                .map_err(|_| "Could not decode dropped EPUB bytes.".to_string())?
        }
        (None, None) => return Err("No EPUB file bytes were provided.".into()),
    };
    if raw.is_empty() {
        return Err("The selected EPUB file is empty.".into());
    }
    if raw.len() > MAX_EPUB_IMPORT_BYTES {
        return Err("EPUB archive exceeds the 72 MiB safety limit.".into());
    }
    Ok(raw)
}

#[tauri::command]
async fn pick_and_inspect_epub_for_import(
    app: tauri::AppHandle,
    window: tauri::Window,
    layout: State<'_, RuntimeDataLayout>,
    epub_store: State<'_, ebook_import::EpubStagingStore>,
) -> Result<Option<ebook_import::EpubFidelityReport>, String> {
    let files_dir = layout.dialog_files_dir.clone();
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    let identifier = app.config().identifier.clone();
    let app_for_pick = app.clone();
    let win_for_pick = window.clone();
    let selected = run_blocking(move || {
        Ok(file_dialog(&app_for_pick, &win_for_pick, files_dir.as_deref())
            .set_title("Choose EPUB eBook to Import")
            .add_filter("EPUB eBook", &["epub"])
            .blocking_pick_file())
    })
    .await?;

    let Some(file_path) = selected else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|e| format!("Could not open the selected EPUB location: {e}"))?;
    let store_clone = epub_store.inner().clone();
    run_blocking(move || {
        validate_epub_import_source_path(&path, &app_data_dir, &identifier)?;
        let (report, prepared) = ebook_import::inspect_epub_for_import(&path)?;
        ebook_import::stage_epub_import(&store_clone, prepared)?;
        Ok(Some(report))
    })
    .await
}

#[tauri::command]
async fn inspect_epub_for_import(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
    epub_store: State<'_, ebook_import::EpubStagingStore>,
    path: String,
) -> Result<ebook_import::EpubFidelityReport, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    let identifier = app.config().identifier.clone();
    let store_clone = epub_store.inner().clone();
    run_blocking(move || {
        let epub_path = Path::new(path.trim());
        validate_epub_import_source_path(epub_path, &app_data_dir, &identifier)?;
        let (report, prepared) = ebook_import::inspect_epub_for_import(epub_path)?;
        ebook_import::stage_epub_import(&store_clone, prepared)?;
        Ok(report)
    })
    .await
}

#[tauri::command]
async fn inspect_epub_bytes_for_import(
    epub_store: State<'_, ebook_import::EpubStagingStore>,
    file_name: String,
    bytes: Option<Vec<u8>>,
    bytes_base64: Option<String>,
) -> Result<ebook_import::EpubFidelityReport, String> {
    let store_clone = epub_store.inner().clone();
    run_blocking(move || {
        let raw = decode_epub_import_bytes(&file_name, bytes, bytes_base64)?;
        let (report, prepared) =
            ebook_import::inspect_epub_bytes_for_import(&raw, Some(file_name.trim()))?;
        ebook_import::stage_epub_import(&store_clone, prepared)?;
        Ok(report)
    })
    .await
}

#[tauri::command]
async fn commit_epub_import(
    app: tauri::AppHandle,
    state: State<'_, Database>,
    layout: State<'_, RuntimeDataLayout>,
    epub_store: State<'_, ebook_import::EpubStagingStore>,
    import_token: Option<String>,
    token: Option<String>,
    expected_sha256: String,
    overrides: Option<ebook_import::EpubCommitOverrides>,
) -> Result<BookWithPages, String> {
    let resolved_token = import_token
        .or(token)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing EPUB import token.".to_string())?;
    let data_dir = resolved_app_data_dir(&app, &layout)?;
    let db = state.inner().clone();
    let store_clone = epub_store.inner().clone();
    run_blocking(move || {
        let prepared =
            ebook_import::take_staged_epub_import(&store_clone, &resolved_token, &expected_sha256)?;
        ebook_import::commit_epub_import_to_db(
            &db,
            &prepared,
            &expected_sha256,
            overrides,
            &data_dir,
        )
    })
    .await
}

#[tauri::command]
fn discard_epub_import(
    epub_store: State<'_, ebook_import::EpubStagingStore>,
    import_token: Option<String>,
    token: Option<String>,
) -> Result<(), String> {
    if let Some(resolved_token) = import_token
        .or(token)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        ebook_import::discard_staged_epub_import(&epub_store, &resolved_token);
    }
    Ok(())
}

#[tauri::command]
async fn undo_epub_import(
    state: State<'_, Database>,
    book_id: String,
) -> Result<(), String> {
    let db = state.inner().clone();
    run_blocking(move || ebook_import::undo_epub_import_in_db(&db, &book_id)).await
}

#[tauri::command]
fn get_release_identity() -> update_core::ReleaseIdentity {
    update_core::current_release_identity()
}

#[tauri::command]
fn verify_update_manifest_json(
    envelope_json: String,
    channel: String,
) -> Result<update_core::ManifestCheckResult, String> {
    let ch = update_core::Channel::parse(&channel).map_err(|e| e.to_string())?;
    update_core::verify_configured_manifest_envelope(
        envelope_json.as_bytes(),
        ch,
        update_core::PRODUCT_VERSION,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_diagnostics_config(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<diagnostics::DiagnosticsConfig, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    diagnostics::get_config(&app_data_dir)
}

#[tauri::command]
fn set_diagnostics_enabled(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
    enabled: bool,
) -> Result<diagnostics::DiagnosticsConfig, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    diagnostics::set_enabled(&app_data_dir, enabled)
}

#[tauri::command]
fn record_diagnostic_event(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
    category: String,
    event_code: String,
    duration_ms: Option<u64>,
    ok: bool,
    detail: Option<String>,
) -> Result<bool, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    diagnostics::record_event(
        &app_data_dir,
        &category,
        &event_code,
        duration_ms,
        ok,
        detail.as_deref(),
    )
}

#[tauri::command]
fn export_redacted_diagnostics(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<diagnostics::DiagnosticsExport, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    diagnostics::export_redacted(&app_data_dir)
}

#[tauri::command]
fn clear_diagnostics(
    app: tauri::AppHandle,
    layout: State<'_, RuntimeDataLayout>,
) -> Result<u64, String> {
    let app_data_dir = resolved_app_data_dir(&app, &layout)?;
    diagnostics::clear(&app_data_dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    let identifier = context.config().identifier.clone();
    let layout = match resolve_runtime_layout_from_env(&identifier) {
        Ok(layout) => layout,
        Err(err) => {
            eprintln!("Pagemaster startup aborted (fail-closed review profile): {err}");
            std::process::exit(2);
        }
    };
    if layout.is_review_mode {
        context.config_mut().app.app_directories_override = Some(
            tauri::utils::config::AppDirectoriesOverride::Directories(
                tauri::utils::config::AppDirectoryOverrides {
                    config: layout.config_dir.clone(),
                    data: layout.app_data_dir.clone(),
                    local_data: layout.webview_data_dir.clone(),
                    cache: layout.cache_dir.clone(),
                    log: layout.log_dir.clone(),
                },
            ),
        );
        for win in &mut context.config_mut().app.windows {
            win.title = format!("{} (Isolated Review)", win.title);
        }
    }

    let setup_layout = layout.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DirtyFlag::default())
        .manage(OfflinePackImportLock::default())
        .manage(longform_preview::PreviewStore::default())
        .manage(ArtTray::default())
        .manage(ReviewAssetCatalog::default())
        .manage(studio::BundleStagingStore::default())
        .manage(ebook_import::EpubStagingStore::default())
        .manage(layout)
        .setup(move |app| {
            let app_data_dir = match &setup_layout.app_data_dir {
                Some(dir) => {
                    let resolved_data = app
                        .path()
                        .app_data_dir()
                        .map_err(|e| format!("Could not verify isolated app data folder: {e}"))?;
                    let resolved_webview = app
                        .path()
                        .app_local_data_dir()
                        .map_err(|e| format!("Could not verify isolated WebView2 folder: {e}"))?;
                    if Some(&resolved_data) != setup_layout.app_data_dir.as_ref()
                        || Some(&resolved_webview) != setup_layout.webview_data_dir.as_ref()
                    {
                        return Err("Isolated review directory mismatch; refusing to start.".into());
                    }
                    dir.clone()
                }
                None => app
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("Could not resolve app data folder: {e}"))?,
            };
            let path = db_path(&app_data_dir);
            let db = if setup_layout.is_review_mode { Database::open_empty_review(&path)? } else { Database::open(&path)? };
            app.manage(db);
            // No gallery database is opened at startup. A safe owner-local or
            // isolated-review directory is the capability for native artwork.
            app.manage(LocalArtworkProfile{
                root:canonical_local_disk_dir(&app_data_dir,"Local artwork profile").ok(),
                review:setup_layout.is_review_mode,
            });
            app.manage(NarrationCacheState::new(canonical_local_disk_dir(&app_data_dir,"Local narration profile").ok()));
            app.manage(longform_shelf::ShelfStore::new(app_data_dir));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let dirty = window.state::<DirtyFlag>();
                if dirty.0.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("pagemaster://close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_mode,
            open_longform_preview,
            list_longform_library,
            add_longform_library,
            open_longform_library,
            longform_chapter,
            longform_art,
            close_longform_preview,
            set_dirty_state,
            confirm_close,
            list_review_artwork,
            import_review_artwork,
            thumbnail_review_artwork,
            thumbnail_attached_reference,
            edit_review_artwork,
            review_artwork_target,
            assign_gallery_artwork,
            review_scene_reference_board,
            save_scene_reference,
            remove_scene_reference,
            list_books,
            get_book,
            create_book,
            delete_book,
            update_book,
            create_private_edition,
            get_private_edition_readiness,
            pick_cover_image,
            remove_cover_image,
            read_cover_image,
            save_page,
            pick_page_image,
            remove_page_image,
            read_page_image,
            pick_page_audio,
            save_page_audio_bytes,
            remove_page_audio,
            read_page_audio,
            list_offline_voices,
            preview_offline_voice,
            generate_page_tts,
            prepare_next_page_narration,
            cancel_narration_prefetch,
            get_kokoro_cache_stats,
            clear_kokoro_cache,
            get_studio_config,
            save_studio_config,
            list_scene_prompts,
            save_scene_prompt,
            estimate_illustration_job,
            list_narration_status,
            add_page,
            delete_page,
            reorder_page,
            move_page,
            pick_manuscript_text,
            apply_manuscript_pages,
            pick_art_batch,
            assign_art_from_tray,
            clear_art_tray,
            get_reader_state,
            save_reader_state,
            export_publication,
            export_epub,
            preflight_pdf,
            export_pdf,
            import_publication,
            export_backup,
            import_backup,
            import_offline_pack,
            get_offline_pack_receipt,
            pick_and_inspect_content_bundle,
            commit_content_bundle,
            discard_content_bundle,
            pick_and_inspect_epub_for_import,
            inspect_epub_for_import,
            inspect_epub_bytes_for_import,
            commit_epub_import,
            discard_epub_import,
            undo_epub_import,
            get_release_identity,
            verify_update_manifest_json,
            get_diagnostics_config,
            set_diagnostics_enabled,
            record_diagnostic_event,
            export_redacted_diagnostics,
            clear_diagnostics
        ])
        .run(context)
        .expect("error while running Pagemaster");
}

#[cfg(test)]
mod narration_cache_integration_tests {
    use super::*;
    fn wav()->Vec<u8>{
        let data=[1u8,0,2,0,3,0,4,0];let mut b=Vec::new();
        b.extend_from_slice(b"RIFF");b.extend_from_slice(&(36+data.len() as u32).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");b.extend_from_slice(&16u32.to_le_bytes());b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());b.extend_from_slice(&24000u32.to_le_bytes());b.extend_from_slice(&48000u32.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());b.extend_from_slice(&16u16.to_le_bytes());b.extend_from_slice(b"data");
        b.extend_from_slice(&(data.len() as u32).to_le_bytes());b.extend_from_slice(&data);b
    }
    #[test]
    fn native_narration_cache_next_page_cancel_clear_keeps_saved_audio(){
        let dir=tempfile::tempdir().unwrap();let profile=canonical_local_disk_dir(dir.path(),"Test profile").unwrap();
        let db=Database::open_empty_review(&db_path(&profile)).unwrap();
        let book=db.create_book(&NewBookInput{title:"Cache fixture".into(),author:"QA".into(),age_band:"4-6".into(),page_count:4,trim:models::TRIM_SQUARE_8X8.into()}).unwrap();
        let first=&book.pages[0];let next=next_narration_page(&book,&first.id).unwrap();assert_eq!(next.id,book.pages[1].id);
        assert!(next_narration_page(&book,&book.pages[3].id).is_none());
        assert!(next_narration_page(&book,"unknown-page").is_none());
        let wav=wav();db.set_page_audio_bytes(&book.book.id,&next.id,&wav).unwrap();
        let state=NarrationCacheState::new(Some(profile));let token=state.begin().unwrap();assert!(!state.cancelled(Some(token)));
        let key=kokoro_cache::KokoroCacheKeyInput{schema_version:kokoro_cache::CACHE_SCHEMA_VERSION,
            rendered_text_sha256:kokoro_cache::sha256_hex(b"fixture"),edition_scope:"local".into(),book_id:book.book.id.clone(),page_id:next.id.clone(),
            model_sha256:kokoro_cache::sha256_hex(b"model fixture"),runtime_sha256:kokoro_cache::sha256_hex(b"runtime fixture"),quantization:"int8".into(),
            voice:tts::DEFAULT_KOKORO_VOICE.into(),speed_str:kokoro_cache::format_speed(1.0),segment_mode:true,sample_rate:24000};
        {let store=state.open().unwrap();let raw=kokoro_cache::unavailable_timings_json("fixture");store.put(&key,&wav,raw.as_bytes()).unwrap();
            let hit=store.get(&key).unwrap().unwrap();assert_eq!(hit.wav_bytes,wav);assert!(checked_cache_timing(&hit.timings_json,"fixture",&wav,tts::DEFAULT_KOKORO_VOICE).is_some());}
        assert_eq!(state.clear().unwrap(),1);assert!(state.cancelled(Some(token)));
        assert!(state.open().unwrap().get(&key).unwrap().is_none());let (_,saved)=db.read_page_audio_bytes(&book.book.id,&next.id).unwrap().unwrap();assert_eq!(saved,wav);
        assert!(checked_cache_timing(r#"{"mode":"measured-segments","segments":[]}"#,"fixture",&wav,tts::DEFAULT_KOKORO_VOICE).is_none());
        assert!(NarrationCacheState::new(None).open().is_err());
    }
}

#[cfg(test)]
mod review_profile_tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn default_resolution_leaves_production_mode_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let sim_default = dir.path().join("Roaming").join("com.pagemaster.studio");
        let layout = resolve_runtime_layout(None, None, std::slice::from_ref(&sim_default))
            .expect("default production layout");
        assert!(!layout.is_review_mode);
        assert!(layout.app_data_dir.is_none());
        assert!(layout.webview_data_dir.is_none());
        assert!(layout.cache_dir.is_none());
        assert!(layout.dialog_files_dir.is_none());
        assert!(!sim_default.exists());
    }

    #[test]
    fn fail_closed_rejects_empty_relative_invalid_overlapping_and_reparse_paths() {
        let dir = tempfile::tempdir().unwrap();
        let sim_roaming = dir.path().join("AppData").join("Roaming").join("com.pagemaster.studio");
        let sim_local = dir.path().join("AppData").join("Local").join("com.pagemaster.studio");
        let protected = vec![sim_roaming.clone(), sim_local.clone()];

        let regular_file = dir.path().join("not_a_dir.txt");
        std::fs::write(&regular_file, b"file").unwrap();

        let bad_cases: Vec<OsString> = vec![
            OsString::from(""),
            OsString::from("   "),
            OsString::from("relative\\review"),
            OsString::from(".\\review"),
            OsString::from("\\root-relative\\review"),
            OsString::from("C:drive-relative\\review"),
            OsString::from("C:\\"),
            OsString::from("C:\\Users"),
            OsString::from("$DATA\\pagemaster-review"),
            OsString::from(format!("{}\\..\\escape", dir.path().display())),
            sim_roaming.clone().into_os_string(),
            OsString::from(sim_roaming.to_string_lossy().to_ascii_uppercase()),
            sim_roaming.join("nested-review").into_os_string(),
            dir.path().join("AppData").join("Roaming").into_os_string(),
            dir.path().as_os_str().to_os_string(),
            regular_file.into_os_string(),
        ];

        for bad in &bad_cases {
            let res = resolve_runtime_layout(Some(bad.as_os_str()), None, &protected);
            assert!(res.is_err(), "expected {:?} to be rejected fail-closed", bad);
        }

        // WebView2 override set without PAGEMASTER_DATA_DIR must fail closed.
        let valid_wv = dir.path().join("isolated-wv");
        assert!(
            resolve_runtime_layout(None, Some(valid_wv.as_os_str()), &protected).is_err(),
            "expected lone webview override to fail closed"
        );

        // WebView2 override overlapping app-data or protected local data must fail closed.
        let valid_root = dir.path().join("isolated-root");
        assert!(
            resolve_runtime_layout(
                Some(valid_root.as_os_str()),
                Some(valid_root.join("app-data").as_os_str()),
                &protected
            )
            .is_err()
        );
        assert!(
            resolve_runtime_layout(
                Some(valid_root.as_os_str()),
                Some(sim_local.as_os_str()),
                &protected
            )
            .is_err()
        );

        // Windows NTFS directory junction (reparse point) rejection: direct & ancestor.
        #[cfg(windows)]
        {
            let real_target = dir.path().join("real_target_dir");
            std::fs::create_dir_all(&real_target).unwrap();
            let junction = dir.path().join("junction_dir");
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junction)
                .arg(&real_target)
                .status()
                .expect("run mklink /J");
            assert!(status.success(), "mklink /J must succeed in temp dir");

            assert!(
                resolve_runtime_layout(Some(junction.as_os_str()), None, &protected).is_err(),
                "expected direct NTFS junction to be rejected"
            );
            let child_under_junction = junction.join("nested_profile");
            assert!(
                resolve_runtime_layout(Some(child_under_junction.as_os_str()), None, &protected)
                    .is_err(),
                "expected child under NTFS junction ancestor to be rejected"
            );
        }

        // Default directories must still not exist on disk after all rejected attempts.
        assert!(!sim_roaming.exists());
        assert!(!sim_local.exists());
    }

    #[test]
    fn isolated_synthetic_open_persists_db_backup_and_notes_without_touching_default() {
        let dir = tempfile::tempdir().unwrap();
        let sim_default_roaming = dir.path().join("DefaultRoaming").join("com.pagemaster.studio");
        let sim_default_local = dir.path().join("DefaultLocal").join("com.pagemaster.studio");
        let protected = vec![sim_default_roaming.clone(), sim_default_local.clone()];

        let review_root = dir.path().join("Portfolio-QA").join("PageMaster-Review");
        let explicit_wv = dir.path().join("Portfolio-QA").join("PageMaster-WebView2");

        let layout = resolve_runtime_layout(
            Some(review_root.as_os_str()),
            Some(explicit_wv.as_os_str()),
            &protected,
        )
        .expect("isolated review layout");

        assert!(layout.is_review_mode);
        let app_data = layout.app_data_dir.as_ref().unwrap();
        let wv_dir = layout.webview_data_dir.as_ref().unwrap();
        let files_dir = layout.dialog_files_dir.as_ref().unwrap();
        assert_eq!(app_data, &review_root.join("app-data"));
        assert_eq!(wv_dir, &explicit_wv);
        assert!(app_data.is_dir());
        assert!(wv_dir.is_dir());
        assert!(files_dir.is_dir());

        let iso_db_path = db_path(app_data);
        {
            let db = Database::open_seeded_test_fixture(&iso_db_path).expect("open isolated sqlite db");
            let created = db
                .create_book(&NewBookInput {
                    title: "Synthetic Fixture Alpha".into(),
                    author: "QA Harness".into(),
                    age_band: "7-9".into(),
                    page_count: 4,
                    trim: models::TRIM_SQUARE_8X8.into(),
                })
                .unwrap();
            for p in &created.pages {
                db.save_page_text(
                    &created.book.id,
                    &p.id,
                    "",
                    &format!("[SYNTHETIC-NON-STORY] Verbatim unit block {}.", p.position),
                )
                .unwrap();
            }
            db.save_reader_state(
                &created.book.id,
                &created.pages[0].id,
                "PRIVATE_QA_NOTE_TOKEN",
                "[]",
            )
            .unwrap();
            let full = db.get_book(&created.book.id).unwrap();
            let backup_file = files_dir.join("synthetic-alpha.pagemaster");
            backup::save_backup_to_path(&db, &full, &backup_file).unwrap();
            assert!(backup_file.is_file());
        }

        // Reopen isolated DB and confirm durability while default dirs remain non-existent.
        let reopened = Database::open_seeded_test_fixture(&iso_db_path).expect("reopen isolated sqlite db");
        let books = reopened.list_books().unwrap();
        let synth = books
            .iter()
            .find(|b| b.title == "Synthetic Fixture Alpha")
            .expect("synthetic book persisted");
        assert_eq!(synth.written_pages, 4);
        let notes = reopened.list_reader_state(&synth.id).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note_text, "PRIVATE_QA_NOTE_TOKEN");

        assert!(!sim_default_roaming.exists(), "default roaming dir must never be created");
        assert!(!sim_default_local.exists(), "default local dir must never be created");
    }

    #[test]
    fn canonical_deepest_existing_resolves_existing_ancestor_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let existing_sub = dir.path().join("real_base");
        std::fs::create_dir_all(&existing_sub).unwrap();
        let non_existent_leaf = existing_sub.join("nested").join("review");
        let resolved = canonical_deepest_existing(&non_existent_leaf).expect("canonical path");
        // Compare canonical paths: the temporary directory may have a Windows
        // short-name alias even though the resolved ancestor uses its long name.
        let canonical_base = strip_windows_verbatim(std::fs::canonicalize(&existing_sub).unwrap());
        assert_eq!(resolved, canonical_base.join("nested").join("review"));
        assert!(paths_overlap(&resolved, &canonical_base));
        assert!(paths_overlap(&canonical_base, &resolved));
        let sibling = canonical_base.with_file_name("different_base");
        assert!(!paths_overlap(&resolved, &sibling));
    }

    #[test]
    fn studio_sidecar_commands_blocked_in_normal_mode() {
        let normal = RuntimeDataLayout::default();
        assert!(require_review_mode(&normal, "Studio settings").is_err());
        let review = RuntimeDataLayout {
            is_review_mode: true,
            ..Default::default()
        };
        assert!(require_review_mode(&review, "Studio settings").is_ok());
    }

    #[test]
    fn sanitize_filename_collapses_hyphens_and_punctuation() {
        assert_eq!(sanitize_filename("QA: The Quiet Candle"), "QA-The-Quiet-Candle");
        assert_eq!(sanitize_filename("  A --- B / C?  "), "A-B-C");
        assert_eq!(sanitize_filename("Book_One"), "Book_One");
        assert_eq!(sanitize_filename("!!!"), "pagemaster-book");
        assert_eq!(sanitize_filename(""), "pagemaster-book");
    }

    #[test]
    fn canonical_path_fail_closed_and_sibling_overlap_rejected() {
        let unresolvable = Path::new("Z:\\__pagemaster_nonexistent_drive_path__\\leaf");
        #[cfg(windows)]
        if !Path::new("Z:\\").exists() {
            assert!(canonical_deepest_existing(unresolvable).is_err());
        }
        #[cfg(windows)]
        {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("iso-root");
            let app_data = root.join("app-data");
            std::fs::create_dir_all(&app_data).unwrap();
            let alias = dir.path().join("wv-alias");
            let st = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&alias)
                .arg(&app_data)
                .status()
                .expect("mklink /J");
            assert!(st.success());
            let protected = vec![dir.path().join("DefaultAppData")];
            assert!(
                resolve_runtime_layout(
                    Some(root.as_os_str()),
                    Some(alias.as_os_str()),
                    &protected
                )
                .is_err(),
                "canonical sibling junction overlap must fail closed"
            );
        }
    }
}
