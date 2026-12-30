//! `.pagemaster` v3 ZIP archive backup & restore (zero network).
//!
//! Includes book metadata, pages, cover/page images, audio, private reader
//! notes/ink, and optional sidecar metadata (studio provider config, scene
//! prompt notes, narration revision metadata, artwork provenance assignments,
//! and scene reference boards). Excludes the per-library `bundle_import_ledger`.
//! Still imports older v2 `.pagemaster` archives and legacy v1 `.json`
//! publications without creating sidecar tables.
//!
//! Archive layout:
//! - `manifest.json` (`Deflated`, max 4 MiB)
//! - `assets/cover.<ext>` (`Stored`, optional, max 10 MiB)
//! - `assets/<page_uuid>.<ext>` (`Stored`, optional per page, max 10 MiB)
//! - `assets/<page_uuid>-audio.<ext>` (`Stored`, optional per page, max 15 MiB)
//!
//! Import auto-detects `.pagemaster` ZIP vs legacy v1 `.json` publications and
//! enforces strict security limits before touching disk or SQLite.

use crate::asset_library::{ASSET_ROLES, LABEL_MAX, META_MAX};
use crate::db::{
    ArchiveArtworkAssignmentImport, ArchiveBackupSidecar, ArchiveBookImport,
    ArchiveNarrationMetaImport, ArchivePageImport, ArchiveReaderStateImport,
    ArchiveSceneReferenceImport, ArchivePrivateEdition, Database, MAX_AUDIO_BYTES, MAX_IMAGE_BYTES, MAX_PAGE_TEXT_BYTES,
    SCENE_REFERENCE_ROLES, audio_ext_for_mime, ext_for_mime, is_safe_asset_filename,
    validate_audio_bytes, validate_image_bytes, write_file_atomic,
};
use crate::models::{
    AGE_BANDS, AUTHOR_MAX_CHARS, BookWithPages, MAX_READER_INK_BYTES, PAGE_COUNT_MAX,
    PAGE_COUNT_MIN, READER_NOTE_MAX_CHARS, TITLE_MAX_CHARS, validate_caption, validate_cover_alt,
    validate_cover_color, validate_credits, validate_dedication, validate_formatting,
    validate_image_fit, validate_layout, validate_trim,
};
use crate::publication::{
    self, MAX_PACKAGE_BYTES, MAX_TIMESTAMP_LEN, blank, contains_markup, valid_identifier,
};
use crate::studio::{self, IllustrationSettings, SaveIllustrationSettingsInput, ScenePromptNote};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Cursor, Read, Write};
use std::path::Path;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub(crate) const ARCHIVE_FORMAT_ID: &str = "pagemaster-archive";
pub(crate) const ARCHIVE_FORMAT_VERSION: u8 = 3;
// Distinct format ID prevents older readers and the public web uploader from
// interpreting a private edition as an ordinary shareable archive.
const PRIVATE_ARCHIVE_FORMAT_ID: &str = "pagemaster-private-edition-backup";
const PRIVATE_ARCHIVE_FORMAT_VERSION: u8 = 1;
pub(crate) const ARCHIVE_LEGACY_ZIP_VERSION: u8 = 2;
pub(crate) const MAX_ARCHIVE_BYTES: usize = 150 * 1024 * 1024;
pub(crate) const MAX_ZIP_ENTRIES: usize = 196;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveNarrationMeta {
    page_id: String,
    text_sha256: String,
    source_kind: String,
    #[serde(default)]
    voice_name: String,
    #[serde(default)]
    speech_rate: i32,
    #[serde(default)]
    created_at: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    timings_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveArtworkAssignment {
    target_key: String,
    sha256: String,
    label: String,
    role: String,
    #[serde(default)]
    source_note: String,
    provenance: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveSceneReference {
    target_key: String,
    role: String,
    asset_id: String,
    sha256: String,
    label: String,
    #[serde(default)]
    source_note: String,
    provenance: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchiveSidecar {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    studio_config: Option<IllustrationSettings>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    scene_prompts: Vec<ScenePromptNote>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    narration_meta: Vec<ArchiveNarrationMeta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    artwork_assignments: Vec<ArchiveArtworkAssignment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    scene_references: Vec<ArchiveSceneReference>,
}

// Legacy Kokoro backups can record why no timing was produced. This is
// archival metadata only, never evidence for synchronized playback.
fn valid_unavailable_marker(raw: &str) -> bool {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Marker {
        version: u8,
        mode: String,
        reason: String,
    }

    // Parse the original object so duplicate fields cannot disappear into a Value.
    if raw.len() > crate::tts::MAX_TIMINGS_JSON_BYTES {
        return false;
    }
    let Ok(marker) = serde_json::from_str::<Marker>(raw) else {
        return false;
    };
    marker.version == 1
        && marker.mode == "unavailable"
        && !marker.reason.trim().is_empty()
        && marker.reason.len() <= 256
        && !marker.reason.chars().any(char::is_control)
        && !contains_markup(&marker.reason)
}

fn is_lower_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate_sidecar_label(label: &str, what: &str) -> Result<(), String> {
    if label.trim().is_empty()
        || label.chars().count() > LABEL_MAX
        || label.contains('/')
        || label.contains('\\')
        || label.contains('\0')
    {
        return Err(format!("Backup {what} has an invalid label."));
    }
    Ok(())
}

fn validate_scene_target_key(target_key: &str, seen_page_ids: &HashSet<&str>, what: &str) -> Result<(), String> {
    if target_key == "cover:" {
        return Ok(());
    }
    if let Some(pid) = target_key.strip_prefix("page:") {
        if seen_page_ids.contains(pid) {
            return Ok(());
        }
    }
    Err(format!("Backup {what} references an unknown target: {target_key}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveReaderState {
    page_key: String,
    #[serde(default)]
    note_text: String,
    #[serde(default = "default_ink_json")]
    ink_json: String,
}

fn default_ink_json() -> String {
    "[]".to_string()
}

// FlatReader saves one locator in note_text, not a note on a page named pm-bookmark.
pub(crate) const BOOKMARK_PAGE_KEY: &str = "pm-bookmark";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArchiveBookmark {
    version: u8,
    page_id: String,
    page_position: usize,
    word_index: usize,
    updated_at: u64,
}

impl ArchiveBookmark {
    fn parse(raw: &str, pages: &[ArchivePageImport]) -> Result<Self, &'static str> {
        const INVALID: &str = "Invalid backup reader bookmark.";
        // Serde also accepts positional arrays for structs. Only accept the reader's object.
        if !raw.trim_start().starts_with('{') {
            return Err(INVALID);
        }
        let bookmark: Self = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if bookmark.version != 1 || bookmark.updated_at > 8_640_000_000_000_000 {
            return Err(INVALID);
        }
        if bookmark.page_id == "cover" {
            return (bookmark.page_position == 0 && bookmark.word_index == 0)
                .then_some(bookmark)
                .ok_or(INVALID);
        }
        let index = bookmark.page_position.checked_sub(1).ok_or(INVALID)?;
        let page = pages.get(index).filter(|p| p.id == bookmark.page_id).ok_or(INVALID)?;
        // The reader numbers words across runs, including adjacent bold/italic runs.
        use crate::richtext::Block;
        let words = crate::richtext::parse_blocks(&page.text)
            .into_iter()
            .flat_map(|block| match block {
                Block::Heading(runs) | Block::Paragraph(runs) => runs,
            })
            // Match JavaScript /\s+/ (BOM is whitespace, next-line U+0085 is not).
            .map(|run| {
                run.text
                    .split(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
                    .filter(|part| !part.is_empty())
                    .count()
            })
            .sum::<usize>();
        if bookmark.word_index >= words {
            return Err(INVALID);
        }
        Ok(bookmark)
    }

    pub(crate) fn remapped_json(&self, ids: &HashMap<String, String>) -> Result<String, &'static str> {
        let mut mapped = self.clone();
        if self.page_id != "cover" {
            mapped.page_id = ids.get(&self.page_id).ok_or("Missing bookmark page.")?.clone();
        }
        serde_json::to_string(&mapped).map_err(|_| "Could not restore reader bookmark.")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveManifest {
    format: String,
    version: u8,
    book: ArchiveBookMeta,
    pages: Vec<ArchivePageMeta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    reader_state: Vec<ArchiveReaderState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sidecar: Option<ArchiveSidecar>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_edition: Option<ArchivePrivateEdition>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    reference_assets: std::collections::BTreeMap<String,String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchiveBookMeta {
    id: String,
    title: String,
    author: String,
    age_band: String,
    trim: String,
    cover_color: String,
    cover_image: Option<String>,
    cover_alt: String,
    #[serde(default)]
    dedication: String,
    #[serde(default)]
    credits: String,
    created_at: String,
    updated_at: String,
}

fn default_image_fit() -> String {
    "contain".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ArchivePageMeta {
    id: String,
    text: String,
    text_align: String,
    font_size: String,
    layout: String,
    image: Option<String>,
    image_alt: String,
    #[serde(default)]
    caption: String,
    #[serde(default = "default_image_fit")]
    image_fit: String,
    #[serde(default)]
    audio: Option<String>,
}

fn is_safe_archive_asset_path(path: &str) -> bool {
    if path.starts_with('/')
        || path.contains('\\')
        || path.contains("..")
        || path.contains(':')
    {
        return false;
    }
    let Some(filename) = path.strip_prefix("assets/") else {
        return false;
    };
    is_safe_asset_filename(filename)
}

pub(crate) fn encode_backup(db: &Database, source: &BookWithPages) -> Result<Vec<u8>, String> {
    db.require_backup_export_allowed(&source.book.id)?;
    let private_edition=match db.get_private_edition_meta(&source.book.id)?{
        Some(meta)=>{
            if &db.get_book(&source.book.id)?!=source{return Err("Private edition changed; reopen before backing up.".into());}
            Some(ArchivePrivateEdition{meta,readiness:db.list_private_edition_scene_readiness(&source.book.id)?})
        },
        None=>None,
    };
    let private_sidecar=if private_edition.is_some(){Some(db.read_archive_backup_sidecar(&source.book.id)?)}else{None};
    let private_notes=if private_edition.is_some(){Some(db.list_reader_state(&source.book.id)?)}else{None};

    let mut private_remaining=MAX_ARCHIVE_BYTES as u64;
    // Private media uses the same bounded no-alias handle checks as edition cloning.
    fn private_media(db:&Database,id:&str,name:Option<&str>,audio:bool,remaining:&mut u64)->Result<Option<(String,Vec<u8>)>,String>{
        let Some(name)=name else{return Ok(None);};
        let bytes=db.read_private_edition_media(id,name,if audio{MAX_AUDIO_BYTES}else{MAX_IMAGE_BYTES},remaining)?;
        let mime=if audio{validate_audio_bytes(&bytes)?.1}else{
            let ext=crate::db::checked_private_image_extension(&bytes)?;
            crate::db::mime_for_ext(ext).ok_or("Unsupported private image type.")?
        };
        Ok(Some((mime.to_owned(),bytes)))
    }
    // Enforce complete book/page validation before building the archive.
    crate::validate_book_backup(source, private_edition.is_some())?;

    let book = &source.book;
    let mut ordered: Vec<_> = source.pages.iter().collect();
    ordered.sort_unstable_by_key(|p| p.position);

    let mut asset_entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut reference_assets=std::collections::BTreeMap::new();
    if let Some(sidecar)=&private_sidecar{
        for slot in &sidecar.scene_references{
            if !is_lower_hex_sha256(&slot.sha256) || slot.asset_id!=format!("ast_{}",slot.sha256) || slot.provenance!="unverified/private"{
                return Err("Private scene reference identity invalid.".into());
            }
            if reference_assets.contains_key(&slot.asset_id){continue;}
            if reference_assets.len()>=64{return Err("Private backup exceeds 64 distinct reference images.".into());}
            let bytes=db.read_reference_snapshot(&book.id,&slot.asset_id)?;
            private_remaining=private_remaining.checked_sub(bytes.len() as u64).ok_or("Private backup reference total exceeds archive limit")?;
            if slot.asset_id!=format!("ast_{}",studio::sha256_hex(&bytes)) || slot.sha256!=studio::sha256_hex(&bytes){
                return Err("Private reference asset identity invalid.".into());
            }
            let ext=crate::asset_library::validate_asset_bytes(&bytes)?;
            let path=format!("assets/reference-{}.{}",slot.sha256,ext);
            reference_assets.insert(slot.asset_id.clone(),path.clone());
            asset_entries.push((path,bytes));
        }
    }

    let cover_source=if private_edition.is_some(){private_media(db,&book.id,book.cover_image.as_deref(),false,&mut private_remaining)?}else{db.read_cover_image_bytes(&book.id)?};
    let cover_image_rel = if let Some((mime, bytes)) = cover_source {
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err("Cover image exceeds the 10 MiB limit.".into());
        }
        let ext = ext_for_mime(&mime)
            .ok_or_else(|| "Unsupported cover image format for backup.".to_string())?;
        let rel = format!("assets/cover.{ext}");
        asset_entries.push((rel.clone(), bytes));
        Some(rel)
    } else {
        None
    };

    // Only coalesce illustrations when writing one entry per placement
    // would exceed the ZIP entry budget. Keep ordinary small backups compatible.
    let placements = ordered.iter().map(|p| {
        usize::from(p.image_file.is_some()) + usize::from(p.audio_file.is_some())
    }).sum::<usize>();
    let share_images = private_edition.is_none()
        && 1 + asset_entries.len() + placements > MAX_ZIP_ENTRIES;
    let mut image_entries: HashMap<String, usize> = HashMap::new();
    let mut expanded_bytes = asset_entries.iter().map(|(_, b)| b.len()).sum::<usize>();
    let mut page_metas = Vec::with_capacity(ordered.len());
    for page in ordered {
        let image_source=if private_edition.is_some(){private_media(db,&book.id,page.image_file.as_deref(),false,&mut private_remaining)?}else{db.read_page_image_bytes(&book.id,&page.id)?};
        let page_image_rel =
            if let Some((mime, bytes)) = image_source {
                if bytes.len() as u64 > MAX_IMAGE_BYTES {
                    return Err(format!(
                        "Page {} image exceeds the 10 MiB limit.",
                        page.position
                    ));
                }
                let ext = ext_for_mime(&mime)
                    .ok_or_else(|| "Unsupported page image format for backup.".to_string())?;
                expanded_bytes += bytes.len();
                if expanded_bytes > MAX_ARCHIVE_BYTES {
                    return Err("Backup exceeds decompressed archive limit.".into());
                }
                let key = share_images.then(|| studio::sha256_hex(&bytes));
                let existing = key.as_ref().and_then(|k| image_entries.get(k))
                    .map(|&i| &asset_entries[i]).filter(|(_, data)| *data == bytes);
                if let Some((rel, _)) = existing {
                    Some(rel.clone())
                } else {
                    let rel = format!("assets/{}.{ext}", page.id);
                    if let Some(k) = key {
                        image_entries.insert(k, asset_entries.len());
                    }
                    asset_entries.push((rel.clone(), bytes));
                    Some(rel)
                }
            } else {
                None
            };

        if blank(&page.text) && page_image_rel.is_none() {
            return Err(format!("Page {} is missing its illustration.", page.position));
        }

        let audio_source=if private_edition.is_some(){private_media(db,&book.id,page.audio_file.as_deref(),true,&mut private_remaining)?}else{db.read_page_audio_bytes(&book.id,&page.id)?};
        let page_audio_rel =
            if let Some((mime, bytes)) = audio_source {
                if bytes.len() as u64 > MAX_AUDIO_BYTES {
                    return Err(format!(
                        "Page {} audio exceeds the 15 MiB limit.",
                        page.position
                    ));
                }
                let ext = audio_ext_for_mime(&mime)
                    .ok_or_else(|| "Unsupported page audio format for backup.".to_string())?;
                expanded_bytes += bytes.len();
                if expanded_bytes > MAX_ARCHIVE_BYTES {
                    return Err("Backup exceeds decompressed archive limit.".into());
                }
                let rel = format!("assets/{}-audio.{ext}", page.id);
                asset_entries.push((rel.clone(), bytes));
                Some(rel)
            } else {
                None
            };

        page_metas.push(ArchivePageMeta {
            id: page.id.clone(),
            text: page.text.clone(),
            text_align: page.text_align.clone(),
            font_size: page.font_size.clone(),
            layout: page.layout.clone(),
            image: page_image_rel,
            image_alt: page.image_alt.clone(),
            caption: page.caption.clone(),
            image_fit: page.image_fit.clone(),
            audio: page_audio_rel,
        });
    }

    let reader_rows=match private_notes{Some(rows)=>rows,None=>db.list_reader_state(&book.id)?};
    let reader_state=reader_rows.iter().map(|s|ArchiveReaderState{page_key:s.page_key.clone(),note_text:s.note_text.clone(),ink_json:s.ink_json.clone()}).collect();
    let mut raw_sidecar=match private_sidecar{Some(sidecar)=>sidecar,None=>db.read_archive_backup_sidecar(&book.id)?};
    if let Some(p)=&private_edition{
        let ids=source.pages.iter().map(|page|page.id.as_str()).collect::<HashSet<_>>();
        crate::db::validate_private_backup(p,&book.id,&ids,&book.credits,raw_sidecar.studio_config.as_ref())?;
        // Optimistic consistency check before building the complete ZIP.
        // Detect concurrent metadata-only edits as well as changed book/media paths.
        if db.get_private_edition_meta(&book.id)?.as_ref()!=Some(&p.meta)
            || db.list_private_edition_scene_readiness(&book.id)?!=p.readiness
            || db.read_archive_backup_sidecar(&book.id)?!=raw_sidecar
            || db.list_reader_state(&book.id)?!=reader_rows {
            return Err("Private edition notes or provenance changed during backup; reopen before retrying.".into());
        }
        // Keep original audio and stale provenance, but never reintroduce
        // unverifiable exact word cues as current after a private restore.
        for nm in &mut raw_sidecar.narration_meta {
            if nm.timings_json.trim().is_empty(){continue;}
            let valid=source.pages.iter().find(|p|p.id==nm.page_id)
                .and_then(|p|page_metas.iter().find(|m|m.id==p.id).and_then(|m|m.audio.as_ref()).and_then(|a|asset_entries.iter().find(|(path,_)|path==a)).map(|(_,audio)|(p,audio)))
                .is_some_and(|(p,audio)|{
                    let voice=nm.voice_name.strip_prefix("kokoro:").unwrap_or(&nm.voice_name);
                    crate::tts::validate_narration_timings_json(&nm.timings_json,&crate::tts::story_to_spoken_text(&p.text),audio,voice).is_some()
                });
            if !valid {nm.timings_json.clear();}
        }
        if &db.get_book(&book.id)?!=source{return Err("Private edition changed during backup; reopen before retrying.".into());}
    }
    let sidecar = if raw_sidecar.is_empty() {
        None
    } else {
        Some(ArchiveSidecar {
            studio_config: raw_sidecar.studio_config,
            scene_prompts: raw_sidecar.scene_prompts,
            narration_meta: raw_sidecar
                .narration_meta
                .into_iter()
                .map(|m| ArchiveNarrationMeta {
                    page_id: m.page_id,
                    text_sha256: m.text_sha256,
                    source_kind: m.source_kind,
                    voice_name: m.voice_name,
                    speech_rate: m.speech_rate,
                    created_at: m.created_at,
                    timings_json: m.timings_json,
                })
                .collect(),
            artwork_assignments: raw_sidecar
                .artwork_assignments
                .into_iter()
                .map(|a| ArchiveArtworkAssignment {
                    target_key: a.target_key,
                    sha256: a.sha256,
                    label: a.label,
                    role: a.role,
                    source_note: a.source_note,
                    provenance: a.provenance,
                })
                .collect(),
            scene_references: raw_sidecar
                .scene_references
                .into_iter()
                .map(|r| ArchiveSceneReference {
                    target_key: r.target_key,
                    role: r.role,
                    asset_id: r.asset_id,
                    sha256: r.sha256,
                    label: r.label,
                    source_note: r.source_note,
                    provenance: r.provenance,
                })
                .collect(),
        })
    };

    let manifest = ArchiveManifest {
        format: if private_edition.is_some(){PRIVATE_ARCHIVE_FORMAT_ID}else{ARCHIVE_FORMAT_ID}.to_string(),
        version: if private_edition.is_some(){PRIVATE_ARCHIVE_FORMAT_VERSION}else{ARCHIVE_FORMAT_VERSION},
        book: ArchiveBookMeta {
            id: book.id.clone(),
            title: book.title.clone(),
            author: book.author.clone(),
            age_band: book.age_band.clone(),
            trim: book.trim.clone(),
            cover_color: book.cover_color.clone(),
            cover_image: cover_image_rel,
            cover_alt: book.cover_alt.clone(),
            dedication: book.dedication.clone(),
            credits: book.credits.clone(),
            created_at: book.created_at.clone(),
            updated_at: book.updated_at.clone(),
        },
        pages: page_metas,
        reader_state,
        sidecar,
        private_edition,
        reference_assets,
    };

    let mut manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| format!("Could not encode backup manifest: {e}"))?;
    manifest_bytes.push(b'\n');
    if manifest_bytes.len() > MAX_PACKAGE_BYTES {
        return Err("Backup manifest exceeds the 4 MiB limit.".into());
    }

    if asset_entries.len()+1>MAX_ZIP_ENTRIES{return Err("Backup contains too many assets.".into());}
    if manifest_bytes.len() + expanded_bytes > MAX_ARCHIVE_BYTES{
        return Err("Backup exceeds decompressed archive limit.".into());
    }
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        zip.start_file("manifest.json", deflated)
            .map_err(|e| format!("Could not write backup manifest: {e}"))?;
        zip.write_all(&manifest_bytes)
            .map_err(|e| format!("Could not write backup manifest: {e}"))?;

        for (rel_path, bytes) in asset_entries {
            zip.start_file(&rel_path, stored)
                .map_err(|e| format!("Could not write backup asset {rel_path}: {e}"))?;
            zip.write_all(&bytes)
                .map_err(|e| format!("Could not write backup asset {rel_path}: {e}"))?;
        }

        zip.finish()
            .map_err(|e| format!("Could not finalize backup archive: {e}"))?;
    }

    let out = cursor.into_inner();
    if out.len() > MAX_ARCHIVE_BYTES {
        return Err("Backup archive exceeds the 150 MiB limit.".into());
    }
    Ok(out)
}

pub(crate) fn save_backup_to_path(
    db: &Database,
    source: &BookWithPages,
    path: &Path,
) -> Result<(), String> {
    let private=db.get_private_edition_meta(&source.book.id)?.is_some();
    let bytes = encode_backup(db, source)?;
    if !private {return write_file_atomic(path,&bytes);}
    // Private backup is intentionally local and unencrypted. Refuse a
    // reparse/UNC destination or overwrite. Publish a complete synced ZIP
    // via atomic no-clobber hard link, then discard its owned temp name.
    crate::validate_local_disk_path_syntax(path,"Private backup destination")?;
    let parent=path.parent().ok_or("Choose an existing local folder for private backup.")?;
    let canonical=crate::canonical_local_disk_dir(parent,"Private backup destination")?;
    let name=path.file_name().and_then(|n|n.to_str()).ok_or("Invalid private backup filename.")?;
    if !is_safe_asset_filename(name)||!name.to_ascii_lowercase().ends_with(".pagemaster"){
        return Err("Use a private backup filename with letters, digits, hyphens or underscores and .pagemaster.".into());
    }
    let dest=canonical.join(name);
    if !matches!(std::fs::symlink_metadata(&dest),Err(e) if e.kind()==std::io::ErrorKind::NotFound){
        return Err("Choose a new filename; private backups never overwrite existing files.".into());
    }
    let tmp=canonical.join(format!(".pagemaster-private-{}.tmp",uuid::Uuid::new_v4()));
    let mut file=std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)
        .map_err(|e|format!("Could not create private backup temporary file: {e}"))?;
    let result=file.write_all(&bytes).and_then(|_|file.sync_all());
    drop(file);
    if let Err(e)=result {let _=std::fs::remove_file(&tmp);return Err(format!("Could not write private backup: {e}"));}
    if let Err(e)=std::fs::hard_link(&tmp,&dest){
        let _=std::fs::remove_file(&tmp);
        return Err(format!("Could not publish private backup without overwrite; choose a local filesystem supporting atomic file links: {e}"));
    }
    let _=std::fs::remove_file(&tmp);
    Ok(())
}

pub(crate) fn import_backup_from_bytes(
    db: &Database,
    bytes: &[u8],
) -> Result<BookWithPages, String> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("Backup file exceeds the 150 MiB limit.".into());
    }
    // Auto-detect ZIP archive (.pagemaster) vs legacy v1 JSON.
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        import_zip_archive(db, bytes, None)
    } else {
        let pub_data = publication::decode(bytes)?;
        db.import_publication(&pub_data)
    }
}

pub(crate) fn import_backup_from_path(
    db: &Database,
    path: &Path,
) -> Result<BookWithPages, String> {
    let file = File::open(path).map_err(|e| format!("Could not open backup file: {e}"))?;
    let mut bytes = Vec::new();
    file.take((MAX_ARCHIVE_BYTES as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read backup file: {e}"))?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("Backup file exceeds the 150 MiB limit.".into());
    }
    import_backup_from_bytes(db, &bytes)
}

fn read_u16_le(buf: &[u8], offset: usize) -> Option<u16> {
    buf.get(offset..offset + 2)
        .and_then(|s| s.try_into().ok())
        .map(u16::from_le_bytes)
}

fn read_u32_le(buf: &[u8], offset: usize) -> Option<u32> {
    buf.get(offset..offset + 4)
        .and_then(|s| s.try_into().ok())
        .map(u32::from_le_bytes)
}

fn read_u64_le(buf: &[u8], offset: usize) -> Option<u64> {
    buf.get(offset..offset + 8)
        .and_then(|s| s.try_into().ok())
        .map(u64::from_le_bytes)
}

/// Walk the raw ZIP Central Directory before `ZipArchive::new` (whose internal
/// `IndexMap` silently overwrites duplicate entry names).
fn validate_zip_central_directory(zip_bytes: &[u8]) -> Result<(), String> {
    let max_start = zip_bytes
        .len()
        .checked_sub(22)
        .ok_or_else(|| "Could not open backup archive: truncated ZIP file.".to_string())?;
    let min_start = zip_bytes.len().saturating_sub(22 + 65_535);

    let mut eocd_pos = None;
    for pos in (min_start..=max_start).rev() {
        if &zip_bytes[pos..pos + 4] == b"PK\x05\x06" {
            let comment_len = read_u16_le(zip_bytes, pos + 20).unwrap_or(0) as usize;
            if pos + 22 + comment_len == zip_bytes.len() {
                eocd_pos = Some(pos);
                break;
            }
        }
    }
    let eocd_pos = eocd_pos
        .ok_or_else(|| "Could not open backup archive: missing end of central directory.".to_string())?;

    let disk_num = read_u16_le(zip_bytes, eocd_pos + 4).unwrap_or(u16::MAX);
    let cd_disk = read_u16_le(zip_bytes, eocd_pos + 6).unwrap_or(u16::MAX);
    if disk_num != 0 || cd_disk != 0 {
        return Err("Multi-disk ZIP backups are not supported.".into());
    }

    let entries_on_disk16 = read_u16_le(zip_bytes, eocd_pos + 8).unwrap_or(0);
    let entries_total16 = read_u16_le(zip_bytes, eocd_pos + 10).unwrap_or(0);
    let cd_size32 = read_u32_le(zip_bytes, eocd_pos + 12).unwrap_or(0);
    let cd_offset32 = read_u32_le(zip_bytes, eocd_pos + 16).unwrap_or(0);

    let (entries_on_disk, entries_total, cd_size, cd_offset, cd_limit) =
        if entries_on_disk16 == u16::MAX
            || entries_total16 == u16::MAX
            || cd_size32 == u32::MAX
            || cd_offset32 == u32::MAX
        {
            if eocd_pos < 20 || &zip_bytes[eocd_pos - 20..eocd_pos - 16] != b"PK\x06\x07" {
                return Err("Could not open backup archive: missing ZIP64 locator.".into());
            }
            let z64_offset = read_u64_le(zip_bytes, eocd_pos - 12)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or_else(|| "Invalid ZIP64 end of central directory offset.".to_string())?;
            if z64_offset
                .checked_add(56)
                .is_none_or(|end| end > eocd_pos - 20)
                || &zip_bytes[z64_offset..z64_offset + 4] != b"PK\x06\x06"
            {
                return Err("Invalid ZIP64 end of central directory.".into());
            }
            let z64_disk_num = read_u32_le(zip_bytes, z64_offset + 16).unwrap_or(u32::MAX);
            let z64_cd_disk = read_u32_le(zip_bytes, z64_offset + 20).unwrap_or(u32::MAX);
            if z64_disk_num != 0 || z64_cd_disk != 0 {
                return Err("Multi-disk ZIP backups are not supported.".into());
            }
            let z64_entries_disk = read_u64_le(zip_bytes, z64_offset + 24).unwrap_or(0);
            let z64_entries_total = read_u64_le(zip_bytes, z64_offset + 32).unwrap_or(0);
            let z64_cd_size = read_u64_le(zip_bytes, z64_offset + 40).unwrap_or(0);
            let z64_cd_offset = read_u64_le(zip_bytes, z64_offset + 48).unwrap_or(0);
            (
                z64_entries_disk,
                z64_entries_total,
                z64_cd_size,
                z64_cd_offset,
                z64_offset,
            )
        } else {
            (
                entries_on_disk16 as u64,
                entries_total16 as u64,
                cd_size32 as u64,
                cd_offset32 as u64,
                eocd_pos,
            )
        };

    if entries_on_disk != entries_total {
        return Err("Malformed ZIP central directory entry count.".into());
    }
    if entries_total > MAX_ZIP_ENTRIES as u64 {
        return Err(format!(
            "Backup archive contains too many entries (max {MAX_ZIP_ENTRIES})."
        ));
    }

    let cd_start = usize::try_from(cd_offset)
        .map_err(|_| "Invalid ZIP central directory offset.".to_string())?;
    let cd_len = usize::try_from(cd_size)
        .map_err(|_| "Invalid ZIP central directory size.".to_string())?;
    let cd_end = cd_start
        .checked_add(cd_len)
        .ok_or_else(|| "Invalid ZIP central directory bounds.".to_string())?;
    if cd_end > cd_limit {
        return Err("Malformed ZIP central directory bounds.".into());
    }

    let mut pos = cd_start;
    let mut seen_names: HashSet<&str> = HashSet::with_capacity(entries_total as usize);
    for _ in 0..entries_total {
        if pos.checked_add(46).is_none_or(|end| end > cd_end)
            || &zip_bytes[pos..pos + 4] != b"PK\x01\x02"
        {
            return Err("Malformed ZIP central directory header.".into());
        }
        let fname_len = read_u16_le(zip_bytes, pos + 28).unwrap_or(0) as usize;
        let extra_len = read_u16_le(zip_bytes, pos + 30).unwrap_or(0) as usize;
        let comment_len = read_u16_le(zip_bytes, pos + 32).unwrap_or(0) as usize;
        let fname_start = pos + 46;
        let fname_end = fname_start
            .checked_add(fname_len)
            .ok_or_else(|| "Malformed ZIP entry name length.".to_string())?;
        let next_pos = fname_end
            .checked_add(extra_len)
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(|| "Malformed ZIP central directory entry length.".to_string())?;
        if next_pos > cd_end {
            return Err("Malformed ZIP central directory entry bounds.".into());
        }
        let name = std::str::from_utf8(&zip_bytes[fname_start..fname_end])
            .map_err(|_| "Backup archive entry name is not valid UTF-8.".to_string())?;
        if !seen_names.insert(name) {
            return Err(format!("Archive contains duplicate entry: {name}"));
        }
        pos = next_pos;
    }
    if pos != cd_end {
        return Err("Malformed ZIP central directory trailing bytes.".into());
    }
    Ok(())
}

pub(crate) fn import_verified_pack_from_bytes(db:&Database,pack:&crate::offline_pack::PackDescriptor,bytes:&[u8])->Result<BookWithPages,String>{
    pack.verify_archive(bytes)?;
    import_zip_archive(db,bytes,Some(pack))
}

fn import_zip_archive(db: &Database, zip_bytes: &[u8],pack:Option<&crate::offline_pack::PackDescriptor>) -> Result<BookWithPages, String> {
    validate_zip_central_directory(zip_bytes)?;
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| format!("Could not open backup archive: {e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "Backup archive contains too many entries (max {MAX_ZIP_ENTRIES})."
        ));
    }

    let mut seen_names: HashSet<String> = HashSet::with_capacity(archive.len());
    let mut manifest_bytes: Option<Vec<u8>> = None;
    let mut assets: HashMap<String, Vec<u8>> = HashMap::new();
    let mut cumulative_decompressed: u64 = 0;

    for idx in 0..archive.len() {
        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("Could not read backup entry: {e}"))?;
        let name = entry.name().to_string();

        if entry.is_dir() {
            return Err("Backup archive contains unexpected directory entries.".into());
        }
        if !seen_names.insert(name.clone()) {
            return Err(format!("Backup archive contains duplicate entry: {name}"));
        }

        if name == "manifest.json" {
            let mut buf = Vec::new();
            entry
                .take((MAX_PACKAGE_BYTES as u64) + 1)
                .read_to_end(&mut buf)
                .map_err(|e| format!("Could not read backup manifest: {e}"))?;
            if buf.len() > MAX_PACKAGE_BYTES {
                return Err("Backup manifest exceeds the 4 MiB limit.".into());
            }
            cumulative_decompressed += buf.len() as u64;
            if cumulative_decompressed > MAX_ARCHIVE_BYTES as u64 {
                return Err("Backup archive exceeds the 150 MiB decompressed size limit.".into());
            }
            manifest_bytes = Some(buf);
        } else if is_safe_archive_asset_path(&name) {
            let is_audio = name.contains("-audio.");
            let entry_limit = if is_audio {
                MAX_AUDIO_BYTES
            } else {
                MAX_IMAGE_BYTES
            };
            let mut buf = Vec::new();
            entry
                .take(entry_limit + 1)
                .read_to_end(&mut buf)
                .map_err(|e| format!("Could not read backup asset {name}: {e}"))?;
            if buf.len() as u64 > entry_limit {
                let mb = if is_audio { 15 } else { 10 };
                return Err(format!("Backup asset {name} exceeds the {mb} MiB limit."));
            }
            cumulative_decompressed += buf.len() as u64;
            if cumulative_decompressed > MAX_ARCHIVE_BYTES as u64 {
                return Err("Backup archive exceeds the 150 MiB decompressed size limit.".into());
            }
            assets.insert(name, buf);
        } else {
            return Err(format!(
                "Backup archive contains unsafe or unexpected entry path: {name}"
            ));
        }
    }

    let manifest_bytes =
        manifest_bytes.ok_or_else(|| "Backup archive is missing manifest.json.".to_string())?;
    let manifest: ArchiveManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("Could not read backup manifest JSON: {e}"))?;

    // Validate all manifest fields before touching disk or SQLite.
    let private=manifest.format==PRIVATE_ARCHIVE_FORMAT_ID;
    if let Some(p)=pack{
        if private || manifest.format!=ARCHIVE_FORMAT_ID || manifest.book.id!=p.edition_id || manifest.book.title!=p.title ||
            !manifest.reader_state.is_empty() || !manifest.reference_assets.is_empty() ||
            manifest.sidecar.as_ref().is_some_and(|s|s.studio_config.is_some()||!s.scene_prompts.is_empty()||!s.artwork_assignments.is_empty()||!s.scene_references.is_empty()){
            return Err("Offline pack must match the approved edition/title and contain only the safe publication archive, without private annotations or studio references.".into());
        }
    }
    if private {
        if manifest.version!=PRIVATE_ARCHIVE_FORMAT_VERSION || manifest.private_edition.is_none() || manifest.sidecar.is_none(){
            return Err("Invalid private edition backup format or missing provenance.".into());
        }
    } else {
        if manifest.format!=ARCHIVE_FORMAT_ID{return Err("This file is not a Pagemaster archive backup.".into());}
        if manifest.version!=ARCHIVE_FORMAT_VERSION && manifest.version!=ARCHIVE_LEGACY_ZIP_VERSION{
            return Err(format!("Unsupported Pagemaster archive version: {}.",manifest.version));
        }
        if manifest.private_edition.is_some(){return Err("Private edition metadata requires the dedicated private archive format.".into());}
        if manifest.version==ARCHIVE_LEGACY_ZIP_VERSION&&manifest.sidecar.is_some(){
            return Err("Legacy archive version 2 cannot contain sidecar metadata.".into());
        }
    }
    if !valid_identifier(&manifest.book.id) {
        return Err("Backup manifest has an invalid book ID.".into());
    }
    if manifest.book.created_at.len() > MAX_TIMESTAMP_LEN
        || manifest.book.updated_at.len() > MAX_TIMESTAMP_LEN
    {
        return Err("Book timestamps are too long.".into());
    }
    // V3 backups may contain complete long works and standalone illustrations.
    // The ZIP, decompression, manifest and validated media bounds still apply.
    let full_book = !private && pack.is_none() && manifest.version == ARCHIVE_FORMAT_VERSION;
    let title_max = if full_book { publication::BACKUP_TITLE_MAX } else { TITLE_MAX_CHARS };
    let page_max = if full_book { publication::BACKUP_PAGE_MAX } else { PAGE_COUNT_MAX };
    let title = manifest.book.title.trim();
    if title.is_empty() || title.chars().count() > title_max || contains_markup(title) {
        return Err(format!("Book title must be plain text (1–{title_max} characters)."));
    }
    let author = manifest.book.author.trim();
    if author.is_empty() || author.chars().count() > AUTHOR_MAX_CHARS || contains_markup(author) {
        return Err("Author must be plain text (1–120 characters).".into());
    }
    if !AGE_BANDS.contains(&manifest.book.age_band.as_str()) {
        return Err(format!("Age band must be one of {}.", AGE_BANDS.join(", ")));
    }
    validate_trim(&manifest.book.trim)?;
    let normalized_color = validate_cover_color(&manifest.book.cover_color)?;
    validate_cover_alt(&manifest.book.cover_alt)?;
    validate_dedication(&manifest.book.dedication)?;
    validate_credits(&manifest.book.credits)?;

    let page_count = i64::try_from(manifest.pages.len()).unwrap_or(i64::MAX);
    if !(PAGE_COUNT_MIN..=page_max).contains(&page_count) {
        return Err(format!(
            "Book must contain between {PAGE_COUNT_MIN} and {page_max} pages."
        ));
    }

    // Duplicate ZIP names are rejected above. A v3 illustration may be
    // placed more than once, but never alias a cover, audio or reference asset.
    // Charge repeated bytes before cloning any payloads into page records.
    let mut seen_images = HashSet::new();
    if full_book {
        for path in manifest.pages.iter().filter_map(|p| p.image.as_deref()) {
            if !seen_images.insert(path) {
                let image = assets.get(path)
                    .ok_or_else(|| format!("Backup archive is missing asset: {path}"))?;
                cumulative_decompressed += image.len() as u64;
                if cumulative_decompressed > MAX_ARCHIVE_BYTES as u64 {
                    return Err("Repeated illustrations exceed the 150 MiB expanded limit.".into());
                }
            }
        }
    }
    let mut page_images = HashSet::new();
    let mut referenced_assets: HashSet<String> = HashSet::new();

    let cover_image_data = if let Some(ref cover_path) = manifest.book.cover_image {
        if !is_safe_archive_asset_path(cover_path) {
            return Err(format!("Invalid cover asset path: {cover_path}"));
        }
        referenced_assets.insert(cover_path.clone());
        let raw = assets
            .get(cover_path)
            .ok_or_else(|| format!("Backup archive is missing cover asset: {cover_path}"))?;
        let ext = if private||pack.is_some(){crate::db::checked_private_image_extension(raw)?}else{validate_image_bytes(raw)?};
        Some((ext.to_string(), raw.clone()))
    } else {
        None
    };

    let mut seen_page_ids = HashSet::with_capacity(manifest.pages.len());
    let mut imported_pages = Vec::with_capacity(manifest.pages.len());

    for (index, page) in manifest.pages.iter().enumerate() {
        let number = index + 1;
        if !valid_identifier(&page.id) || page.id == BOOKMARK_PAGE_KEY {
            return Err(format!("Page {number} is missing a valid stable ID."));
        }
        if !seen_page_ids.insert(page.id.as_str()) {
            return Err(format!("Page {number} has a duplicate page ID."));
        }
        if blank(&page.text) && !(full_book && page.image.is_some()) {
            return Err(format!("Page {number} is missing story text."));
        }
        if page.text.len() > MAX_PAGE_TEXT_BYTES {
            return Err(format!("Page {number} exceeds the 32 KiB text limit."));
        }
        if contains_markup(&page.text) {
            return Err(format!(
                "Page {number} contains markup. Import accepts plain story text only."
            ));
        }
        validate_formatting(&page.text_align, &page.font_size, &page.image_alt)
            .map_err(|e| format!("Page {number}: {e}"))?;
        validate_caption(&page.caption).map_err(|e| format!("Page {number}: {e}"))?;
        validate_layout(&page.layout).map_err(|e| format!("Page {number}: {e}"))?;
        validate_image_fit(&page.image_fit).map_err(|e| format!("Page {number}: {e}"))?;

        let page_image_data = if let Some(ref img_path) = page.image {
            if !is_safe_archive_asset_path(img_path) {
                return Err(format!("Page {number} has invalid asset path: {img_path}"));
            }
            if !referenced_assets.insert(img_path.clone())
                && !(full_book && page_images.contains(img_path))
            {
                return Err(format!(
                    "Page {number} references duplicate asset path: {img_path}"
                ));
            }
            page_images.insert(img_path.clone());
            let raw = assets
                .get(img_path)
                .ok_or_else(|| format!("Backup archive is missing asset: {img_path}"))?;
            let ext = if private||pack.is_some(){crate::db::checked_private_image_extension(raw)?}else{validate_image_bytes(raw)?};
            Some((ext.to_string(), raw.clone()))
        } else {
            None
        };

        let page_audio_data = if let Some(ref audio_path) = page.audio {
            if !is_safe_archive_asset_path(audio_path) {
                return Err(format!("Page {number} has invalid audio path: {audio_path}"));
            }
            if !referenced_assets.insert(audio_path.clone()) {
                return Err(format!(
                    "Page {number} references duplicate audio path: {audio_path}"
                ));
            }
            let raw = assets
                .get(audio_path)
                .ok_or_else(|| format!("Backup archive is missing audio asset: {audio_path}"))?;
            let (ext, _mime) = validate_audio_bytes(raw)?;
            Some((ext.to_string(), raw.clone()))
        } else {
            None
        };

        imported_pages.push(ArchivePageImport {
            id: page.id.clone(),
            text: page.text.clone(),
            text_align: page.text_align.clone(),
            font_size: page.font_size.clone(),
            layout: page.layout.clone(),
            image_alt: page.image_alt.clone(),
            caption: page.caption.clone(),
            image_fit: page.image_fit.clone(),
            image: page_image_data,
            audio: page_audio_data,
        });
    }

    let mut reference_payloads=std::collections::BTreeMap::new();
    if !manifest.reference_assets.is_empty(){
        if !private || manifest.reference_assets.len()>64{
            return Err("Reference payloads require a bounded private archive.".into());
        }
        for (id,path) in &manifest.reference_assets{
            let sha=id.strip_prefix("ast_").ok_or("Invalid reference asset ID")?;
            if !is_lower_hex_sha256(sha) || !referenced_assets.insert(path.clone()){
                return Err("Invalid or aliased reference asset path".into());
            }
            let raw=assets.get(path).ok_or("Missing private reference image payload")?;
            let ext=crate::asset_library::validate_asset_bytes(raw)?;
            if path!=&format!("assets/reference-{sha}.{ext}") || studio::sha256_hex(raw)!=sha{
                return Err("Reference asset hash or canonical path mismatch.".into());
            }
            reference_payloads.insert(id.clone(),raw.clone());
        }
    }
    for extra_asset in assets.keys() {
        if !referenced_assets.contains(extra_asset) {
            return Err(format!(
                "Backup archive contains unreferenced asset: {extra_asset}"
            ));
        }
    }

    let mut imported_reader_state = Vec::with_capacity(manifest.reader_state.len());
    let mut seen_bookmark = false;
    for rs in manifest.reader_state {
        let is_bookmark = rs.page_key == BOOKMARK_PAGE_KEY
            && !private && pack.is_none() && manifest.version == ARCHIVE_FORMAT_VERSION;
        if !is_bookmark && rs.page_key != "cover" && !seen_page_ids.contains(rs.page_key.as_str()) {
            continue;
        }
        if rs.note_text.chars().count() > READER_NOTE_MAX_CHARS {
            return Err("Backup private reader note exceeds the 4000-character limit.".into());
        }
        if rs.ink_json.len() > MAX_READER_INK_BYTES {
            return Err("Backup private reader ink exceeds the 256 KiB per-page limit.".into());
        }
        let parsed: serde_json::Value = serde_json::from_str(&rs.ink_json)
            .map_err(|_| "Backup private reader ink must be valid JSON.".to_string())?;
        if !parsed.is_array() {
            return Err("Backup private reader ink must be a JSON array.".into());
        }
        if is_bookmark {
            if seen_bookmark || parsed != serde_json::json!([]) {
                return Err("Duplicate reader bookmark or unexpected bookmark ink.".into());
            }
            seen_bookmark = true;
            let bookmark = ArchiveBookmark::parse(&rs.note_text, &imported_pages)?;
            imported_reader_state.push(ArchiveReaderStateImport::Bookmark(bookmark));
            continue;
        }
        imported_reader_state.push(ArchiveReaderStateImport::Annotation {
            page_key: rs.page_key,
            note_text: rs.note_text,
            ink_json: rs.ink_json,
        });
    }

    let imported_sidecar = if let Some(sc) = manifest.sidecar {
        let page_by_id: HashMap<&str, &ArchivePageImport> = imported_pages
            .iter()
            .map(|p| (p.id.as_str(), p))
            .collect();

        let studio_config = if let Some(cfg) = sc.studio_config {
            if cfg.updated_at.len() > MAX_TIMESTAMP_LEN {
                return Err("Backup studio config timestamp is too long.".into());
            }
            let check = SaveIllustrationSettingsInput {
                id: manifest.book.id.clone(),
                enabled: cfg.enabled,
                provider: cfg.provider.clone(),
                model: cfg.model.clone(),
                character_sheet: cfg.character_sheet.clone(),
                default_rights: cfg.default_rights.clone(),
                content_notice: cfg.content_notice.clone(),
            };
            studio::validate_illustration_settings(&check)?;
            Some(cfg)
        } else {
            None
        };

        let mut seen_prompt_targets: HashSet<String> = HashSet::new();
        let mut scene_prompts = Vec::with_capacity(sc.scene_prompts.len());
        for sp in sc.scene_prompts {
            validate_scene_target_key(&sp.target_key, &seen_page_ids, "scene prompt")?;
            if !seen_prompt_targets.insert(sp.target_key.clone()) {
                return Err(format!(
                    "Backup contains duplicate scene prompt target: {}",
                    sp.target_key
                ));
            }
            if sp.updated_at.len() > MAX_TIMESTAMP_LEN {
                return Err("Backup scene prompt timestamp is too long.".into());
            }
            studio::validate_scene_prompt(&sp.prompt_text)?;
            if !sp.prompt_text.trim().is_empty() {
                scene_prompts.push(sp);
            }
        }

        let mut seen_narration_pages: HashSet<String> = HashSet::new();
        let mut narration_meta = Vec::with_capacity(sc.narration_meta.len());
        for nm in sc.narration_meta {
            let Some(page) = page_by_id.get(nm.page_id.as_str()) else {
                return Err(format!(
                    "Backup narration metadata references unknown page: {}",
                    nm.page_id
                ));
            };
            if page.audio.is_none() {
                return Err(format!(
                    "Backup narration metadata references missing audio asset for page: {}",
                    nm.page_id
                ));
            }
            if !seen_narration_pages.insert(nm.page_id.clone()) {
                return Err(format!(
                    "Backup contains duplicate narration metadata for page: {}",
                    nm.page_id
                ));
            }
            if !is_lower_hex_sha256(&nm.text_sha256) {
                return Err("Backup narration metadata has an invalid text hash.".into());
            }
            let sk = nm.source_kind.trim();
            if sk.is_empty() || sk.len() > 64 || contains_markup(sk) {
                return Err("Backup narration metadata has an invalid source kind.".into());
            }
            if nm.voice_name.chars().count() > 120 || contains_markup(&nm.voice_name) {
                return Err("Backup narration metadata has an invalid voice name.".into());
            }
            if !(-10..=10).contains(&nm.speech_rate) {
                return Err("Backup narration metadata has an invalid speech rate.".into());
            }
            if nm.created_at.len() > MAX_TIMESTAMP_LEN {
                return Err("Backup narration metadata timestamp is too long.".into());
            }
            let timings_trimmed = nm.timings_json.trim();
            let mut stored_timings = timings_trimmed;
            if !timings_trimmed.is_empty() {
                if timings_trimmed.len() > crate::tts::MAX_TIMINGS_JSON_BYTES {
                    return Err("Backup narration timings exceed the 64 KiB limit.".into());
                }
                let parsed: serde_json::Value = serde_json::from_str(timings_trimmed)
                    .map_err(|_| "Backup narration timings must be valid JSON.".to_string())?;
                let mode = parsed.get("mode").and_then(|v| v.as_str());
                let measured = mode == Some("measured-segments");
                if mode == Some("unavailable") {
                    if private || pack.is_some() || !valid_unavailable_marker(&nm.timings_json) {
                        return Err("Backup narration timings JSON is invalid.".into());
                    }
                    stored_timings = &nm.timings_json;
                } else if !parsed.get(if measured { "segments" } else { "cues" }).is_some_and(|v| v.is_array()) {
                    return Err("Backup narration timings JSON is invalid.".into());
                }
                if measured {
                    let audio=page.audio.as_ref().ok_or("Missing measured narration bytes")?;
                    if crate::tts::validate_narration_timings_json(timings_trimmed,&crate::tts::story_to_spoken_text(&page.text),&audio.1,&nm.voice_name).is_none(){
                        return Err("Backup measured phrase timings do not match exact local audio and story.".into());
                    }
                }
            }
            if (private||pack.is_some()) && !timings_trimmed.is_empty() {
                let spoken=crate::tts::story_to_spoken_text(&page.text);
                let voice=nm.voice_name.strip_prefix("kokoro:").unwrap_or(&nm.voice_name);
                let audio=page.audio.as_ref().ok_or("Private backup missing narration bytes.")?;
                if crate::tts::validate_narration_timings_json(timings_trimmed,&spoken,&audio.1,voice).is_none(){
                    return Err("Private backup cannot restore invalid, stale or unverified narration timings.".into());
                }
            }
            narration_meta.push(ArchiveNarrationMetaImport {
                page_id: nm.page_id,
                text_sha256: nm.text_sha256,
                source_kind: sk.to_string(),
                voice_name: nm.voice_name,
                speech_rate: nm.speech_rate,
                created_at: nm.created_at,
                timings_json: stored_timings.to_string(),
            });
        }

        let mut seen_artwork_targets: HashSet<String> = HashSet::new();
        let mut artwork_assignments = Vec::with_capacity(sc.artwork_assignments.len());
        for aa in sc.artwork_assignments {
            if !seen_artwork_targets.insert(aa.target_key.clone()) {
                return Err(format!(
                    "Backup contains duplicate artwork provenance target: {}",
                    aa.target_key
                ));
            }
            let raw_bytes: &[u8] = if aa.target_key == "cover" {
                let Some((_, ref bytes)) = cover_image_data else {
                    return Err(
                        "Backup artwork provenance references a missing cover image.".into(),
                    );
                };
                bytes.as_slice()
            } else if let Some(page) = page_by_id.get(aa.target_key.as_str()) {
                let Some((_, ref bytes)) = page.image else {
                    return Err(format!(
                        "Backup artwork provenance references a missing image for page: {}",
                        aa.target_key
                    ));
                };
                bytes.as_slice()
            } else {
                return Err(format!(
                    "Backup artwork provenance references unknown target: {}",
                    aa.target_key
                ));
            };
            if !is_lower_hex_sha256(&aa.sha256) {
                return Err("Backup artwork provenance has an invalid SHA-256 hash.".into());
            }
            if studio::sha256_hex(raw_bytes) != aa.sha256 {
                return Err(format!(
                    "Backup artwork provenance hash mismatch for target: {}",
                    aa.target_key
                ));
            }
            if aa.provenance != "unverified/private" {
                return Err("Backup artwork provenance status is invalid.".into());
            }
            if !ASSET_ROLES.contains(&aa.role.as_str()) {
                return Err(format!(
                    "Backup artwork provenance has an invalid role: {}",
                    aa.role
                ));
            }
            validate_sidecar_label(&aa.label, "artwork provenance")?;
            if aa.source_note.len() > META_MAX {
                return Err("Backup artwork provenance source note is too long.".into());
            }
            artwork_assignments.push(ArchiveArtworkAssignmentImport {
                target_key: aa.target_key,
                sha256: aa.sha256,
                label: aa.label,
                role: aa.role,
                source_note: aa.source_note,
                provenance: aa.provenance,
            });
        }

        let mut seen_refs: HashSet<(String, String)> = HashSet::new();
        let mut scene_references = Vec::with_capacity(sc.scene_references.len());
        for sr in sc.scene_references {
            validate_scene_target_key(&sr.target_key, &seen_page_ids, "scene reference")?;
            if !SCENE_REFERENCE_ROLES.contains(&sr.role.as_str()) {
                return Err(format!(
                    "Backup scene reference has an invalid role: {}",
                    sr.role
                ));
            }
            if !seen_refs.insert((sr.target_key.clone(), sr.role.clone())) {
                return Err(format!(
                    "Backup contains duplicate scene reference slot: {} / {}",
                    sr.target_key, sr.role
                ));
            }
            if !is_lower_hex_sha256(&sr.sha256) || sr.asset_id != format!("ast_{}", sr.sha256) {
                return Err("Backup scene reference identity is invalid.".into());
            }
            if sr.provenance != "unverified/private" {
                return Err("Backup scene reference provenance status is invalid.".into());
            }
            validate_sidecar_label(&sr.label, "scene reference")?;
            if sr.source_note.len() > META_MAX {
                return Err("Backup scene reference source note is too long.".into());
            }
            scene_references.push(ArchiveSceneReferenceImport {
                target_key: sr.target_key,
                role: sr.role,
                asset_id: sr.asset_id,
                sha256: sr.sha256,
                label: sr.label,
                source_note: sr.source_note,
                provenance: sr.provenance,
            });
        }

        let private_edition=manifest.private_edition;
        if let Some(p)=&private_edition{
            crate::db::validate_private_backup(p,&manifest.book.id,&seen_page_ids,&manifest.book.credits,studio_config.as_ref())?;
            let refs:HashSet<_>=scene_references.iter().map(|r|r.asset_id.as_str()).collect();
            if refs.len()!=reference_payloads.len() || reference_payloads.keys().any(|id|!refs.contains(id.as_str())){
                return Err("Private scene reference bytes are missing or unbound.".into());
            }
        }
        let built = ArchiveBackupSidecar {
            private_edition,
            studio_config,
            scene_prompts,
            narration_meta,
            artwork_assignments,
            scene_references,
            reference_assets: reference_payloads,
        };
        if built.is_empty() {
            None
        } else {
            Some(built)
        }
    } else {
        None
    };

    let import = ArchiveBookImport {
        id: manifest.book.id,
        title: manifest.book.title,
        author: manifest.book.author,
        age_band: manifest.book.age_band,
        trim: manifest.book.trim,
        cover_color: normalized_color,
        cover_alt: manifest.book.cover_alt,
        dedication: manifest.book.dedication,
        credits: manifest.book.credits,
        created_at: manifest.book.created_at,
        updated_at: manifest.book.updated_at,
        cover_image: cover_image_data,
        pages: imported_pages,
        reader_state: imported_reader_state,
    };

    match pack{
        Some(p)=>db.import_archive_book_with_pack(&import,imported_sidecar.as_ref(),p),
        None=>db.import_archive_book_with_backup_sidecar(&import,imported_sidecar.as_ref()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, Database};
    use crate::models::{
        NewBookInput, PAGE_LAYOUTS, SavePageInput, TRIM_PORTRAIT_85X11, TRIM_SQUARE_8X8,
        TRIM_TRADE_6X9, UpdateBookInput,
    };
    use std::fs;

    fn tiny_png(rgba: [u8; 4]) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba(rgba));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    fn tiny_jpg() -> Vec<u8> {
        let img = image::RgbImage::from_pixel(4, 4, image::Rgb([30, 140, 90]));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut cursor, image::ImageFormat::Jpeg)
            .unwrap();
        cursor.into_inner()
    }

    fn build_custom_zip(entries: Vec<(&str, Vec<u8>)>) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let deflated =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in entries {
                zip.start_file(name, deflated).unwrap();
                zip.write_all(&data).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    fn valid_manifest_json(book_id: &str, cover_image: Option<&str>, p1_image: Option<&str>) -> Vec<u8> {
        let m = ArchiveManifest {
            format: ARCHIVE_FORMAT_ID.into(),
            version: ARCHIVE_FORMAT_VERSION,
            book: ArchiveBookMeta {
                id: book_id.into(),
                title: "Safe Archive".into(),
                author: "Jordan".into(),
                age_band: "4-7".into(),
                trim: TRIM_SQUARE_8X8.into(),
                cover_color: "#2a5c4f".into(),
                cover_image: cover_image.map(str::to_string),
                cover_alt: "Cover art".into(),
                dedication: String::new(),
                credits: String::new(),
                created_at: "100".into(),
                updated_at: "200".into(),
            },
            pages: vec![
                ArchivePageMeta {
                    id: "p1".into(),
                    text: "One".into(),
                    text_align: "left".into(),
                    font_size: "md".into(),
                    layout: "art-top".into(),
                    image: p1_image.map(str::to_string),
                    image_alt: "Art 1".into(),
                    caption: String::new(),
                    image_fit: "contain".into(),
                    audio: None,
                },
                ArchivePageMeta {
                    id: "p2".into(),
                    text: "Two".into(),
                    text_align: "center".into(),
                    font_size: "lg".into(),
                    layout: "side-by-side".into(),
                    image: None,
                    image_alt: "".into(),
                    caption: String::new(),
                    image_fit: "contain".into(),
                    audio: None,
                },
                ArchivePageMeta {
                    id: "p3".into(),
                    text: "Three".into(),
                    text_align: "right".into(),
                    font_size: "sm".into(),
                    layout: "full-bleed".into(),
                    image: None,
                    image_alt: "".into(),
                    caption: String::new(),
                    image_fit: "contain".into(),
                    audio: None,
                },
                ArchivePageMeta {
                    id: "p4".into(),
                    text: "Four".into(),
                    text_align: "left".into(),
                    font_size: "md".into(),
                    layout: "text-only".into(),
                    image: None,
                    image_alt: "".into(),
                    caption: String::new(),
                    image_fit: "contain".into(),
                    audio: None,
                },
            ],
            reader_state: Vec::new(),
            sidecar: None,
            private_edition: None,
            reference_assets: Default::default(),
        };
        serde_json::to_vec(&m).unwrap()
    }

    #[test]
    fn bookmark_round_trip_remaps_only_the_target_page() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&db::db_path(dir.path())).unwrap();
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&valid_manifest_json("bookmark", None, None)).unwrap();
        manifest["pages"][1]["text"] = "One **two**three".into();
        let locator = serde_json::json!({
            "version": 1, "pageId": "p2", "pagePosition": 2,
            "wordIndex": 2, "updatedAt": 1_700_000_000_123_u64
        });
        let archive = |m: &serde_json::Value| {
            build_custom_zip(vec![("manifest.json", serde_json::to_vec(m).unwrap())])
        };
        let book = import_backup_from_bytes(&db, &archive(&manifest)).unwrap();
        db.save_reader_state(&book.book.id, "pm-bookmark", &locator.to_string(), "[]").unwrap();
        db.save_reader_state(&book.book.id, "pm-unknown", "ignored", "[]").unwrap();
        let exported = encode_backup(&db, &book).unwrap();
        let copy = import_backup_from_bytes(&db, &exported).unwrap();
        assert_ne!(copy.pages[1].id, book.pages[1].id);
        let rows = db.list_reader_state(&copy.book.id).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].page_key, "pm-bookmark");
        assert_eq!(rows[0].ink_json, "[]");
        let mut expected = locator.clone();
        expected["pageId"] = copy.pages[1].id.clone().into();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&rows[0].note_text).unwrap(), expected);

        for (field, value) in [
            ("pageId", "missing".into()),
            ("pagePosition", 1.into()),
            ("wordIndex", 3.into()),
            ("wordIndex", (-1).into()),
            ("version", 2.into()),
            ("extra", "unexpected".into()),
        ] {
            let mut bad = locator.clone();
            bad[field] = value;
            manifest["reader_state"] = serde_json::json!([{
                "page_key":"pm-bookmark", "note_text":bad.to_string(), "ink_json":"[]"
            }]);
            assert_eq!(
                import_backup_from_bytes(&db, &archive(&manifest)).unwrap_err(),
                "Invalid backup reader bookmark."
            );
        }
        assert_eq!(db.list_books().unwrap().len(), 2);
    }

    #[test]
    fn unavailable_timing_round_trip_is_ordinary_only() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&db::db_path(dir.path())).unwrap();
        let audio = b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\xc0\x5d\0\0\x80\xbb\0\0\x02\0\x10\0data\x02\0\0\0\0\0";
        let mut m: serde_json::Value =
            serde_json::from_slice(&valid_manifest_json("timing", None, None)).unwrap();
        m["pages"][0]["audio"] = "assets/p1-audio.wav".into();
        m["sidecar"] = serde_json::json!({"narration_meta": [{
            "page_id":"p1", "source_kind":"kokoro-offline-tts", "voice_name":"af_heart",
            "text_sha256":studio::sha256_hex(b"One")
        }]});
        let archive = |manifest: &serde_json::Value| build_custom_zip(vec![
            ("manifest.json", serde_json::to_vec(manifest).unwrap()),
            ("assets/p1-audio.wav", audio.to_vec()),
        ]);
        let invalid = "Backup narration timings JSON is invalid.";
        for raw in [
            r#" {"version":1,"mode":"unavailable","reason":"model did not emit phoneme durations"} "#,
            r#"{"version":1,"mode":"unavailable","reason":"no timings emitted"}"#,
        ] {
            m["sidecar"]["narration_meta"][0]["timings_json"] = raw.into();
            let bytes = archive(&m);
            let pack = crate::offline_pack::PackDescriptor {
                format: "pagemaster-offline-pack".into(), version: 1,
                edition_id: "timing".into(), title: "Safe Archive".into(),
                archive_bytes: bytes.len() as u64, archive_sha256: studio::sha256_hex(&bytes),
                access: "owner-private".into(), download_path: "/api/books/timing/download".into(),
            };
            assert_eq!(import_verified_pack_from_bytes(&db, &pack, &bytes).unwrap_err(), invalid);
            let mut private = m.clone();
            private["format"] = PRIVATE_ARCHIVE_FORMAT_ID.into();
            private["version"] = PRIVATE_ARCHIVE_FORMAT_VERSION.into();
            private["private_edition"] = serde_json::json!({"readiness":[], "meta":{
                "book_id":"timing","master_book_id":"master","master_revision":"1",
                "scope":"private","publication_allowed":false,"master_default_rights":"",
                "master_content_notice":"","slot_values_json":"{}","art_profile_json":"{}","created_at":"1"
            }});
            assert_eq!(import_backup_from_bytes(&db, &archive(&private)).unwrap_err(), invalid);

            let book = import_backup_from_bytes(&db, &bytes).unwrap();
            let status = db.list_page_narration_status(&book.book.id).unwrap();
            assert!(status[0].has_audio && !status[0].is_stale && status[0].timings_json.is_empty());
            let exported = encode_backup(&db, &book).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(exported)).unwrap();
            let restored: ArchiveManifest = serde_json::from_reader(zip.by_name("manifest.json").unwrap()).unwrap();
            assert_eq!(restored.sidecar.unwrap().narration_meta[0].timings_json, raw);
            let mut wav = Vec::new();
            zip.by_name(restored.pages[0].audio.as_deref().unwrap()).unwrap().read_to_end(&mut wav).unwrap();
            assert_eq!(wav, audio);
        }
        for bad in [
            r#"{"version":2,"mode":"unavailable","reason":"none"}"#,
            r#"{"version":1,"mode":"unavailable","reason":" "}"#,
            r#"{"version":1,"mode":"unavailable","reason":"a\nb"}"#,
            r#"{"version":1,"mode":"unavailable","reason":"<b>none</b>"}"#,
            r#"{"version":1,"mode":"unavailable","reason":"none","reason":"again"}"#,
            r#"{"version":1,"mode":"unavailable","reason":"none","extra":1}"#,
            r#"{"version":1,"mode":"unavailable","reason":"none","cues":[]}"#,
            r#"{"version":1,"mode":"unavailable","reason":"none","segments":[]}"#,
            &serde_json::json!({"version":1,"mode":"unavailable","reason":"x".repeat(257)}).to_string(),
        ] {
            m["sidecar"]["narration_meta"][0]["timings_json"] = bad.into();
            assert_eq!(import_backup_from_bytes(&db, &archive(&m)).unwrap_err(), invalid);
        }
    }

    #[test]
    fn lossless_pagemaster_zip_round_trip_and_collision_safe_reimport() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let created = db
            .create_book(&NewBookInput {
                title: "Lantern Fox".into(),
                author: "Jordan".into(),
                age_band: "4-7".into(),
                page_count: 4,
                trim: TRIM_PORTRAIT_85X11.into(),
            })
            .unwrap();
        let book_id = created.book.id.clone();

        db.update_book(&UpdateBookInput {
            id: book_id.clone(),
            title: "Lantern Fox".into(),
            author: "Jordan".into(),
            age_band: "4-7".into(),
            trim: TRIM_TRADE_6X9.into(),
            cover_color: "#334b76".into(),
            cover_alt: "A fox holding a glowing lantern".into(),
            dedication: "".into(),
            credits: "".into(),
        })
        .unwrap();

        let cover_bytes = tiny_png([180, 90, 40, 255]);
        let cover_src = dir.path().join("cover.png");
        fs::write(&cover_src, &cover_bytes).unwrap();
        db.set_cover_image(&book_id, &cover_src).unwrap();

        let page1_bytes = tiny_png([20, 120, 200, 255]);
        let page1_src = dir.path().join("p1.png");
        fs::write(&page1_src, &page1_bytes).unwrap();
        db.set_page_image(&book_id, &created.pages[0].id, &page1_src)
            .unwrap();

        let page2_bytes = tiny_jpg();
        let page2_src = dir.path().join("p2.jpg");
        fs::write(&page2_src, &page2_bytes).unwrap();
        db.set_page_image(&book_id, &created.pages[1].id, &page2_src)
            .unwrap();

        let audio_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x00\x00\x00\x00".to_vec();
        db.set_page_audio_bytes(&book_id, &created.pages[0].id, &audio_bytes)
            .unwrap();

        for (i, p) in created.pages.iter().enumerate() {
            db.save_page(&SavePageInput {
                id: book_id.clone(),
                page_id: p.id.clone(),
                original_text: p.text.clone(),
                text: format!("# Scene {}\n**Bold** and *italic*.", i + 1),
                text_align: if i % 2 == 0 { "center" } else { "left" }.into(),
                font_size: if i == 2 { "lg" } else { "md" }.into(),
                layout: PAGE_LAYOUTS[i].into(),
                image_alt: format!("Alt {}", i + 1),
                caption: "".into(),
                image_fit: if i == 1 { "cover" } else { "contain" }.into(),
            })
            .unwrap();
        }

        let full = db.get_book(&book_id).unwrap();
        let archive_path = dir.path().join("lantern-fox.pagemaster");
        save_backup_to_path(&db, &full, &archive_path).unwrap();

        // Delete original and restore cleanly with exact IDs and binary assets.
        db.delete_book(&book_id).unwrap();
        let restored = import_backup_from_path(&db, &archive_path).unwrap();
        assert_eq!(restored.book.id, book_id);
        assert_eq!(restored.book.trim, TRIM_TRADE_6X9);
        assert_eq!(restored.book.cover_color, "#334b76");
        assert_eq!(restored.book.cover_alt, "A fox holding a glowing lantern");
        assert!(restored.book.cover_image.is_some());
        for i in 0..4 {
            assert_eq!(restored.pages[i].id, created.pages[i].id);
            assert_eq!(restored.pages[i].layout, PAGE_LAYOUTS[i]);
            assert_eq!(
                restored.pages[i].image_fit,
                if i == 1 { "cover" } else { "contain" }
            );
        }
        let (_, restored_cover) = db.read_cover_image_bytes(&restored.book.id).unwrap().unwrap();
        assert_eq!(restored_cover, cover_bytes);
        let (_, restored_p1) = db
            .read_page_image_bytes(&restored.book.id, &restored.pages[0].id)
            .unwrap()
            .unwrap();
        assert_eq!(restored_p1, page1_bytes);
        let (p2_mime, restored_p2) = db
            .read_page_image_bytes(&restored.book.id, &restored.pages[1].id)
            .unwrap()
            .unwrap();
        assert_eq!(p2_mime, "image/jpeg");
        assert_eq!(restored_p2, page2_bytes);
        let (aud_mime, restored_aud) = db
            .read_page_audio_bytes(&restored.book.id, &restored.pages[0].id)
            .unwrap()
            .unwrap();
        assert_eq!(aud_mime, "audio/wav");
        assert_eq!(restored_aud, audio_bytes);

        // Second import while original exists must mint fresh IDs without touching the first book.
        let copy = import_backup_from_path(&db, &archive_path).unwrap();
        assert_ne!(copy.book.id, restored.book.id);
        assert_ne!(copy.pages[0].id, restored.pages[0].id);
        let (_, copy_cover) = db.read_cover_image_bytes(&copy.book.id).unwrap().unwrap();
        assert_eq!(copy_cover, cover_bytes);
        let (_, copy_aud) = db
            .read_page_audio_bytes(&copy.book.id, &copy.pages[0].id)
            .unwrap()
            .unwrap();
        assert_eq!(copy_aud, audio_bytes);
        // First book assets are intact even if copy is deleted.
        db.delete_book(&copy.book.id).unwrap();
        assert!(db.read_cover_image_bytes(&restored.book.id).unwrap().is_some());
    }

    #[test]
    fn auto_detects_legacy_json_backup_on_import() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let json_path = dir.path().join("legacy.json");
        fs::write(
            &json_path,
            br#"{
                "format": "pagemaster-publication",
                "version": 1,
                "id": "legacy-json-1",
                "title": "Legacy Book",
                "author": "Author",
                "age_band": "0-3",
                "trim": "square-8x8",
                "created_at": "1",
                "updated_at": "1",
                "pages": [
                    {"id": "lp1", "text": "A"},
                    {"id": "lp2", "text": "B"},
                    {"id": "lp3", "text": "C"},
                    {"id": "lp4", "text": "D"}
                ],
                "assets": []
            }"#,
        )
        .unwrap();

        let imported = import_backup_from_path(&db, &json_path).unwrap();
        assert_eq!(imported.book.id, "legacy-json-1");
        assert_eq!(imported.book.cover_image, None);
        assert_eq!(imported.pages[0].layout, "art-top");
    }

    #[test]
    fn rejects_traversal_duplicates_unreferenced_assets_and_fake_images() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let png = tiny_png([10, 20, 30, 255]);

        // 1. Path traversal entry
        let traversal = build_custom_zip(vec![
            ("manifest.json", valid_manifest_json("b1", None, None)),
            ("assets/../evil.png", png.clone()),
        ]);
        assert!(import_backup_from_bytes(&db, &traversal).is_err());

        // 2. Duplicate ZIP entry (patch a 13-byte asset name in a valid ZIP to "manifest.json")
        let mut dup = build_custom_zip(vec![
            ("manifest.json", valid_manifest_json("b1", None, None)),
            ("assets/01.png", png.clone()),
        ]);
        let needle = b"assets/01.png";
        let repl = b"manifest.json";
        for i in 0..=dup.len().saturating_sub(needle.len()) {
            if &dup[i..i + needle.len()] == needle {
                dup[i..i + needle.len()].copy_from_slice(repl);
            }
        }
        assert!(import_backup_from_bytes(&db, &dup).is_err());

        // 3. Unreferenced asset in ZIP
        let extra = build_custom_zip(vec![
            ("manifest.json", valid_manifest_json("b1", None, None)),
            ("assets/orphan.png", png.clone()),
        ]);
        assert!(import_backup_from_bytes(&db, &extra)
            .unwrap_err()
            .contains("unreferenced"));

        // 4. SVG disguised as PNG
        let fake_img = build_custom_zip(vec![
            (
                "manifest.json",
                valid_manifest_json("b1", Some("assets/cover.png"), None),
            ),
            ("assets/cover.png", b"<svg></svg>".to_vec()),
        ]);
        assert!(import_backup_from_bytes(&db, &fake_img).is_err());

        // 5. Too many ZIP entries (> 196)
        let mut many: Vec<(&str, Vec<u8>)> = vec![("manifest.json", valid_manifest_json("b1", None, None))];
        let names: Vec<String> = (0..198).map(|i| format!("assets/f{i}.png")).collect();
        for n in &names {
            many.push((n.as_str(), png.clone()));
        }
        let too_many_zip = build_custom_zip(many);
        assert!(import_backup_from_bytes(&db, &too_many_zip)
            .unwrap_err()
            .contains("too many entries"));

        // Verify nothing partial was inserted into DB or assets folder.
        assert_eq!(db.list_books().unwrap().len(), 1); // Only sample book
        assert!(db.get_book("b1").is_err());
    }

    #[test]
    fn rejects_duplicate_asset_entries_with_valid_png_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let png1 = tiny_png([10, 20, 30, 255]);
        let png2 = tiny_png([40, 50, 60, 255]);

        // Build a valid ZIP with manifest.json + two valid PNGs, then patch the second
        // 16-byte entry name ("assets/cov02.png") to match "assets/cover.png" in both
        // its Local File Header and Central Directory Header.
        let mut dup_cover = build_custom_zip(vec![
            (
                "manifest.json",
                valid_manifest_json("dup-cover-1", Some("assets/cover.png"), None),
            ),
            ("assets/cover.png", png1),
            ("assets/cov02.png", png2),
        ]);
        let needle = b"assets/cov02.png";
        let repl = b"assets/cover.png";
        let mut patched = 0;
        for i in 0..=dup_cover.len().saturating_sub(needle.len()) {
            if &dup_cover[i..i + needle.len()] == needle {
                dup_cover[i..i + needle.len()].copy_from_slice(repl);
                patched += 1;
            }
        }
        assert_eq!(patched, 2, "expected LFH + CD occurrences");

        let err = import_backup_from_bytes(&db, &dup_cover).unwrap_err();
        assert!(err.contains("duplicate entry"), "unexpected error: {err}");
        assert!(db.get_book("dup-cover-1").is_err());
    }

    #[test]
    fn rejects_zip_bomb_exceeding_cumulative_decompressed_limit() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();

        // 17 entries of 9.5 MB each = 161.5 MB decompressed (> 150 MiB = 157,286,400 bytes),
        // even though each individual entry is under 10 MiB and compresses tiny in the ZIP!
        let chunk = vec![0u8; 9_500_000];
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let deflated =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("manifest.json", deflated).unwrap();
            zip.write_all(&valid_manifest_json("bomb1", Some("assets/cover.png"), None))
                .unwrap();
            for i in 0..17 {
                zip.start_file(format!("assets/bomb_{i}.png"), deflated)
                    .unwrap();
                zip.write_all(&chunk).unwrap();
            }
            zip.finish().unwrap();
        }
        let bomb_bytes = cursor.into_inner();
        assert!(bomb_bytes.len() < 1024 * 1024); // Very small compressed file!
        let err = import_backup_from_bytes(&db, &bomb_bytes).unwrap_err();
        assert!(err.contains("150 MiB"));
    }

    #[test]
    fn rejects_zip64_eocd_offset_overflow_and_multidisk_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();

        // 1. Crafted ZIP with ZIP64 EOCD Locator pointing to z64_offset = u64::MAX
        let mut overflow_zip = Vec::new();
        overflow_zip.extend_from_slice(b"PK\x03\x04");
        overflow_zip.extend_from_slice(&[0u8; 26]);
        // ZIP64 EOCD Locator (20 bytes)
        overflow_zip.extend_from_slice(b"PK\x06\x07");
        overflow_zip.extend_from_slice(&0u32.to_le_bytes()); // disk_with_z64_eocd
        overflow_zip.extend_from_slice(&u64::MAX.to_le_bytes()); // z64_offset = u64::MAX
        overflow_zip.extend_from_slice(&1u32.to_le_bytes()); // total_disks
        // EOCD (22 bytes) with 0xFFFF sentinel
        overflow_zip.extend_from_slice(b"PK\x05\x06");
        overflow_zip.extend_from_slice(&0u16.to_le_bytes()); // disk_num
        overflow_zip.extend_from_slice(&0u16.to_le_bytes()); // cd_disk
        overflow_zip.extend_from_slice(&u16::MAX.to_le_bytes()); // entries_on_disk
        overflow_zip.extend_from_slice(&u16::MAX.to_le_bytes()); // entries_total
        overflow_zip.extend_from_slice(&u32::MAX.to_le_bytes()); // cd_size
        overflow_zip.extend_from_slice(&u32::MAX.to_le_bytes()); // cd_offset
        overflow_zip.extend_from_slice(&0u16.to_le_bytes()); // comment_len

        let err = import_backup_from_bytes(&db, &overflow_zip).unwrap_err();
        assert!(err.contains("ZIP64"), "unexpected error: {err}");

        // 2. Crafted ZIP64 EOCD with non-zero disk_num / cd_disk
        let mut multidisk_z64 = Vec::new();
        multidisk_z64.extend_from_slice(b"PK\x03\x04");
        multidisk_z64.extend_from_slice(&[0u8; 26]);
        let z64_eocd_offset = multidisk_z64.len() as u64;
        // ZIP64 EOCD (56 bytes)
        multidisk_z64.extend_from_slice(b"PK\x06\x06");
        multidisk_z64.extend_from_slice(&44u64.to_le_bytes()); // remaining size
        multidisk_z64.extend_from_slice(&45u16.to_le_bytes()); // version made by
        multidisk_z64.extend_from_slice(&45u16.to_le_bytes()); // version needed
        multidisk_z64.extend_from_slice(&1u32.to_le_bytes()); // disk_num != 0
        multidisk_z64.extend_from_slice(&0u32.to_le_bytes()); // cd_disk
        multidisk_z64.extend_from_slice(&0u64.to_le_bytes()); // entries_disk
        multidisk_z64.extend_from_slice(&0u64.to_le_bytes()); // entries_total
        multidisk_z64.extend_from_slice(&0u64.to_le_bytes()); // cd_size
        multidisk_z64.extend_from_slice(&0u64.to_le_bytes()); // cd_offset
        // ZIP64 EOCD Locator (20 bytes)
        multidisk_z64.extend_from_slice(b"PK\x06\x07");
        multidisk_z64.extend_from_slice(&0u32.to_le_bytes());
        multidisk_z64.extend_from_slice(&z64_eocd_offset.to_le_bytes());
        multidisk_z64.extend_from_slice(&2u32.to_le_bytes());
        // EOCD (22 bytes)
        multidisk_z64.extend_from_slice(b"PK\x05\x06");
        multidisk_z64.extend_from_slice(&0u16.to_le_bytes());
        multidisk_z64.extend_from_slice(&0u16.to_le_bytes());
        multidisk_z64.extend_from_slice(&u16::MAX.to_le_bytes());
        multidisk_z64.extend_from_slice(&u16::MAX.to_le_bytes());
        multidisk_z64.extend_from_slice(&u32::MAX.to_le_bytes());
        multidisk_z64.extend_from_slice(&u32::MAX.to_le_bytes());
        multidisk_z64.extend_from_slice(&0u16.to_le_bytes());

        let err2 = import_backup_from_bytes(&db, &multidisk_z64).unwrap_err();
        assert!(err2.contains("Multi-disk"), "unexpected error: {err2}");
    }

    #[test]
    fn round_trips_catalog_age_bands_and_rejects_en_dash_in_backup_zip() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();

        for band in ["7-9", "Adult"] {
            let created = db
                .create_book(&NewBookInput {
                    title: format!("Age {band}"),
                    author: "Jordan".into(),
                    age_band: band.into(),
                    page_count: 4,
                    trim: TRIM_SQUARE_8X8.into(),
                })
                .unwrap();
            for page in &created.pages {
                db.save_page_text(
                    &created.book.id,
                    &page.id,
                    &page.text,
                    &format!("Page {} fixture text.", page.position),
                )
                .unwrap();
            }
            let zip_bytes = encode_backup(&db, &db.get_book(&created.book.id).unwrap()).unwrap();
            let imported = import_backup_from_bytes(&db, &zip_bytes).unwrap();
            assert_eq!(imported.book.age_band, band);
        }

        let bad_manifest = serde_json::json!({
            "format": "pagemaster-archive",
            "version": 2,
            "book": {
                "id": "bad-age-book",
                "title": "Bad Age",
                "author": "Jordan",
                "age_band": "7\u{2013}9",
                "trim": "square-8x8",
                "cover_color": "#8c3f1d",
                "cover_image": null,
                "cover_alt": "",
                "created_at": "1",
                "updated_at": "1"
            },
            "pages": [
                { "id": "p1", "text": "One", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
                { "id": "p2", "text": "Two", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
                { "id": "p3", "text": "Three", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
                { "id": "p4", "text": "Four", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null }
            ]
        });
        let bad_zip = build_custom_zip(vec![(
            "manifest.json",
            serde_json::to_vec(&bad_manifest).unwrap(),
        )]);
        let err = import_backup_from_bytes(&db, &bad_zip).unwrap_err();
        assert!(err.contains("Age band"), "unexpected error: {err}");
    }

    #[test]
    fn imports_old_v2_archive_and_round_trips_v4_metadata_and_reader_state() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();

        // 1. Old v2 archive without dedication/credits/caption/reader_state imports cleanly (old-to-new).
        let old_manifest = serde_json::json!({
            "format": "pagemaster-archive",
            "version": 2,
            "book": {
                "id": "old-v2-book",
                "title": "Legacy Archive",
                "author": "Jordan",
                "age_band": "7-9",
                "trim": "square-8x8",
                "cover_color": "#8c3f1d",
                "cover_image": null,
                "cover_alt": "",
                "created_at": "1",
                "updated_at": "1"
            },
            "pages": [
                { "id": "old-p1", "text": "One.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "Alt only", "image_fit": "contain" },
                { "id": "old-p2", "text": "Two.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" },
                { "id": "old-p3", "text": "Three.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" },
                { "id": "old-p4", "text": "Four.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" }
            ]
        });
        let old_zip = build_custom_zip(vec![(
            "manifest.json",
            serde_json::to_vec(&old_manifest).unwrap(),
        )]);
        let imported_old = import_backup_from_bytes(&db, &old_zip).unwrap();
        assert_eq!(imported_old.book.age_band, "7-9");
        assert_eq!(imported_old.book.dedication, "");
        assert_eq!(imported_old.book.credits, "");
        assert_eq!(imported_old.pages[0].caption, "");
        assert_eq!(imported_old.pages[0].image_alt, "Alt only");

        // 2. Round-trip dedication/credits/caption + reader_state including collision-safe UUID remap.
        let bid = imported_old.book.id.clone();
        db.update_book(&UpdateBookInput {
            id: bid.clone(),
            title: "Legacy Archive".into(),
            author: "Jordan".into(),
            age_band: "7-9".into(),
            trim: TRIM_SQUARE_8X8.into(),
            cover_color: "#8c3f1d".into(),
            cover_alt: "".into(),
            dedication: "For Hannah".into(),
            credits: "Art by Jordan".into(),
        })
        .unwrap();
        db.save_page(&SavePageInput {
            id: bid.clone(),
            page_id: imported_old.pages[0].id.clone(),
            original_text: imported_old.pages[0].text.clone(),
            text: "One.".into(),
            text_align: "left".into(),
            font_size: "md".into(),
            layout: "art-top".into(),
            image_alt: "Alt only".into(),
            caption: "Morning lantern".into(),
            image_fit: "contain".into(),
        })
        .unwrap();
        db.save_reader_state(&bid, "cover", "Cover note", "[]").unwrap();
        db.save_reader_state(
            &bid,
            &imported_old.pages[0].id,
            "Page 1 note",
            r#"[{"points":[{"x":0.2,"y":0.3}]}]"#,
        )
        .unwrap();

        let zip_bytes = encode_backup(&db, &db.get_book(&bid).unwrap()).unwrap();
        // Re-import WITHOUT deleting original -> forces UUID collision remapping.
        let copy = import_backup_from_bytes(&db, &zip_bytes).unwrap();
        assert_ne!(copy.book.id, bid);
        assert_eq!(copy.book.dedication, "For Hannah");
        assert_eq!(copy.book.credits, "Art by Jordan");
        assert_eq!(copy.pages[0].caption, "Morning lantern");
        let copy_states = db.list_reader_state(&copy.book.id).unwrap();
        assert_eq!(copy_states.len(), 2);
        assert!(copy_states.iter().any(|s| s.page_key == "cover" && s.note_text == "Cover note"));
        assert!(copy_states.iter().any(|s| s.page_key == copy.pages[0].id && s.note_text == "Page 1 note"));
    }

    #[test]
    fn round_trips_full_sidecar_studio_prompts_narration_provenance_and_references_including_collision_remap() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let created = db
            .create_book(&NewBookInput {
                title: "Sidecar Roundtrip".into(),
                author: "Jordan".into(),
                age_band: "7-9".into(),
                page_count: 4,
                trim: TRIM_SQUARE_8X8.into(),
            })
            .unwrap();
        let bid = created.book.id.clone();
        let p1_id = created.pages[0].id.clone();
        let p1_text = "Morning lantern by the garden wall.".to_string();
        for (i, p) in created.pages.iter().enumerate() {
            let text = if i == 0 {
                p1_text.clone()
            } else {
                format!("Fixture story page {}.", p.position)
            };
            db.save_page_text(&bid, &p.id, &p.text, &text).unwrap();
        }

        let cover_bytes = tiny_png([12, 80, 140, 255]);
        let cover_hash = studio::sha256_hex(&cover_bytes);
        let cover_rec = crate::asset_library::AssetRecord {
            id: format!("ast_{cover_hash}"),
            sha256: cover_hash.clone(),
            role: "cover".into(),
            label: "Cover Fixture".into(),
            metadata: "Private fixture cover".into(),
            provenance: "unverified/private".into(),
            bytes_len: cover_bytes.len(),
        };
        let cover_target = db.review_artwork_target(&bid, None).unwrap();
        db.assign_review_artwork(&cover_target, true, &cover_rec, &cover_bytes)
            .unwrap();

        let p1_bytes = tiny_png([90, 40, 170, 255]);
        let p1_hash = studio::sha256_hex(&p1_bytes);
        let p1_rec = crate::asset_library::AssetRecord {
            id: format!("ast_{p1_hash}"),
            sha256: p1_hash.clone(),
            role: "page".into(),
            label: "Page 1 Fixture".into(),
            metadata: "Private fixture page art".into(),
            provenance: "unverified/private".into(),
            bytes_len: p1_bytes.len(),
        };
        let p1_target = db.review_artwork_target(&bid, Some(&p1_id)).unwrap();
        db.assign_review_artwork(&p1_target, true, &p1_rec, &p1_bytes)
            .unwrap();

        let ref_bytes = tiny_png([200, 160, 30, 255]);
        let ref_hash = studio::sha256_hex(&ref_bytes);
        let ref_rec = crate::asset_library::AssetRecord {
            id: format!("ast_{ref_hash}"),
            sha256: ref_hash.clone(),
            role: "character".into(),
            label: "Lantern Keeper".into(),
            metadata: "Character sheet ref".into(),
            provenance: "unverified/private".into(),
            bytes_len: ref_bytes.len(),
        };
        let board = db.review_scene_reference_board(&bid, Some(&p1_id)).unwrap();
        db.save_review_scene_reference(&board, &ref_rec, &ref_bytes, false)
            .unwrap();

        db.save_studio_config(&SaveIllustrationSettingsInput {
            id: bid.clone(),
            enabled: false,
            provider: "disabled".into(),
            model: "local-draft".into(),
            character_sheet: "Warm coat, brass lantern".into(),
            default_rights: "unverified-private".into(),
            content_notice: "Private draft fixture".into(),
        })
        .unwrap();
        db.save_scene_prompt(&bid, None, "Quiet garden cover scene").unwrap();
        db.save_scene_prompt(&bid, Some(&p1_id), "Lantern glowing on wet brick")
            .unwrap();

        let audio_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x00\x00\x00\x00".to_vec();
        db.attach_page_audio_bytes_cas(
            &bid,
            &p1_id,
            &audio_bytes,
            &studio::sha256_hex(p1_text.as_bytes()),
            None,
            Some(crate::db::NarrationMetaWrite {
                source_kind: "recorded",
                voice_name: "Fixture Voice",
                speech_rate: 1,
                timings_json: r#"{"mode":"sentence-aligned","durationMs":1200,"cues":[{"i":0,"s":0,"e":400}]}"#,
            }),
        )
        .unwrap();

        let zip_bytes = encode_backup(&db, &db.get_book(&bid).unwrap()).unwrap();
        let manifest_json = {
            let mut archive = ZipArchive::new(Cursor::new(&zip_bytes)).unwrap();
            let mut f = archive.by_name("manifest.json").unwrap();
            let mut s = String::new();
            f.read_to_string(&mut s).unwrap();
            s
        };
        let parsed: serde_json::Value = serde_json::from_str(&manifest_json).unwrap();
        assert_eq!(parsed["version"], 3);
        assert!(parsed["sidecar"].is_object());

        // Import without deleting original to exercise full UUID + filename remapping.
        let copy = import_backup_from_bytes(&db, &zip_bytes).unwrap();
        assert_ne!(copy.book.id, bid);
        assert_ne!(copy.pages[0].id, p1_id);

        let cfg = db.get_studio_config(&copy.book.id).unwrap();
        assert_eq!(cfg.model, "local-draft");
        assert_eq!(cfg.character_sheet, "Warm coat, brass lantern");
        assert_eq!(cfg.content_notice, "Private draft fixture");

        let prompts = db.list_scene_prompts(&copy.book.id).unwrap();
        assert_eq!(prompts.len(), 2);
        assert!(prompts.iter().any(|p| p.target_key == "cover:" && p.prompt_text == "Quiet garden cover scene"));
        assert!(prompts.iter().any(|p| p.target_key == format!("page:{}", copy.pages[0].id) && p.prompt_text == "Lantern glowing on wet brick"));

        let narration = db.list_page_narration_status(&copy.book.id).unwrap();
        let p1_narr = narration.iter().find(|n| n.page_id == copy.pages[0].id).unwrap();
        assert!(p1_narr.has_audio);
        assert_eq!(p1_narr.freshness, "current");
        assert_eq!(p1_narr.source_kind, "recorded");
        assert_eq!(p1_narr.voice_name, "Fixture Voice");
        assert_eq!(p1_narr.speech_rate, 1);
        // Legacy guessed cue data is stored for historical backup compatibility,
        // but must not be returned as validated timing for live playback.
        assert!(p1_narr.timings_json.is_empty());

        let copy_cover_target = db.review_artwork_target(&copy.book.id, None).unwrap();
        assert_eq!(copy_cover_target.assignment.unwrap().sha256, cover_hash);
        let copy_p1_target = db
            .review_artwork_target(&copy.book.id, Some(&copy.pages[0].id))
            .unwrap();
        let copy_p1_assign = copy_p1_target.assignment.unwrap();
        assert_eq!(copy_p1_assign.sha256, p1_hash);
        assert_eq!(copy_p1_assign.label, "Page 1 Fixture");

        let copy_board = db
            .review_scene_reference_board(&copy.book.id, Some(&copy.pages[0].id))
            .unwrap();
        assert_eq!(copy_board.slots.len(), 1);
        assert_eq!(copy_board.slots[0].asset_id, format!("ast_{ref_hash}"));
        assert_eq!(copy_board.slots[0].role, "character");
    }

    #[test]
    fn imports_older_v2_archive_without_sidecar_and_without_creating_sidecar_tables() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let v2_manifest = serde_json::json!({
            "format": "pagemaster-archive",
            "version": 2,
            "book": {
                "id": "v2-no-sidecar",
                "title": "Legacy V2",
                "author": "Jordan",
                "age_band": "4-7",
                "trim": "square-8x8",
                "cover_color": "#2a5c4f",
                "cover_image": null,
                "cover_alt": "",
                "created_at": "1",
                "updated_at": "1"
            },
            "pages": [
                { "id": "v2p1", "text": "One.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" },
                { "id": "v2p2", "text": "Two.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" },
                { "id": "v2p3", "text": "Three.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" },
                { "id": "v2p4", "text": "Four.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain" }
            ]
        });
        let v2_zip = build_custom_zip(vec![(
            "manifest.json",
            serde_json::to_vec(&v2_manifest).unwrap(),
        )]);
        let imported = import_backup_from_bytes(&db, &v2_zip).unwrap();
        assert_eq!(imported.book.id, "v2-no-sidecar");

        let conn = db.lock().unwrap();
        for tbl in [
            "book_studio_config",
            "page_scene_prompts",
            "page_narration_meta",
            "review_artwork_assignments",
            "review_scene_references",
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
                    [tbl],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(!exists, "v2 import unexpectedly created sidecar table {tbl}");
        }
    }

    #[test]
    fn rejects_backup_with_invalid_sidecar_references_and_missing_assets() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&db::db_path(dir.path())).unwrap();
        let png = tiny_png([30, 60, 90, 255]);
        let wrong_hash = "0".repeat(64);
        let base_pages = serde_json::json!([
            { "id": "p1", "text": "One.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
            { "id": "p2", "text": "Two.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
            { "id": "p3", "text": "Three.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null },
            { "id": "p4", "text": "Four.", "text_align": "left", "font_size": "md", "layout": "art-top", "image": null, "image_alt": "", "image_fit": "contain", "audio": null }
        ]);
        let make_zip = |id: &str, version: u8, sidecar: serde_json::Value, extra: Vec<(&str, Vec<u8>)>| {
            let m = serde_json::json!({
                "format": "pagemaster-archive",
                "version": version,
                "book": {
                    "id": id,
                    "title": "Bad Sidecar",
                    "author": "Jordan",
                    "age_band": "4-7",
                    "trim": "square-8x8",
                    "cover_color": "#2a5c4f",
                    "cover_image": if extra.is_empty() { serde_json::Value::Null } else { serde_json::json!("assets/cover.png") },
                    "cover_alt": "",
                    "created_at": "1",
                    "updated_at": "1"
                },
                "pages": base_pages,
                "sidecar": sidecar
            });
            let mut entries = vec![("manifest.json", serde_json::to_vec(&m).unwrap())];
            entries.extend(extra);
            build_custom_zip(entries)
        };

        // 1. Legacy v2 with sidecar rejected.
        assert!(import_backup_from_bytes(
            &db,
            &make_zip("bad-v2-sc", 2, serde_json::json!({}), vec![])
        )
        .is_err());

        // 2. Narration metadata referencing missing audio asset rejected.
        let z_missing_audio = make_zip(
            "bad-narr",
            3,
            serde_json::json!({
                "narration_meta": [{
                    "page_id": "p1",
                    "text_sha256": wrong_hash,
                    "source_kind": "recorded",
                    "voice_name": "Voice",
                    "speech_rate": 0,
                    "created_at": "1"
                }]
            }),
            vec![],
        );
        assert!(import_backup_from_bytes(&db, &z_missing_audio)
            .unwrap_err()
            .contains("missing audio"));

        // 3. Scene prompt referencing unknown page rejected.
        let z_bad_prompt = make_zip(
            "bad-prompt",
            3,
            serde_json::json!({
                "scene_prompts": [{
                    "target_key": "page:ghost-page",
                    "prompt_text": "Lost note",
                    "updated_at": "1"
                }]
            }),
            vec![],
        );
        assert!(import_backup_from_bytes(&db, &z_bad_prompt)
            .unwrap_err()
            .contains("unknown target"));

        // 4. Artwork provenance hash mismatch against actual cover bytes rejected.
        let z_bad_hash = make_zip(
            "bad-hash",
            3,
            serde_json::json!({
                "artwork_assignments": [{
                    "target_key": "cover",
                    "sha256": wrong_hash,
                    "label": "Cover",
                    "role": "cover",
                    "source_note": "",
                    "provenance": "unverified/private"
                }]
            }),
            vec![("assets/cover.png", png)],
        );
        assert!(import_backup_from_bytes(&db, &z_bad_hash)
            .unwrap_err()
            .contains("hash mismatch"));

        // 5. Scene reference with mismatched asset_id rejected.
        let z_bad_ref = make_zip(
            "bad-ref",
            3,
            serde_json::json!({
                "scene_references": [{
                    "target_key": "page:p1",
                    "role": "character",
                    "asset_id": format!("ast_{}", "1".repeat(64)),
                    "sha256": wrong_hash,
                    "label": "Bad Ref",
                    "source_note": "",
                    "provenance": "unverified/private"
                }]
            }),
            vec![],
        );
        assert!(import_backup_from_bytes(&db, &z_bad_ref)
            .unwrap_err()
            .contains("identity is invalid"));

        assert_eq!(db.list_books().unwrap().len(), 1); // Only sample book
    }
}
