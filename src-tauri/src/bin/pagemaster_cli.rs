//! Headless CLI & MX automation entrypoint for PageMaster Studio.
//!
//! Shares `pagemaster_lib` directly with the desktop GUI (zero network crates,
//! pure stdlib argument parsing, deterministic exit codes, `--json`, `--dry-run`).

use pagemaster_lib::db::{AgeBandMapEntry, Database, db_path};
use pagemaster_lib::ebook_import::{
    EpubCommitOverrides, commit_epub_import_to_db, inspect_epub_for_import,
};
use pagemaster_lib::export_pdf::{
    PdfExportOptions, PdfPreflightReport, preflight_pdf, save_pdf_to_path_with_options,
};
use pagemaster_lib::models::{
    AGE_BANDS, AUTHOR_MAX_CHARS, BookWithPages, IMAGE_FITS, NewBookInput, PAGE_COUNT_MAX,
    PAGE_COUNT_MIN, PAGE_LAYOUTS, Page, SavePageInput, TEXT_ALIGNS, TITLE_MAX_CHARS,
    TRIM_SQUARE_8X8, TRIMS, UpdateBookInput, FONT_SIZES, age_band_label, validate_caption,
    validate_cover_alt, validate_formatting, validate_image_fit, validate_input,
    validate_layout,
};
use pagemaster_lib::{
    export_book_backup_to_path, export_book_epub_to_path, import_book_backup_from_path,
    import_book_publication_from_path, validate_book_backup, validate_book_publication, import_offline_pack_from_paths, inspect_offline_pack_paths,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::env;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const CLI_NAME: &str = "pagemaster-cli";
const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");
const APP_IDENTIFIER: &str = "com.pagemaster.studio";

const EXIT_OK: u8 = 0;
const EXIT_USAGE: u8 = 2;
const EXIT_NOT_FOUND: u8 = 3;
const EXIT_PREFLIGHT: u8 = 4;
const EXIT_IO_DB: u8 = 5;

const MAX_PAGE_TEXT_BYTES: usize = 32 * 1024;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_PACKAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 150 * 1024 * 1024;

#[derive(Debug, Clone)]
struct CliError {
    exit_code: u8,
    code: &'static str,
    message: String,
}

impl CliError {
    fn usage(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_USAGE,
            code: "INVALID_ARGUMENTS",
            message: msg.into(),
        }
    }

    fn validation(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_USAGE,
            code: "VALIDATION_ERROR",
            message: msg.into(),
        }
    }

    fn not_found(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_NOT_FOUND,
            code: "NOT_FOUND",
            message: msg.into(),
        }
    }

    fn preflight(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_PREFLIGHT,
            code: "PREFLIGHT_OR_EXPORT_ERROR",
            message: msg.into(),
        }
    }

    fn io_db(msg: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_IO_DB,
            code: "IO_OR_DB_ERROR",
            message: msg.into(),
        }
    }
}

#[derive(Debug, Default)]
struct GlobalOpts {
    db: Option<PathBuf>,
    json: bool,
    dry_run: bool,
    help: bool,
    version: bool,
}

#[derive(Debug, Clone)]
struct DbLocation {
    path: PathBuf,
    source: &'static str,
}

#[derive(Debug, Serialize)]
struct ManifestAssetCover {
    present: bool,
    image_file: Option<String>,
    mime: Option<String>,
    bytes: Option<usize>,
}

#[derive(Debug, Serialize)]
struct ManifestAssetPage {
    page_id: String,
    position: i64,
    image_present: bool,
    image_file: Option<String>,
    image_mime: Option<String>,
    image_bytes: Option<usize>,
    audio_present: bool,
    audio_file: Option<String>,
    audio_mime: Option<String>,
    audio_bytes: Option<usize>,
}

#[derive(Debug, Serialize)]
struct ManifestAssets {
    cover: ManifestAssetCover,
    pages: Vec<ManifestAssetPage>,
}

#[derive(Debug, Serialize)]
struct ManifestValidation {
    publication_valid: bool,
    publication_error: Option<String>,
    preflight: Option<PdfPreflightReport>,
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let (global, cmd_args) = match extract_global_opts(&args) {
        Ok(parsed) => parsed,
        Err((cmd_hint, err)) => {
            let json_mode = args.iter().any(|a| a == "--json");
            emit_error(cmd_hint.as_deref().unwrap_or("cli"), &err, json_mode);
            return ExitCode::from(err.exit_code);
        }
    };

    if global.version {
        let data = json!({
            "name": CLI_NAME,
            "version": CLI_VERSION,
            "app_identifier": APP_IDENTIFIER,
        });
        let human = format!("{CLI_NAME} {CLI_VERSION}");
        emit_ok("version", &data, &human, global.json);
        return ExitCode::from(EXIT_OK);
    }

    if cmd_args.is_empty() {
        if global.help {
            let help_text = global_help();
            emit_ok(
                "help",
                &json!({ "help": help_text }),
                &help_text,
                global.json,
            );
            return ExitCode::from(EXIT_OK);
        }
        let err = CliError::usage(format!(
            "No subcommand provided. Run `{CLI_NAME} --help` for usage."
        ));
        emit_error("cli", &err, global.json);
        return ExitCode::from(err.exit_code);
    }

    let subcommand = cmd_args[0].as_str();
    let rest = &cmd_args[1..];

    if global.help {
        match subcommand_help(subcommand) {
            Some(help_text) => {
                emit_ok(
                    subcommand,
                    &json!({ "help": help_text }),
                    &help_text,
                    global.json,
                );
                return ExitCode::from(EXIT_OK);
            }
            None => {
                let err = CliError::usage(format!(
                    "Unknown subcommand '{subcommand}'. Run `{CLI_NAME} --help` for available commands."
                ));
                emit_error(subcommand, &err, global.json);
                return ExitCode::from(err.exit_code);
            }
        }
    }

    match dispatch(&global, subcommand, rest) {
        Ok((data, human)) => {
            emit_ok(subcommand, &data, &human, global.json);
            ExitCode::from(EXIT_OK)
        }
        Err(err) => {
            emit_error(subcommand, &err, global.json);
            ExitCode::from(err.exit_code)
        }
    }
}

fn emit_ok(command: &str, data: &Value, human: &str, json_mode: bool) {
    if json_mode {
        let envelope = json!({
            "ok": true,
            "command": command,
            "data": data,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| envelope.to_string())
        );
    } else if !human.is_empty() {
        println!("{human}");
    }
}

fn emit_error(command: &str, err: &CliError, json_mode: bool) {
    if json_mode {
        let envelope = json!({
            "ok": false,
            "command": command,
            "error": {
                "code": err.code,
                "message": err.message,
                "exit_code": err.exit_code,
            },
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| envelope.to_string())
        );
    } else {
        eprintln!("Error ({}): {}", err.code, err.message);
    }
}

fn extract_global_opts(args: &[String]) -> Result<(GlobalOpts, Vec<String>), (Option<String>, CliError)> {
    let mut opts = GlobalOpts::default();
    let mut remaining = Vec::with_capacity(args.len());
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            remaining.extend_from_slice(&args[i + 1..]);
            break;
        }
        if arg == "--json" {
            opts.json = true;
            i += 1;
        } else if arg == "--dry-run" {
            opts.dry_run = true;
            i += 1;
        } else if arg == "--help" || arg == "-h" {
            opts.help = true;
            i += 1;
        } else if arg == "--version" || arg == "-V" {
            opts.version = true;
            i += 1;
        } else if arg == "--db" {
            let val = args.get(i + 1).ok_or_else(|| {
                (
                    remaining.first().cloned(),
                    CliError::usage("Missing path after `--db`."),
                )
            })?;
            if val.trim().is_empty() {
                return Err((
                    remaining.first().cloned(),
                    CliError::usage("`--db` path must not be empty."),
                ));
            }
            opts.db = Some(PathBuf::from(val));
            i += 2;
        } else if let Some(val) = arg.strip_prefix("--db=") {
            if val.trim().is_empty() {
                return Err((
                    remaining.first().cloned(),
                    CliError::usage("`--db` path must not be empty."),
                ));
            }
            opts.db = Some(PathBuf::from(val));
            i += 1;
        } else {
            remaining.push(arg.clone());
            i += 1;
        }
    }
    Ok((opts, remaining))
}

fn resolve_cli_path(raw: &Path) -> Result<PathBuf, CliError> {
    if raw.as_os_str().is_empty() {
        return Err(CliError::usage("Path must not be empty."));
    }
    if raw.is_absolute() {
        Ok(raw.to_path_buf())
    } else {
        let cwd = env::current_dir()
            .map_err(|e| CliError::io_db(format!("Could not read current directory: {e}")))?;
        Ok(cwd.join(raw))
    }
}

fn default_app_data_dir() -> Result<PathBuf, CliError> {
    #[cfg(windows)]
    {
        let appdata = env::var_os("APPDATA")
            .filter(|v| !v.is_empty())
            .ok_or_else(|| CliError::io_db("APPDATA environment variable is not set."))?;
        return Ok(PathBuf::from(appdata).join(APP_IDENTIFIER));
    }
    #[cfg(target_os = "macos")]
    {
        let home = env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .ok_or_else(|| CliError::io_db("HOME environment variable is not set."))?;
        return Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join(APP_IDENTIFIER));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(xdg).join(APP_IDENTIFIER));
        }
        let home = env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .ok_or_else(|| CliError::io_db("HOME environment variable is not set."))?;
        return Ok(PathBuf::from(home)
            .join(".local")
            .join("share")
            .join(APP_IDENTIFIER));
    }
}

fn resolve_db_location(global: &GlobalOpts) -> Result<DbLocation, CliError> {
    if let Some(ref db_arg) = global.db {
        return Ok(DbLocation {
            path: resolve_cli_path(db_arg)?,
            source: "flag:--db",
        });
    }
    if let Some(env_db) = env::var_os("PAGEMASTER_DB").filter(|v| !v.is_empty()) {
        return Ok(DbLocation {
            path: resolve_cli_path(Path::new(&env_db))?,
            source: "env:PAGEMASTER_DB",
        });
    }
    if let Some(env_dir) = env::var_os("PAGEMASTER_DATA_DIR").filter(|v| !v.is_empty()) {
        let root = resolve_cli_path(Path::new(&env_dir))?;
        return Ok(DbLocation {
            path: db_path(&root.join("app-data")),
            source: "env:PAGEMASTER_DATA_DIR",
        });
    }
    let data_dir = default_app_data_dir()?;
    Ok(DbLocation {
        path: db_path(&data_dir),
        source: "default",
    })
}

fn open_db_mutating(loc: &DbLocation) -> Result<Database, CliError> {
    let db = if loc.source == "env:PAGEMASTER_DATA_DIR" {
        Database::open_empty_review(&loc.path)
    } else {
        Database::open(&loc.path)
    };
    db.map_err(|e| CliError::io_db(format!("Failed to open database: {e}")))
}

fn open_existing_db(loc: &DbLocation) -> Result<Database, CliError> {
    if !loc.path.exists() {
        return Err(CliError::not_found(format!(
            "Database not found at {} (dry-run will not create it).",
            loc.path.display()
        )));
    }
    open_db_mutating(loc)
}

fn classify_db_error(msg: String) -> CliError {
    if msg == "Book not found."
        || msg == "Page not found."
        || msg == "Page not found in selected book."
    {
        CliError::not_found(msg)
    } else if msg.contains("is required")
        || msg.contains("must be")
        || msg.contains("read-only")
        || msg.contains("cannot")
        || msg.contains("empty")
        || msg.contains("plain text")
        || msg.contains("limit")
        || msg.contains("at most")
        || msg.contains("at least")
        || msg.contains("Choose an existing")
    {
        CliError::validation(msg)
    } else {
        CliError::io_db(msg)
    }
}

fn is_blank_text(text: &str) -> bool {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .is_empty()
}

fn has_markup(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.match_indices("javascript").any(|(index, matched)| {
        lower[index + matched.len()..]
            .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .starts_with(':')
    }) {
        return true;
    }
    lower.match_indices('<').any(|(index, _)| {
        let rest = &lower[index + 1..];
        let mut chars = rest.chars();
        match chars.next() {
            Some('/') => chars.next().is_some_and(|c| c.is_ascii_alphabetic()),
            Some(c) => c.is_ascii_alphabetic() || matches!(c, '!' | '?'),
            None => false,
        }
    })
}

fn validate_page_text_value(text: &str) -> Result<(), CliError> {
    if is_blank_text(text) {
        return Err(CliError::validation(
            "Story text cannot be blank.",
        ));
    }
    if text.len() > MAX_PAGE_TEXT_BYTES {
        return Err(CliError::validation(
            "Story text exceeds the 32 KiB limit for one page.",
        ));
    }
    if has_markup(text) {
        return Err(CliError::validation(
            "Use plain story text, without HTML or executable links.",
        ));
    }
    Ok(())
}

fn validate_image_file_path(path: &Path) -> Result<(u64, &'static str), CliError> {
    let meta = fs::metadata(path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            CliError::not_found(format!("Image file not found: {}", path.display()))
        } else {
            CliError::io_db(format!("Could not inspect image file {}: {e}", path.display()))
        }
    })?;
    if !meta.is_file() {
        return Err(CliError::validation(format!(
            "Image path is not a regular file: {}",
            path.display()
        )));
    }
    if meta.len() == 0 {
        return Err(CliError::validation("The selected image file is empty."));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(CliError::validation("Image file exceeds the 10 MiB limit."));
    }
    let file = File::open(path).map_err(|e| {
        CliError::io_db(format!("Could not open image file {}: {e}", path.display()))
    })?;
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| CliError::io_db(format!("Could not read image file: {e}")))?;
    let format = image::guess_format(&bytes).map_err(|_| {
        CliError::validation("Unsupported image format. Choose a PNG, JPG, or WebP image.")
    })?;
    let ext = match format {
        image::ImageFormat::Png => "png",
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::WebP => "webp",
        _ => {
            return Err(CliError::validation(
                "Unsupported image format. Choose a PNG, JPG, or WebP image.",
            ));
        }
    };
    image::load_from_memory_with_format(&bytes, format)
        .map_err(|_| CliError::validation("The selected file is not a valid image."))?;
    Ok((meta.len(), ext))
}

fn ensure_parent_dir(path: &Path) -> Result<(), CliError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| {
                CliError::io_db(format!(
                    "Could not create output directory {}: {e}",
                    parent.display()
                ))
            })?;
        }
    }
    Ok(())
}

fn dispatch(global: &GlobalOpts, subcommand: &str, args: &[String]) -> Result<(Value, String), CliError> {
    match subcommand {
        "list" => cmd_list(global, args),
        "inspect" => cmd_inspect(global, args),
        "validate" => cmd_validate(global, args),
        "create-book" => cmd_create_book(global, args),
        "add-page" => cmd_add_page(global, args),
        "update-page" => cmd_update_page(global, args),
        "attach-image" => cmd_attach_image(global, args),
        "import" => cmd_import(global, args),
        "import-offline-pack" => cmd_import_offline_pack(global,args),
        "apply-age-map" => cmd_apply_age_map(global, args),
        "export-pdf" => cmd_export_pdf(global, args),
        "export-epub" => cmd_export_epub(global, args),
        "export-backup" => cmd_export_backup(global, args),
        "manifest" => cmd_manifest(global, args),
        other => Err(CliError::usage(format!(
            "Unknown subcommand '{other}'. Run `{CLI_NAME} --help` for usage."
        ))),
    }
}

fn parse_flag_value<'a>(args: &'a [String], i: &mut usize, flag_name: &str) -> Result<String, CliError> {
    let cur = &args[*i];
    if let Some((_, val)) = cur.split_once('=') {
        *i += 1;
        return Ok(val.to_string());
    }
    let val = args
        .get(*i + 1)
        .ok_or_else(|| CliError::usage(format!("Missing value after `{flag_name}`.")))?;
    *i += 2;
    Ok(val.clone())
}

fn cmd_list(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut search: Option<String> = None;
    let mut age_band: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--search" || arg.starts_with("--search=") {
            search = Some(parse_flag_value(args, &mut i, "--search")?);
        } else if arg == "--age-band" || arg.starts_with("--age-band=") {
            age_band = Some(parse_flag_value(args, &mut i, "--age-band")?);
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `list`."
            )));
        }
    }

    if let Some(ref band) = age_band {
        if !AGE_BANDS.contains(&band.as_str()) {
            return Err(CliError::validation(format!(
                "Age band must be one of {}.",
                AGE_BANDS.join(", ")
            )));
        }
    }

    let loc = resolve_db_location(global)?;
    let books = if global.dry_run && !loc.path.exists() {
        Vec::new()
    } else {
        let db = if global.dry_run {
            open_existing_db(&loc)?
        } else {
            open_db_mutating(&loc)?
        };
        db.list_books().map_err(classify_db_error)?
    };

    let filtered: Vec<_> = books
        .into_iter()
        .filter(|b| {
            if let Some(ref band) = age_band {
                if &b.age_band != band {
                    return false;
                }
            }
            if let Some(ref q) = search {
                let q_lower = q.trim().to_ascii_lowercase();
                if !q_lower.is_empty() {
                    let hay_title = b.title.to_ascii_lowercase();
                    let hay_author = b.author.to_ascii_lowercase();
                    let hay_id = b.id.to_ascii_lowercase();
                    if !hay_title.contains(&q_lower)
                        && !hay_author.contains(&q_lower)
                        && !hay_id.contains(&q_lower)
                    {
                        return false;
                    }
                }
            }
            true
        })
        .collect();

    let count = filtered.len();
    let mut lines = vec![format!(
        "Books ({count}) in {} [{}]:",
        loc.path.display(),
        loc.source
    )];
    for b in &filtered {
        lines.push(format!(
            "  {}  \"{}\" by {} ({}, {} pages, trim={}{})",
            b.id,
            b.title,
            b.author,
            age_band_label(&b.age_band),
            b.page_count,
            b.trim,
            if b.is_sample { ", sample" } else { "" }
        ));
    }

    let mut data = json!({
        "db_path": loc.path.to_string_lossy(),
        "db_source": loc.source,
        "count": count,
        "books": filtered,
    });
    if global.dry_run {
        data["dry_run"] = json!(true);
    }
    Ok((data, lines.join("\n")))
}

fn cmd_inspect(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    if args.len() != 1 || args[0].starts_with('-') {
        return Err(CliError::usage(format!(
            "Usage: {CLI_NAME} inspect <book-id>"
        )));
    }
    let book_id = &args[0];
    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let bwp = db.get_book(book_id).map_err(classify_db_error)?;
    let illustrated_pages = bwp.pages.iter().filter(|p| p.image_file.is_some()).count();
    let narrated_pages = bwp.pages.iter().filter(|p| p.audio_file.is_some()).count();

    let mut lines = vec![
        format!("Book: {} ({})", bwp.book.title, bwp.book.id),
        format!(
            "Author: {} | Audience: {} | Trim: {} | Pages: {}/{} written | Illustrated: {} | Narrated: {}",
            bwp.book.author,
            age_band_label(&bwp.book.age_band),
            bwp.book.trim,
            bwp.book.written_pages,
            bwp.book.page_count,
            illustrated_pages,
            narrated_pages
        ),
    ];
    for p in &bwp.pages {
        let preview: String = p
            .text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(64)
            .collect();
        lines.push(format!(
            "  Page {} [{}] layout={} align={} size={} art={} audio={}: {}",
            p.position,
            p.id,
            p.layout,
            p.text_align,
            p.font_size,
            p.image_file.is_some(),
            p.audio_file.is_some(),
            if preview.is_empty() { "<empty>" } else { &preview }
        ));
    }

    let mut data = json!({
        "book": bwp.book,
        "pages": bwp.pages,
        "summary": {
            "page_count": bwp.book.page_count,
            "written_pages": bwp.book.written_pages,
            "illustrated_pages": illustrated_pages,
            "narrated_pages": narrated_pages,
        },
    });
    if global.dry_run {
        data["dry_run"] = json!(true);
    }
    Ok((data, lines.join("\n")))
}

fn cmd_validate(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut include_bleed = false;
    for arg in args {
        if arg == "--bleed" {
            include_bleed = true;
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `validate`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
        } else {
            return Err(CliError::usage(format!(
                "Unexpected positional argument '{arg}' in `validate`."
            )));
        }
    }
    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!("Usage: {CLI_NAME} validate <book-id> [--bleed]"))
    })?;

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let bwp = db.get_book(&book_id).map_err(classify_db_error)?;

    if let Err(pub_err) = validate_book_publication(&bwp) {
        return Err(CliError::preflight(format!(
            "Publication validation failed: {pub_err}"
        )));
    }

    let report = preflight_pdf(
        &db,
        &bwp,
        PdfExportOptions { include_bleed },
    )
    .map_err(CliError::preflight)?;

    if !report.ok_to_export {
        return Err(CliError::preflight(report.summary_error()));
    }

    let human = format!(
        "PASS: \"{}\" ({}) is valid for export (trim={}, bleed={}, warnings={}).",
        bwp.book.title,
        bwp.book.id,
        report.trim,
        report.include_bleed,
        report.warnings.len()
    );
    let mut data = json!({
        "ok_to_export": true,
        "publication_valid": true,
        "book_id": bwp.book.id,
        "preflight": report,
    });
    if global.dry_run {
        data["dry_run"] = json!(true);
    }
    Ok((data, human))
}

fn cmd_create_book(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut title: Option<String> = None;
    let mut author: Option<String> = None;
    let mut age_band = "4-7".to_string();
    let mut trim = TRIM_SQUARE_8X8.to_string();
    let mut page_count: i64 = PAGE_COUNT_MIN;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--title" || arg.starts_with("--title=") {
            title = Some(parse_flag_value(args, &mut i, "--title")?);
        } else if arg == "--author" || arg.starts_with("--author=") {
            author = Some(parse_flag_value(args, &mut i, "--author")?);
        } else if arg == "--age-band" || arg.starts_with("--age-band=") {
            age_band = parse_flag_value(args, &mut i, "--age-band")?;
        } else if arg == "--trim" || arg.starts_with("--trim=") {
            trim = parse_flag_value(args, &mut i, "--trim")?;
        } else if arg == "--pages" || arg.starts_with("--pages=") {
            let raw = parse_flag_value(args, &mut i, "--pages")?;
            page_count = raw.trim().parse::<i64>().map_err(|_| {
                CliError::usage(format!("Invalid integer for `--pages`: '{raw}'."))
            })?;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `create-book`."
            )));
        }
    }

    let title = title.ok_or_else(|| {
        CliError::usage(format!(
            "Missing required `--title`. Usage: {CLI_NAME} create-book --title <t> --author <a>"
        ))
    })?;
    let author = author.ok_or_else(|| {
        CliError::usage(format!(
            "Missing required `--author`. Usage: {CLI_NAME} create-book --title <t> --author <a>"
        ))
    })?;

    let input = NewBookInput {
        title,
        author,
        age_band,
        page_count,
        trim,
    };
    validate_input(&input).map_err(CliError::validation)?;

    let loc = resolve_db_location(global)?;
    if global.dry_run {
        let data = json!({
            "dry_run": true,
            "action": "create-book",
            "db_path": loc.path.to_string_lossy(),
            "input": input,
        });
        let human = format!(
            "[dry-run] Would create \"{}\" by {} ({}, {} pages, trim={}) in {}",
            input.title.trim(),
            input.author.trim(),
            age_band_label(&input.age_band),
            input.page_count,
            input.trim,
            loc.path.display()
        );
        return Ok((data, human));
    }

    let db = open_db_mutating(&loc)?;
    let created = db.create_book(&input).map_err(classify_db_error)?;
    let human = format!(
        "Created book {} (\"{}\", {} pages).",
        created.book.id, created.book.title, created.book.page_count
    );
    let data = json!({
        "book": created.book,
        "pages": created.pages,
    });
    Ok((data, human))
}

fn cmd_add_page(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut after: Option<String> = None;
    let mut text: Option<String> = None;
    let mut layout: Option<String> = None;
    let mut align: Option<String> = None;
    let mut size: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--after" || arg.starts_with("--after=") {
            after = Some(parse_flag_value(args, &mut i, "--after")?);
        } else if arg == "--text" || arg.starts_with("--text=") {
            text = Some(parse_flag_value(args, &mut i, "--text")?);
        } else if arg == "--layout" || arg.starts_with("--layout=") {
            layout = Some(parse_flag_value(args, &mut i, "--layout")?);
        } else if arg == "--align" || arg.starts_with("--align=") {
            align = Some(parse_flag_value(args, &mut i, "--align")?);
        } else if arg == "--size" || arg.starts_with("--size=") {
            size = Some(parse_flag_value(args, &mut i, "--size")?);
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `add-page`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `add-page`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} add-page <book-id> [--after <page-id>] [--text <t>] [--layout <l>] [--align <a>] [--size <s>]"
        ))
    })?;

    if let Some(ref l) = layout {
        validate_layout(l).map_err(CliError::validation)?;
    }
    if align.is_some() || size.is_some() {
        validate_formatting(
            align.as_deref().unwrap_or("left"),
            size.as_deref().unwrap_or("md"),
            "",
        )
        .map_err(CliError::validation)?;
    }
    if let Some(ref t) = text {
        validate_page_text_value(t)?;
    } else if layout.is_some() || align.is_some() || size.is_some() {
        return Err(CliError::validation(
            "Provide `--text` when setting `--layout`, `--align`, or `--size` on `add-page`.",
        ));
    }

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let existing = db.get_book(&book_id).map_err(classify_db_error)?;
    if existing.book.is_sample {
        return Err(CliError::validation("The sample book is read-only."));
    }
    if existing.book.page_count >= PAGE_COUNT_MAX {
        return Err(CliError::validation(format!(
            "Books can have at most {PAGE_COUNT_MAX} pages."
        )));
    }
    let target_pos = if let Some(ref after_id) = after {
        let found = existing
            .pages
            .iter()
            .find(|p| &p.id == after_id)
            .ok_or_else(|| CliError::not_found("Target `--after` page not found in book."))?;
        found.position + 1
    } else {
        existing.book.page_count + 1
    };

    if global.dry_run {
        let data = json!({
            "dry_run": true,
            "action": "add-page",
            "book_id": book_id,
            "target_position": target_pos,
            "after": after,
            "text": text,
            "layout": layout,
            "align": align,
            "size": size,
        });
        let human = format!(
            "[dry-run] Would add page at position {target_pos} to book {book_id}"
        );
        return Ok((data, human));
    }

    let mut updated = db.add_page(&book_id).map_err(classify_db_error)?;
    let new_page_id = updated
        .pages
        .iter()
        .max_by_key(|p| p.position)
        .map(|p| p.id.clone())
        .ok_or_else(|| CliError::io_db("Added page missing from updated book."))?;

    if after.is_some() {
        updated = db
            .move_page(&book_id, &new_page_id, target_pos)
            .map_err(classify_db_error)?;
    }

    let added_page_snapshot = updated
        .pages
        .iter()
        .find(|p| p.id == new_page_id)
        .cloned()
        .ok_or_else(|| CliError::io_db("Added page missing after reorder."))?;

    let final_page = if let Some(new_text) = text {
        db.save_page(&SavePageInput {
            id: book_id.clone(),
            page_id: new_page_id.clone(),
            original_text: added_page_snapshot.text.clone(),
            text: new_text,
            text_align: align.unwrap_or(added_page_snapshot.text_align),
            font_size: size.unwrap_or(added_page_snapshot.font_size),
            layout: layout.unwrap_or(added_page_snapshot.layout),
            image_alt: added_page_snapshot.image_alt,
            caption: added_page_snapshot.caption,
            image_fit: added_page_snapshot.image_fit,
        })
        .map_err(classify_db_error)?
    } else {
        added_page_snapshot
    };

    let final_book = db.get_book(&book_id).map_err(classify_db_error)?;
    let human = format!(
        "Added page {} at position {} in book {}.",
        final_page.id, final_page.position, final_book.book.id
    );
    let data = json!({
        "book": final_book.book,
        "page": final_page,
        "pages": final_book.pages,
    });
    Ok((data, human))
}

fn cmd_update_page(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut page_id: Option<String> = None;
    let mut text: Option<String> = None;
    let mut layout: Option<String> = None;
    let mut align: Option<String> = None;
    let mut size: Option<String> = None;
    let mut alt: Option<String> = None;
    let mut caption: Option<String> = None;
    let mut fit: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--text" || arg.starts_with("--text=") {
            text = Some(parse_flag_value(args, &mut i, "--text")?);
        } else if arg == "--layout" || arg.starts_with("--layout=") {
            layout = Some(parse_flag_value(args, &mut i, "--layout")?);
        } else if arg == "--align" || arg.starts_with("--align=") {
            align = Some(parse_flag_value(args, &mut i, "--align")?);
        } else if arg == "--size" || arg.starts_with("--size=") {
            size = Some(parse_flag_value(args, &mut i, "--size")?);
        } else if arg == "--alt" || arg.starts_with("--alt=") {
            alt = Some(parse_flag_value(args, &mut i, "--alt")?);
        } else if arg == "--caption" || arg.starts_with("--caption=") {
            caption = Some(parse_flag_value(args, &mut i, "--caption")?);
        } else if arg == "--fit" || arg.starts_with("--fit=") {
            fit = Some(parse_flag_value(args, &mut i, "--fit")?);
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `update-page`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else if page_id.is_none() {
            page_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected positional argument '{arg}' in `update-page`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} update-page <book-id> <page-id> [--text <t>] [--layout <l>] [--align <a>] [--size <s>] [--alt <alt>] [--caption <cap>] [--fit <fit>]"
        ))
    })?;
    let page_id = page_id.ok_or_else(|| {
        CliError::usage(format!(
            "Missing <page-id>. Usage: {CLI_NAME} update-page <book-id> <page-id> [options]"
        ))
    })?;

    if text.is_none()
        && layout.is_none()
        && align.is_none()
        && size.is_none()
        && alt.is_none()
        && caption.is_none()
        && fit.is_none()
    {
        return Err(CliError::usage(
            "Provide at least one field to update (`--text`, `--layout`, `--align`, `--size`, `--alt`, `--caption`, or `--fit`).",
        ));
    }

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let book = db.get_book(&book_id).map_err(classify_db_error)?;
    if book.book.is_sample {
        return Err(CliError::validation("The sample book is read-only."));
    }
    let page = book
        .pages
        .into_iter()
        .find(|p| p.id == page_id)
        .ok_or_else(|| CliError::not_found("Page not found."))?;

    let merged = SavePageInput {
        id: book_id.clone(),
        page_id: page_id.clone(),
        original_text: page.text.clone(),
        text: text.unwrap_or(page.text),
        text_align: align.unwrap_or(page.text_align),
        font_size: size.unwrap_or(page.font_size),
        layout: layout.unwrap_or(page.layout),
        image_alt: alt.unwrap_or(page.image_alt),
        caption: caption.unwrap_or(page.caption),
        image_fit: fit.unwrap_or(page.image_fit),
    };

    validate_page_text_value(&merged.text)?;
    validate_formatting(&merged.text_align, &merged.font_size, &merged.image_alt)
        .map_err(CliError::validation)?;
    validate_caption(&merged.caption).map_err(CliError::validation)?;
    validate_layout(&merged.layout).map_err(CliError::validation)?;
    validate_image_fit(&merged.image_fit).map_err(CliError::validation)?;

    if global.dry_run {
        let planned = Page {
            id: merged.page_id.clone(),
            position: page.position,
            text: merged.text,
            text_align: merged.text_align,
            font_size: merged.font_size,
            layout: merged.layout,
            image_file: page.image_file,
            image_alt: merged.image_alt,
            caption: merged.caption,
            image_fit: merged.image_fit,
            audio_file: page.audio_file,
        };
        let data = json!({
            "dry_run": true,
            "action": "update-page",
            "book_id": book_id,
            "page": planned,
        });
        let human = format!(
            "[dry-run] Would update page {} (position {}) in book {book_id}.",
            page_id, page.position
        );
        return Ok((data, human));
    }

    let saved = db.save_page(&merged).map_err(classify_db_error)?;
    let human = format!(
        "Updated page {} (position {}) in book {book_id}.",
        saved.id, saved.position
    );
    Ok((json!({ "page": saved }), human))
}

fn cmd_attach_image(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut is_cover = false;
    let mut page_id: Option<String> = None;
    let mut file: Option<String> = None;
    let mut alt: Option<String> = None;
    let mut caption: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--cover" {
            is_cover = true;
            i += 1;
        } else if arg == "--page" || arg.starts_with("--page=") {
            page_id = Some(parse_flag_value(args, &mut i, "--page")?);
        } else if arg == "--file" || arg.starts_with("--file=") {
            file = Some(parse_flag_value(args, &mut i, "--file")?);
        } else if arg == "--alt" || arg.starts_with("--alt=") {
            alt = Some(parse_flag_value(args, &mut i, "--alt")?);
        } else if arg == "--caption" || arg.starts_with("--caption=") {
            caption = Some(parse_flag_value(args, &mut i, "--caption")?);
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `attach-image`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `attach-image`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} attach-image <book-id> (--cover | --page <page-id>) --file <img-path> [--alt <alt>] [--caption <caption>]"
        ))
    })?;

    if is_cover && page_id.is_some() {
        return Err(CliError::usage(
            "Specify either `--cover` or `--page <page-id>`, not both.",
        ));
    }
    if !is_cover && page_id.is_none() {
        return Err(CliError::usage(
            "Specify either `--cover` or `--page <page-id>`.",
        ));
    }
    if is_cover && caption.is_some() {
        return Err(CliError::usage(
            "`--caption` is only supported with `--page <page-id>`, not `--cover`.",
        ));
    }
    let file_raw = file.ok_or_else(|| {
        CliError::usage("Missing required `--file <img-path>`.")
    })?;
    let img_path = resolve_cli_path(Path::new(&file_raw))?;
    let (img_bytes, img_ext) = validate_image_file_path(&img_path)?;

    if let Some(ref a) = alt {
        if is_cover {
            validate_cover_alt(a).map_err(CliError::validation)?;
        } else {
            validate_formatting("left", "md", a).map_err(CliError::validation)?;
        }
    }
    if let Some(ref c) = caption {
        validate_caption(c).map_err(CliError::validation)?;
    }

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let book_with_pages = db.get_book(&book_id).map_err(classify_db_error)?;
    if book_with_pages.book.is_sample {
        return Err(CliError::validation("The sample book is read-only."));
    }

    if let Some(ref pid) = page_id {
        let target_page = book_with_pages
            .pages
            .iter()
            .find(|p| &p.id == pid)
            .ok_or_else(|| CliError::not_found("Page not found."))?;
        if (alt.is_some() || caption.is_some()) && is_blank_text(&target_page.text) {
            return Err(CliError::validation(
                "Cannot set `--alt` or `--caption` while page story text is empty; update page text first or omit metadata flags.",
            ));
        }
    }

    if global.dry_run {
        let target_label = if is_cover {
            "cover".to_string()
        } else {
            format!("page:{}", page_id.as_deref().unwrap_or(""))
        };
        let data = json!({
            "dry_run": true,
            "action": "attach-image",
            "book_id": book_id,
            "target": target_label,
            "file": img_path.to_string_lossy(),
            "format": img_ext,
            "bytes": img_bytes,
            "alt": alt,
            "caption": caption,
        });
        let human = format!(
            "[dry-run] Would attach {} ({img_ext}, {img_bytes} B) to {target_label} in book {book_id}.",
            img_path.display()
        );
        return Ok((data, human));
    }

    if is_cover {
        let mut updated_book = db
            .set_cover_image(&book_id, &img_path)
            .map_err(classify_db_error)?;
        if let Some(new_alt) = alt {
            updated_book = db
                .update_book(&UpdateBookInput {
                    id: updated_book.id.clone(),
                    title: updated_book.title.clone(),
                    author: updated_book.author.clone(),
                    age_band: updated_book.age_band.clone(),
                    trim: updated_book.trim.clone(),
                    cover_color: updated_book.cover_color.clone(),
                    cover_alt: new_alt,
                    dedication: updated_book.dedication.clone(),
                    credits: updated_book.credits.clone(),
                })
                .map_err(classify_db_error)?;
        }
        let human = format!("Attached cover image to book {}.", updated_book.id);
        return Ok((json!({ "book": updated_book }), human));
    }

    let pid = page_id.expect("checked above");
    let mut updated_page = db
        .set_page_image(&book_id, &pid, &img_path)
        .map_err(classify_db_error)?;
    if alt.is_some() || caption.is_some() {
        updated_page = db
            .save_page(&SavePageInput {
                id: book_id.clone(),
                page_id: pid.clone(),
                original_text: updated_page.text.clone(),
                text: updated_page.text.clone(),
                text_align: updated_page.text_align.clone(),
                font_size: updated_page.font_size.clone(),
                layout: updated_page.layout.clone(),
                image_alt: alt.unwrap_or(updated_page.image_alt),
                caption: caption.unwrap_or(updated_page.caption),
                image_fit: updated_page.image_fit.clone(),
            })
            .map_err(classify_db_error)?;
    }
    let human = format!(
        "Attached image to page {} (position {}) in book {}.",
        updated_page.id, updated_page.position, book_id
    );
    Ok((json!({ "page": updated_page }), human))
}

fn validate_override_text(val: &str, max_chars: usize, label: &str) -> Result<String, CliError> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(CliError::validation(format!("{label} must not be empty.")));
    }
    if trimmed.chars().count() > max_chars {
        return Err(CliError::validation(format!(
            "{label} must be {max_chars} characters or fewer."
        )));
    }
    if has_markup(trimmed) {
        return Err(CliError::validation(format!(
            "{label} must be plain text, without HTML or executable links."
        )));
    }
    Ok(trimmed.to_string())
}

fn cmd_apply_age_map(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut map_arg: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if (arg == "--map" || arg.starts_with("--map=")) && map_arg.is_none() {
            map_arg = Some(parse_flag_value(args, &mut i, "--map")?);
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `apply-age-map`. Use one `--map <json>`."
            )));
        }
    }
    let raw_map = map_arg.ok_or_else(|| CliError::usage("Missing required `--map <json>`."))?;
    let map_path = resolve_cli_path(Path::new(&raw_map))?;
    let meta = fs::metadata(&map_path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            CliError::not_found(format!("Age-band map file not found: {}", map_path.display()))
        } else {
            CliError::io_db(format!(
                "Could not inspect age-band map {}: {e}",
                map_path.display()
            ))
        }
    })?;
    if !meta.is_file() {
        return Err(CliError::validation(format!(
            "Age-band map path is not a regular file: {}",
            map_path.display()
        )));
    }
    if meta.len() > MAX_PACKAGE_BYTES as u64 {
        return Err(CliError::validation(
            "Age-band map file exceeds the 4 MiB limit.",
        ));
    }
    let raw_bytes = fs::read(&map_path)
        .map_err(|e| CliError::io_db(format!("Could not read age-band map: {e}")))?;
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum AgeBandMapInput {
        Array(Vec<AgeBandMapEntry>),
        Wrapped { entries: Vec<AgeBandMapEntry> },
    }
    let parsed_map: AgeBandMapInput = serde_json::from_slice(&raw_bytes).map_err(|e| {
        CliError::validation(format!(
            "Could not parse age-band map JSON (expected array of AgeBandMapEntry or {{\"entries\": [...]}}): {e}"
        ))
    })?;
    let entries = match parsed_map {
        AgeBandMapInput::Array(v) => v,
        AgeBandMapInput::Wrapped { entries } => entries,
    };

    let loc = resolve_db_location(global)?;
    if !loc.path.exists() {
        return Err(CliError::not_found(format!(
            "Database not found at {} (apply-age-map will not create it).",
            loc.path.display()
        )));
    }
    let db = if global.dry_run {
        Database::open_read_only(&loc.path)
            .map_err(|e| CliError::io_db(format!("Failed to open database read-only: {e}")))?
    } else {
        open_db_mutating(&loc)?
    };
    let report = db
        .apply_age_band_map(&entries, global.dry_run)
        .map_err(|msg| {
            if msg == "Book not found." {
                CliError::not_found(msg)
            } else if msg.contains("mismatch")
                || msg.contains("Preimage")
                || msg.contains("Cannot remap")
            {
                CliError::preflight(msg)
            } else if msg.contains("empty")
                || msg.contains("exceeds maximum")
                || msg.contains("Duplicate")
                || msg.contains("Invalid")
                || msg.contains("audience_note")
            {
                CliError::validation(msg)
            } else {
                CliError::io_db(msg)
            }
        })?;
    let data = json!({
        "dry_run": report.dry_run,
        "db_path": loc.path.to_string_lossy(),
        "map_path": map_path.to_string_lossy(),
        "matched_count": report.matched_count,
        "changed_count": report.changed_count,
        "unchanged_count": report.unchanged_count,
        "changes": report.changes,
    });
    let human = if report.dry_run {
        format!(
            "[dry-run] Matched {} book(s): {} would change, {} unchanged (zero writes).",
            report.matched_count, report.changed_count, report.unchanged_count
        )
    } else {
        format!(
            "Applied age-band map to {} matched book(s): {} changed, {} unchanged.",
            report.matched_count, report.changed_count, report.unchanged_count
        )
    };
    Ok((data, human))
}

fn cmd_import_offline_pack(global:&GlobalOpts,args:&[String])->Result<(Value,String),CliError>{
    let mut descriptor:Option<String>=None;let mut archive:Option<String>=None;let mut i=0;
    while i<args.len(){
        let arg=&args[i];
        if (arg=="--descriptor"||arg.starts_with("--descriptor="))&&descriptor.is_none(){
            descriptor=Some(parse_flag_value(args,&mut i,"--descriptor")?);
        }else if (arg=="--archive"||arg.starts_with("--archive="))&&archive.is_none(){
            archive=Some(parse_flag_value(args,&mut i,"--archive")?);
        }else{return Err(CliError::usage("Use one --descriptor <local JSON> and one --archive <local .pagemaster>."));}
    }
    let desc=resolve_cli_path(Path::new(&descriptor.ok_or_else(||CliError::usage("Missing --descriptor local JSON."))?))?;
    let archive=resolve_cli_path(Path::new(&archive.ok_or_else(||CliError::usage("Missing --archive local .pagemaster."))?))?;
    if global.dry_run{
        let report=inspect_offline_pack_paths(&desc,&archive).map_err(CliError::preflight)?;
        return Ok((json!({"dry_run":true,"inspection":report}),"Verified selected archive identity only. No local book written; actual import parser validation still required.".into()));
    }
    let loc=resolve_db_location(global)?;
    let db=open_db_mutating(&loc)?;
    let book=import_offline_pack_from_paths(&db,&desc,&archive).map_err(CliError::preflight)?;
    let human=format!("Saved a local offline pack copy as {}. Original descriptor and archive retained by the user; no publication clearance.",book.book.id);
    Ok((json!({"book":book.book,"pages":book.pages,"publication_clearance":false,"local_reading_copy":true}),human))
}

fn cmd_import(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut epub_path: Option<String> = None;
    let mut backup_path: Option<String> = None;
    let mut pub_path: Option<String> = None;
    let mut title: Option<String> = None;
    let mut author: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--epub" || arg.starts_with("--epub=") {
            epub_path = Some(parse_flag_value(args, &mut i, "--epub")?);
        } else if arg == "--backup" || arg.starts_with("--backup=") {
            backup_path = Some(parse_flag_value(args, &mut i, "--backup")?);
        } else if arg == "--publication" || arg.starts_with("--publication=") {
            pub_path = Some(parse_flag_value(args, &mut i, "--publication")?);
        } else if arg == "--title" || arg.starts_with("--title=") {
            title = Some(parse_flag_value(args, &mut i, "--title")?);
        } else if arg == "--author" || arg.starts_with("--author=") {
            author = Some(parse_flag_value(args, &mut i, "--author")?);
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `import`."
            )));
        }
    }

    let source_count = usize::from(epub_path.is_some())
        + usize::from(backup_path.is_some())
        + usize::from(pub_path.is_some());
    if source_count != 1 {
        return Err(CliError::usage(format!(
            "Specify exactly one of `--epub <path>`, `--backup <path>`, or `--publication <path>`. Usage: {CLI_NAME} import (--epub <path> | --backup <path> | --publication <path>) [--title <t>] [--author <a>]"
        )));
    }

    let clean_title = match title {
        Some(ref t) => Some(validate_override_text(t, TITLE_MAX_CHARS, "Title")?),
        None => None,
    };
    let clean_author = match author {
        Some(ref a) => Some(validate_override_text(a, AUTHOR_MAX_CHARS, "Author")?),
        None => None,
    };

    let loc = resolve_db_location(global)?;

    if let Some(raw_epub) = epub_path {
        let path = resolve_cli_path(Path::new(&raw_epub))?;
        if !path.exists() {
            return Err(CliError::not_found(format!(
                "EPUB file not found: {}",
                path.display()
            )));
        }
        let (report, prepared) = inspect_epub_for_import(&path).map_err(CliError::preflight)?;
        if !report.can_commit {
            return Err(CliError::preflight(format!(
                "EPUB failed fidelity validation: {}",
                report.warnings.join(" ")
            )));
        }

        if global.dry_run {
            let data = json!({
                "dry_run": true,
                "action": "import-epub",
                "db_path": loc.path.to_string_lossy(),
                "source": path.to_string_lossy(),
                "report": report,
            });
            let human = format!(
                "[dry-run] Would import EPUB \"{}\" by {} ({} pages) into {}",
                clean_title.as_deref().unwrap_or(&report.title),
                clean_author.as_deref().unwrap_or(&report.author),
                report.pages.len(),
                loc.path.display()
            );
            return Ok((data, human));
        }

        let db = open_db_mutating(&loc)?;
        let data_dir = loc.path.parent().unwrap_or_else(|| Path::new("."));
        let overrides = EpubCommitOverrides {
            title: clean_title,
            author: clean_author,
            age_band: None,
            trim: None,
        };
        let imported = commit_epub_import_to_db(
            &db,
            &prepared,
            &report.archive_sha256,
            Some(overrides),
            data_dir,
        )
        .map_err(classify_db_error)?;
        let human = format!(
            "Imported EPUB as book {} (\"{}\", {} pages).",
            imported.book.id, imported.book.title, imported.book.page_count
        );
        return Ok((
            json!({
                "book": imported.book,
                "pages": imported.pages,
                "report": report,
            }),
            human,
        ));
    }

    if let Some(raw_backup) = backup_path {
        let path = resolve_cli_path(Path::new(&raw_backup))?;
        let meta = fs::metadata(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                CliError::not_found(format!("Backup file not found: {}", path.display()))
            } else {
                CliError::io_db(format!("Could not inspect backup {}: {e}", path.display()))
            }
        })?;
        if !meta.is_file() {
            return Err(CliError::validation(format!(
                "Backup path is not a regular file: {}",
                path.display()
            )));
        }
        if meta.len() > MAX_ARCHIVE_BYTES {
            return Err(CliError::preflight("Backup file exceeds the 150 MiB limit."));
        }

        if global.dry_run {
            let mut head = [0u8; 4];
            let mut f = File::open(&path)
                .map_err(|e| CliError::io_db(format!("Could not open backup: {e}")))?;
            let n = f
                .read(&mut head)
                .map_err(|e| CliError::io_db(format!("Could not read backup: {e}")))?;
            let kind = if n >= 4 && (&head == b"PK\x03\x04" || &head == b"PK\x05\x06") {
                "pagemaster-archive"
            } else {
                "json-or-legacy"
            };
            let data = json!({
                "dry_run": true,
                "action": "import-backup",
                "db_path": loc.path.to_string_lossy(),
                "source": path.to_string_lossy(),
                "bytes": meta.len(),
                "detected_format": kind,
            });
            let human = format!(
                "[dry-run] Would import backup {} ({kind}, {} B) into {}",
                path.display(),
                meta.len(),
                loc.path.display()
            );
            return Ok((data, human));
        }

        let db = open_db_mutating(&loc)?;
        let mut imported = import_book_backup_from_path(&db, &path).map_err(CliError::preflight)?;
        if clean_title.is_some() || clean_author.is_some() {
            let updated_book = db
                .update_book(&UpdateBookInput {
                    id: imported.book.id.clone(),
                    title: clean_title.unwrap_or_else(|| imported.book.title.clone()),
                    author: clean_author.unwrap_or_else(|| imported.book.author.clone()),
                    age_band: imported.book.age_band.clone(),
                    trim: imported.book.trim.clone(),
                    cover_color: imported.book.cover_color.clone(),
                    cover_alt: imported.book.cover_alt.clone(),
                    dedication: imported.book.dedication.clone(),
                    credits: imported.book.credits.clone(),
                })
                .map_err(classify_db_error)?;
            imported.book = updated_book;
        }
        let human = format!(
            "Imported backup as book {} (\"{}\", {} pages).",
            imported.book.id, imported.book.title, imported.book.page_count
        );
        return Ok((
            json!({
                "book": imported.book,
                "pages": imported.pages,
            }),
            human,
        ));
    }

    let raw_pub = pub_path.expect("checked source_count == 1");
    let path = resolve_cli_path(Path::new(&raw_pub))?;
    let meta = fs::metadata(&path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            CliError::not_found(format!("Publication file not found: {}", path.display()))
        } else {
            CliError::io_db(format!("Could not inspect publication {}: {e}", path.display()))
        }
    })?;
    if !meta.is_file() {
        return Err(CliError::validation(format!(
            "Publication path is not a regular file: {}",
            path.display()
        )));
    }
    if meta.len() > MAX_PACKAGE_BYTES as u64 {
        return Err(CliError::preflight("Publication file exceeds the 4 MiB limit."));
    }

    if global.dry_run {
        let raw_bytes = fs::read(&path)
            .map_err(|e| CliError::io_db(format!("Could not read publication: {e}")))?;
        let parsed: Value = serde_json::from_slice(&raw_bytes)
            .map_err(|e| CliError::preflight(format!("Could not parse publication JSON: {e}")))?;
        if parsed.get("format").and_then(|v| v.as_str()) != Some("pagemaster-publication") {
            return Err(CliError::preflight(
                "This file is not a PageMaster publication package.",
            ));
        }
        let data = json!({
            "dry_run": true,
            "action": "import-publication",
            "db_path": loc.path.to_string_lossy(),
            "source": path.to_string_lossy(),
            "publication_title": parsed.get("title").cloned().unwrap_or(Value::Null),
            "publication_author": parsed.get("author").cloned().unwrap_or(Value::Null),
        });
        let human = format!(
            "[dry-run] Would import publication {} into {}",
            path.display(),
            loc.path.display()
        );
        return Ok((data, human));
    }

    let db = open_db_mutating(&loc)?;
    let mut imported =
        import_book_publication_from_path(&db, &path).map_err(CliError::preflight)?;
    if clean_title.is_some() || clean_author.is_some() {
        let updated_book = db
            .update_book(&UpdateBookInput {
                id: imported.book.id.clone(),
                title: clean_title.unwrap_or_else(|| imported.book.title.clone()),
                author: clean_author.unwrap_or_else(|| imported.book.author.clone()),
                age_band: imported.book.age_band.clone(),
                trim: imported.book.trim.clone(),
                cover_color: imported.book.cover_color.clone(),
                cover_alt: imported.book.cover_alt.clone(),
                dedication: imported.book.dedication.clone(),
                credits: imported.book.credits.clone(),
            })
            .map_err(classify_db_error)?;
        imported.book = updated_book;
    }
    let human = format!(
        "Imported publication as book {} (\"{}\", {} pages).",
        imported.book.id, imported.book.title, imported.book.page_count
    );
    Ok((
        json!({
            "book": imported.book,
            "pages": imported.pages,
        }),
        human,
    ))
}

fn cmd_export_pdf(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut out: Option<String> = None;
    let mut include_bleed = false;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--out" || arg.starts_with("--out=") {
            out = Some(parse_flag_value(args, &mut i, "--out")?);
        } else if arg == "--bleed" {
            include_bleed = true;
            i += 1;
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `export-pdf`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `export-pdf`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} export-pdf <book-id> --out <path> [--bleed]"
        ))
    })?;
    let out_raw = out.ok_or_else(|| {
        CliError::usage("Missing required `--out <path>`.")
    })?;
    let out_path = resolve_cli_path(Path::new(&out_raw))?;

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let book = db.get_book(&book_id).map_err(classify_db_error)?;
    validate_book_publication(&book).map_err(CliError::preflight)?;

    let options = PdfExportOptions { include_bleed };
    let report = preflight_pdf(&db, &book, options).map_err(CliError::preflight)?;
    if !report.ok_to_export {
        return Err(CliError::preflight(report.summary_error()));
    }

    if global.dry_run {
        let data = json!({
            "dry_run": true,
            "action": "export-pdf",
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "include_bleed": include_bleed,
            "preflight": report,
        });
        let human = format!(
            "[dry-run] Would export PDF for \"{}\" to {} (bleed={include_bleed}).",
            book.book.title,
            out_path.display()
        );
        return Ok((data, human));
    }

    ensure_parent_dir(&out_path)?;
    save_pdf_to_path_with_options(&db, &book, &out_path, options).map_err(CliError::preflight)?;
    let bytes = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    let human = format!(
        "Exported PDF ({bytes} B) for \"{}\" to {}.",
        book.book.title,
        out_path.display()
    );
    Ok((
        json!({
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "bytes": bytes,
            "include_bleed": include_bleed,
            "preflight": report,
        }),
        human,
    ))
}

fn cmd_export_epub(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut out: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--out" || arg.starts_with("--out=") {
            out = Some(parse_flag_value(args, &mut i, "--out")?);
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `export-epub`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `export-epub`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} export-epub <book-id> --out <path>"
        ))
    })?;
    let out_raw = out.ok_or_else(|| CliError::usage("Missing required `--out <path>`."))?;
    let out_path = resolve_cli_path(Path::new(&out_raw))?;

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let book = db.get_book(&book_id).map_err(classify_db_error)?;
    validate_book_publication(&book).map_err(CliError::preflight)?;

    if global.dry_run {
        let data = json!({
            "dry_run": true,
            "action": "export-epub",
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "page_count": book.pages.len(),
        });
        let human = format!(
            "[dry-run] Would export EPUB for \"{}\" to {}.",
            book.book.title,
            out_path.display()
        );
        return Ok((data, human));
    }

    ensure_parent_dir(&out_path)?;
    export_book_epub_to_path(&db, &book, &out_path).map_err(CliError::preflight)?;
    let bytes = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    let human = format!(
        "Exported EPUB ({bytes} B) for \"{}\" to {}.",
        book.book.title,
        out_path.display()
    );
    Ok((
        json!({
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "bytes": bytes,
        }),
        human,
    ))
}

fn cmd_export_backup(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    let mut book_id: Option<String> = None;
    let mut out: Option<String> = None;
    let mut allow_private_unencrypted=false;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--out" || arg.starts_with("--out=") {
            out = Some(parse_flag_value(args, &mut i, "--out")?);
        } else if arg=="--allow-private-unencrypted" {
            allow_private_unencrypted=true;i+=1;
        } else if arg.starts_with('-') {
            return Err(CliError::usage(format!(
                "Unexpected flag '{arg}' in `export-backup`."
            )));
        } else if book_id.is_none() {
            book_id = Some(arg.clone());
            i += 1;
        } else {
            return Err(CliError::usage(format!(
                "Unexpected argument '{arg}' in `export-backup`."
            )));
        }
    }

    let book_id = book_id.ok_or_else(|| {
        CliError::usage(format!(
            "Usage: {CLI_NAME} export-backup <book-id> --out <path>"
        ))
    })?;
    let out_raw = out.ok_or_else(|| CliError::usage("Missing required `--out <path>`."))?;
    let out_path = resolve_cli_path(Path::new(&out_raw))?;

    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let book = db.get_book(&book_id).map_err(classify_db_error)?;
    let private=db.get_private_edition_meta(&book_id).map_err(classify_db_error)?.is_some();
    validate_book_backup(&book, private).map_err(CliError::preflight)?;
    if private && !allow_private_unencrypted {
        return Err(CliError::preflight("Private backup contains unencrypted personal content. Explicitly pass --allow-private-unencrypted and choose a local destination."));
    }

    if global.dry_run {
        let data = json!({
            "dry_run": true,
            "action": "export-backup",
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "page_count": book.pages.len(),
            "private_unencrypted": private,
        });
        let human=if private{format!("[dry-run] Would write private unencrypted backup to {}.",out_path.display())}else{format!("[dry-run] Would export .pagemaster backup for \"{}\" to {}.",book.book.title,out_path.display())};
        return Ok((data, human));
    }

    if !private {ensure_parent_dir(&out_path)?;}
    export_book_backup_to_path(&db, &book, &out_path).map_err(CliError::preflight)?;
    let bytes = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    let human=if private{format!("Exported private unencrypted backup ({bytes} B); keep local.")}else{format!("Exported .pagemaster backup ({bytes} B) for \"{}\" to {}.",book.book.title,out_path.display())};
    Ok((
        json!({
            "book_id": book.book.id,
            "out": out_path.to_string_lossy(),
            "bytes": bytes,
            "private_unencrypted": private,
        }),
        human,
    ))
}

fn cmd_manifest(global: &GlobalOpts, args: &[String]) -> Result<(Value, String), CliError> {
    if args.len() != 1 || args[0].starts_with('-') {
        return Err(CliError::usage(format!(
            "Usage: {CLI_NAME} manifest <book-id>"
        )));
    }
    let book_id = &args[0];
    let loc = resolve_db_location(global)?;
    let db = if global.dry_run {
        open_existing_db(&loc)?
    } else {
        open_db_mutating(&loc)?
    };
    let bwp: BookWithPages = db.get_book(book_id).map_err(classify_db_error)?;

    let cover_bytes = db
        .read_cover_image_bytes(&bwp.book.id)
        .map_err(classify_db_error)?;
    let cover_asset = ManifestAssetCover {
        present: cover_bytes.is_some(),
        image_file: bwp.book.cover_image.clone(),
        mime: cover_bytes.as_ref().map(|(m, _)| m.clone()),
        bytes: cover_bytes.as_ref().map(|(_, b)| b.len()),
    };

    let mut page_assets = Vec::with_capacity(bwp.pages.len());
    for page in &bwp.pages {
        let img = db
            .read_page_image_bytes(&bwp.book.id, &page.id)
            .map_err(classify_db_error)?;
        let aud = db
            .read_page_audio_bytes(&bwp.book.id, &page.id)
            .map_err(classify_db_error)?;
        page_assets.push(ManifestAssetPage {
            page_id: page.id.clone(),
            position: page.position,
            image_present: img.is_some(),
            image_file: page.image_file.clone(),
            image_mime: img.as_ref().map(|(m, _)| m.clone()),
            image_bytes: img.as_ref().map(|(_, b)| b.len()),
            audio_present: aud.is_some(),
            audio_file: page.audio_file.clone(),
            audio_mime: aud.as_ref().map(|(m, _)| m.clone()),
            audio_bytes: aud.as_ref().map(|(_, b)| b.len()),
        });
    }

    let assets = ManifestAssets {
        cover: cover_asset,
        pages: page_assets,
    };

    let validation = match validate_book_publication(&bwp) {
        Ok(()) => {
            let preflight = preflight_pdf(&db, &bwp, PdfExportOptions::default()).ok();
            ManifestValidation {
                publication_valid: true,
                publication_error: None,
                preflight,
            }
        }
        Err(e) => ManifestValidation {
            publication_valid: false,
            publication_error: Some(e),
            preflight: None,
        },
    };

    let human = format!(
        "Manifest for \"{}\" ({}): {} pages, valid={}.",
        bwp.book.title,
        bwp.book.id,
        bwp.pages.len(),
        validation.publication_valid
    );
    let mut data = json!({
        "book": bwp.book,
        "pages": bwp.pages,
        "assets": assets,
        "validation": validation,
    });
    if global.dry_run {
        data["dry_run"] = json!(true);
    }
    Ok((data, human))
}

fn global_help() -> String {
    format!(
        "{CLI_NAME} {CLI_VERSION} — Headless PageMaster Studio CLI & MX Automation

USAGE:
  {CLI_NAME} [GLOBAL OPTIONS] <SUBCOMMAND> [ARGS]

GLOBAL OPTIONS (accepted before or after subcommand):
  --db <path>        SQLite database path (overrides PAGEMASTER_DB & PAGEMASTER_DATA_DIR)
  --json             Emit structured JSON envelope {{ \"ok\", \"command\", \"data\" | \"error\" }}
  --dry-run          Validate inputs/paths/DB state without mutating SQLite or writing files
  -h, --help         Show global or per-subcommand help
  -V, --version      Show version information

ENVIRONMENT:
  PAGEMASTER_DB         Explicit SQLite file path (used when --db is omitted)
  PAGEMASTER_DATA_DIR   Isolated root directory (<dir>/app-data/pagemaster.db)

SUBCOMMANDS:
  list           List books [--search <q>] [--age-band <band>]
  inspect        Inspect a book and its ordered pages <book-id>
  validate       Run publication validation & PDF preflight <book-id> [--bleed]
  create-book    Create a new book --title <t> --author <a> [--age-band <b>] [--trim <t>] [--pages <n>]
  add-page       Add a page <book-id> [--after <page-id>] [--text <t>] [--layout <l>] [--align <a>] [--size <s>]
  update-page    Update page text/layout/metadata <book-id> <page-id> [options]
  attach-image   Attach cover or page illustration <book-id> (--cover | --page <page-id>) --file <img-path>
  import         Import (--epub <path> | --backup <path> | --publication <path>) [--title <t>] [--author <a>]
  import-offline-pack  Verify and import local descriptor and archive --descriptor <json> --archive <pagemaster>
  apply-age-map  Apply preimage-checked age-band mapping --map <json> [--dry-run]
  export-pdf     Export print-ready PDF <book-id> --out <path> [--bleed]
  export-epub    Export EPUB 3 eBook <book-id> --out <path>
  export-backup  Export .pagemaster ZIP backup <book-id> --out <path> [--allow-private-unencrypted]
  manifest       Emit stable JSON publication manifest <book-id>

EXIT CODES:
  0  Success
  2  Usage, invalid arguments, or validation error
  3  Book, page, database, or input file not found
  4  Preflight, fidelity, or export failure
  5  I/O or database failure

VALID VALUES:
  --age-band : {}
  --trim     : {}
  --layout   : {}
  --align    : {}
  --size     : {}
  --fit      : {}
  --pages    : {PAGE_COUNT_MIN}..={PAGE_COUNT_MAX}",
        AGE_BANDS.join(", "),
        TRIMS.join(", "),
        PAGE_LAYOUTS.join(", "),
        TEXT_ALIGNS.join(", "),
        FONT_SIZES.join(", "),
        IMAGE_FITS.join(", "),
    )
}

fn subcommand_help(subcommand: &str) -> Option<String> {
    let text = match subcommand {
        "list" => format!(
            "USAGE:\n  {CLI_NAME} list [--search <q>] [--age-band <band>]\n\nList books in the target library, optionally filtered by search query or age band ({}).",
            AGE_BANDS.join(", ")
        ),
        "inspect" => format!(
            "USAGE:\n  {CLI_NAME} inspect <book-id>\n\nInspect full book metadata, page UUIDs, layouts, and asset flags."
        ),
        "validate" => format!(
            "USAGE:\n  {CLI_NAME} validate <book-id> [--bleed]\n\nRun publication validation and PDF preflight checks. Exits with code 4 if `!ok_to_export`."
        ),
        "create-book" => format!(
            "USAGE:\n  {CLI_NAME} create-book --title <t> --author <a> [--age-band <band>] [--trim <trim>] [--pages <n>]\n\nDefaults: --age-band 4-7, --trim {TRIM_SQUARE_8X8}, --pages {PAGE_COUNT_MIN}.\nTrims: {}. Age bands: {}.",
            TRIMS.join(", "),
            AGE_BANDS.join(", ")
        ),
        "add-page" => format!(
            "USAGE:\n  {CLI_NAME} add-page <book-id> [--after <page-id>] [--text <t>] [--layout <l>] [--align <a>] [--size <s>]\n\nAppend a page (or insert after <page-id>). Setting --layout/--align/--size requires --text."
        ),
        "update-page" => format!(
            "USAGE:\n  {CLI_NAME} update-page <book-id> <page-id> [--text <t>] [--layout <l>] [--align <a>] [--size <s>] [--alt <alt>] [--caption <cap>] [--fit <fit>]\n\nUpdate one or more fields on an existing page atomically."
        ),
        "attach-image" => format!(
            "USAGE:\n  {CLI_NAME} attach-image <book-id> (--cover | --page <page-id>) --file <img-path> [--alt <alt>] [--caption <caption>]\n\nAttach a PNG, JPG, or WebP illustration (<= 10 MiB) to the cover or a story page."
        ),
        "import" => format!(
            "USAGE:\n  {CLI_NAME} import (--epub <path> | --backup <path> | --publication <path>) [--title <t>] [--author <a>]\n\nImport an EPUB 3/2 book (with fidelity check), a .pagemaster v2/v3 backup, or a v1 .json publication."
        ),
        "import-offline-pack" => format!("USAGE:\n  {CLI_NAME} import-offline-pack --descriptor <local JSON> --archive <local .pagemaster>\n\nExact title/edition/size/SHA and safe publication archive; one new local copy only, no rights grant. Dry-run verifies archive identity without creating a book."),
        "apply-age-map" => format!("USAGE:\n  {CLI_NAME} apply-age-map --map <json> [--db <path>] [--dry-run] [--json]\n\nTransactionally apply explicit, preimage-checked `books.age_band` updates from a JSON array of AgeBandMapEntry objects or a wrapped `{{\"entries\": [...]}}` object. Rejects sample books, duplicates, invalid bands ({}), and title/age mismatches. Updates only `age_band` and `updated_at`. Dry-run opens SQLite read-only and makes zero writes.", AGE_BANDS.join(", ")),
        "export-pdf" => format!(
            "USAGE:\n  {CLI_NAME} export-pdf <book-id> --out <path> [--bleed]\n\nRun PDF preflight and write a print-ready PDF matching the book's trim size."
        ),
        "export-epub" => format!(
            "USAGE:\n  {CLI_NAME} export-epub <book-id> --out <path>\n\nExport a valid EPUB 3 package with cover, layout CSS, and embedded illustrations."
        ),
        "export-backup" => format!(
            "USAGE:\n  {CLI_NAME} export-backup <book-id> --out <path>\n\nExport a lossless .pagemaster v3 ZIP backup including images, audio, and metadata."
        ),
        "manifest" => format!(
            "USAGE:\n  {CLI_NAME} manifest <book-id>\n\nEmit a stable publication manifest containing `book`, `pages`, `assets`, and `validation`."
        ),
        _ => return None,
    };
    Some(text)
}
