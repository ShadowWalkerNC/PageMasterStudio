//! Safe, offline, bounded EPUB parser, fidelity analyzer, and SQLite importer.
//!
//! Security & privacy rules:
//! - Zero network calls; `remote-resources` / `scripted` manifest items and external media URLs are rejected.
//! - Zero active scripts, event handlers (`on*`), `iframe`/`object`/`embed`/`form`/`base`, or `javascript:`/`data:` links.
//! - Bounded ZIP central-directory preflight, entry count, per-entry size, compression ratio, total expanded bytes,
//!   XML node count, XML nesting depth, and extracted text/artwork metadata budgets (matching `longform_epub.rs`).
//! - Source `.epub` files are opened read-only and never modified.

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use image::{DynamicImage, GenericImageView, ImageFormat};
use percent_encoding::percent_decode_str;
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::OpenOptions;
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use zip::ZipArchive;

use crate::db::{ArchiveBookImport, ArchivePageImport, Database, MAX_IMAGE_BYTES, MAX_PAGE_TEXT_BYTES};
use crate::models::{
    AGE_BANDS, AUTHOR_MAX_CHARS, BookWithPages, CAPTION_MAX_CHARS, CREDITS_MAX_CHARS,
    DEFAULT_COVER_COLOR, IMAGE_ALT_MAX_CHARS, PAGE_COUNT_MAX, PAGE_COUNT_MIN, TITLE_MAX_CHARS,
    TRIM_SQUARE_8X8, TRIM_TRADE_6X9, validate_trim,
};
use crate::publication::{blank, contains_markup};

const ARCHIVE_MAX: usize = 72 * 1024 * 1024;
const ENTRY_MAX: u64 = 64 * 1024 * 1024;
const EXPANDED_MAX: u64 = 256 * 1024 * 1024;
const XML_MAX: u64 = 8 * 1024 * 1024;
const ENTRIES_MAX: usize = 4096;
const RATIO_MAX: u64 = 200;
const XML_NODES_MAX: usize = 150_000;
const DEPTH_MAX: usize = 64;
const MANIFEST_META_MAX: usize = 8 * 1024 * 1024;
const TEXT_BYTES_MAX: usize = 32 * 1024 * 1024;
const TEXT_BLOCKS_MAX: usize = 100_000;
const ART_MARKERS_MAX: usize = 4096;
const MAX_STAGED_IMPORTS: usize = 8;
const MAX_STAGE_AGE_SECS: u64 = 15 * 60;
const MAX_PAGE_TARGET_CHARS: usize = 2200;
const EXCERPT_MAX_CHARS: usize = 360;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct EpubFidelityChecklist {
    pub has_cover: bool,
    pub toc_entries: usize,
    pub chapters: usize,
    pub headings: usize,
    pub bold_runs: usize,
    pub italic_runs: usize,
    pub inline_images: usize,
    pub captions: usize,
    pub footnotes: usize,
    pub page_breaks: usize,
    pub fixed_layout: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EpubPreviewPage {
    pub position: i64,
    pub chapter_title: Option<String>,
    pub original_excerpt: String,
    pub pagemaster_text: String,
    pub layout: String,
    pub wrap_hint: bool,
    pub caption: String,
    pub image_alt: String,
    pub image_thumbnail_data_uri: Option<String>,
    pub has_footnotes: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EpubFidelityReport {
    pub import_token: String,
    pub archive_sha256: String,
    pub title: String,
    pub author: String,
    pub language: Option<String>,
    pub rights_statement: Option<String>,
    pub trim: String,
    pub age_band: String,
    pub is_fixed_layout: bool,
    pub checklist: EpubFidelityChecklist,
    pub warnings: Vec<String>,
    pub pages: Vec<EpubPreviewPage>,
    pub can_commit: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EpubCommitOverrides {
    pub title: Option<String>,
    pub author: Option<String>,
    pub age_band: Option<String>,
    pub trim: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PreparedEpubPage {
    pub text: String,
    pub layout: String,
    pub image_alt: String,
    pub caption: String,
    pub image: Option<(String, Vec<u8>)>,
}

#[derive(Debug, Clone)]
pub struct PreparedEpubImport {
    pub import_token: String,
    pub archive_sha256: String,
    pub title: String,
    pub author: String,
    pub age_band: String,
    pub trim: String,
    pub cover_color: String,
    pub cover_alt: String,
    pub credits: String,
    pub cover_image: Option<(String, Vec<u8>)>,
    pub pages: Vec<PreparedEpubPage>,
    pub can_commit: bool,
}

#[derive(Clone, Default)]
pub struct EpubStagingStore(Arc<Mutex<HashMap<String, (Instant, PreparedEpubImport)>>>);

pub fn stage_epub_import(
    store: &EpubStagingStore,
    prepared: PreparedEpubImport,
) -> Result<(), String> {
    if !prepared.can_commit || prepared.import_token.trim().is_empty() {
        return Err("EPUB import failed validation and cannot be staged.".into());
    }
    let mut guard = store
        .0
        .lock()
        .map_err(|_| "Could not access EPUB staging store.".to_string())?;
    guard.retain(|_, (ts, _)| ts.elapsed().as_secs() <= MAX_STAGE_AGE_SECS);
    if guard.len() >= MAX_STAGED_IMPORTS {
        if let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, (ts, _))| *ts)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
    }
    guard.insert(prepared.import_token.clone(), (Instant::now(), prepared));
    Ok(())
}

pub fn take_staged_epub_import(
    store: &EpubStagingStore,
    import_token: &str,
    expected_sha256: &str,
) -> Result<PreparedEpubImport, String> {
    let mut guard = store
        .0
        .lock()
        .map_err(|_| "Could not access EPUB staging store.".to_string())?;
    guard.retain(|_, (ts, _)| ts.elapsed().as_secs() <= MAX_STAGE_AGE_SECS);
    let Some((_, prepared)) = guard.remove(import_token) else {
        return Err("EPUB preview expired or was already imported. Inspect the EPUB again.".into());
    };
    if prepared.archive_sha256 != expected_sha256 {
        return Err("EPUB archive fingerprint mismatch. Inspect the EPUB again.".into());
    }
    Ok(prepared)
}

pub fn discard_staged_epub_import(store: &EpubStagingStore, import_token: &str) {
    if let Ok(mut guard) = store.0.lock() {
        guard.remove(import_token);
    }
}

fn err(s: &str) -> String {
    s.to_owned()
}

fn digest_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn normalize(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            break;
        }
        out.push(ch);
    }
    out
}

fn sanitize_plain_field(s: &str, max_chars: usize) -> String {
    let cleaned = normalize(s).replace('<', " ").replace('>', " ");
    let normalized = normalize(&cleaned);
    let mut out = truncate_chars(&normalized, max_chars);
    if contains_markup(&out) {
        out = out.replace("javascript:", "javascript ");
    }
    out.trim().to_string()
}

fn u16_at(b: &[u8], at: usize) -> Result<usize, String> {
    let s = b
        .get(at..at + 2)
        .ok_or_else(|| err("Truncated ZIP structure"))?;
    Ok(u16::from_le_bytes([s[0], s[1]]) as usize)
}

fn u32_at(b: &[u8], at: usize) -> Result<usize, String> {
    let s = b
        .get(at..at + 4)
        .ok_or_else(|| err("Truncated ZIP structure"))?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize)
}

fn part_safe(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.ends_with(['.', ' '])
        && !s.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    '\\' | ':' | '?' | '#' | '%' | '*' | '<' | '>' | '|' | '"'
                )
        })
}

fn zip_path(raw: &str) -> Result<String, String> {
    let p = raw.strip_suffix('/').unwrap_or(raw);
    if p.is_empty() || !p.split('/').all(part_safe) {
        return Err(err("Unsafe ZIP path"));
    }
    Ok(p.to_owned())
}

fn central_preflight(b: &[u8]) -> Result<usize, String> {
    if !(22..=ARCHIVE_MAX).contains(&b.len()) {
        return Err(err("EPUB archive size outside supported limits (max 72 MiB)."));
    }
    let mut ends = (b.len().saturating_sub(65_557)..=b.len() - 22)
        .rev()
        .filter(|&i| {
            b.get(i..i + 4) == Some(b"PK\x05\x06")
                && u16_at(b, i + 20)
                    .ok()
                    .is_some_and(|c| i + 22 + c == b.len())
        });
    let end = ends.next().ok_or_else(|| err("ZIP end record missing"))?;
    if ends.next().is_some() {
        return Err(err("Ambiguous ZIP end records"));
    }
    let count = u16_at(b, end + 10)?;
    if u16_at(b, end + 4)? != 0
        || u16_at(b, end + 6)? != 0
        || u16_at(b, end + 8)? != count
        || count == 0
        || count > ENTRIES_MAX
    {
        return Err(err("Unsupported split ZIP or entry count"));
    }
    let size = u32_at(b, end + 12)?;
    let start = u32_at(b, end + 16)?;
    if start.checked_add(size) != Some(end) || b.get(..4) != Some(b"PK\x03\x04") {
        return Err(err("Unsupported ZIP directory layout"));
    }
    let mut pos = start;
    let mut names = BTreeSet::new();
    for _ in 0..count {
        if b.get(pos..pos + 4) != Some(b"PK\x01\x02") || pos + 46 > end {
            return Err(err("Invalid ZIP central directory"));
        }
        let len = u16_at(b, pos + 28)?;
        let extra = u16_at(b, pos + 30)?;
        let comment = u16_at(b, pos + 32)?;
        let after = pos
            .checked_add(46 + len + extra + comment)
            .filter(|&n| n <= end)
            .ok_or_else(|| err("Invalid ZIP directory length"))?;
        if u16_at(b, pos + 34)? != 0 {
            return Err(err("Split archive not supported"));
        }
        let name = b
            .get(pos + 46..pos + 46 + len)
            .ok_or_else(|| err("Missing ZIP entry name"))?;
        let text = std::str::from_utf8(name).map_err(|_| err("ZIP paths must be UTF-8"))?;
        let key = zip_path(text)?.to_ascii_lowercase();
        if !names.insert(key) {
            return Err(err("Duplicate or colliding ZIP entry"));
        }
        let local = u32_at(b, pos + 42)?;
        if local >= start || b.get(local..local + 4) != Some(b"PK\x03\x04") {
            return Err(err("Invalid local ZIP header"));
        }
        let n = u16_at(b, local + 26)?;
        if b.get(local + 30..local + 30 + n) != Some(name) {
            return Err(err("ZIP local and central names differ"));
        }
        pos = after;
    }
    if pos != end {
        return Err(err("ZIP directory count mismatch"));
    }
    Ok(count)
}

fn resolve_ref(base: &str, reference: &str, allow_fragment: bool) -> Result<(String, Option<String>), String> {
    let trimmed = reference.trim();
    if trimmed.is_empty() || trimmed.contains('?') {
        return Err(err("Unsupported EPUB reference"));
    }
    let (raw, fragment) = trimmed
        .split_once('#')
        .map_or((trimmed, None), |(a, b)| (a, Some(b.to_owned())));
    if fragment.is_some() && !allow_fragment {
        return Err(err("Manifest path cannot contain fragment"));
    }
    if raw.is_empty() && fragment.is_some() {
        return Ok((base.to_owned(), fragment));
    }
    let v = raw.as_bytes();
    let mut i = 0;
    while i < v.len() {
        if v[i] == b'%' {
            if i + 2 >= v.len() || !v[i + 1].is_ascii_hexdigit() || !v[i + 2].is_ascii_hexdigit() {
                return Err(err("Invalid percent encoding"));
            }
            let pair = &raw[i + 1..i + 3];
            if pair.eq_ignore_ascii_case("2f") || pair.eq_ignore_ascii_case("5c") {
                return Err(err("Encoded separator rejected"));
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    let decoded = percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| err("Reference encoding must be UTF-8"))?;
    if decoded.starts_with('/') || decoded.contains('\\') || decoded.contains(':') {
        return Err(err("External or absolute EPUB reference"));
    }
    let mut parts: Vec<&str> = base
        .rsplit_once('/')
        .map_or(Vec::new(), |(dir, _)| dir.split('/').collect());
    for s in decoded.split('/') {
        match s {
            "." | "" => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(err("EPUB path escapes archive"));
                }
            }
            _ if part_safe(s) => parts.push(s),
            _ => return Err(err("Unsafe EPUB reference")),
        }
    }
    if parts.is_empty() {
        return Err(err("Empty EPUB path"));
    }
    Ok((parts.join("/"), fragment))
}

struct Archive<'a> {
    zip: ZipArchive<Cursor<&'a [u8]>>,
    files: BTreeSet<String>,
}

impl<'a> Archive<'a> {
    fn open(b: &'a [u8]) -> Result<Self, String> {
        let count = central_preflight(b)?;
        let mut zip = ZipArchive::new(Cursor::new(b)).map_err(|e| e.to_string())?;
        if zip.len() != count || zip.offset() != 0 {
            return Err(err("ZIP entry mismatch"));
        }
        let mut files = BTreeSet::new();
        let mut total = 0u64;
        for i in 0..zip.len() {
            let f = zip.by_index(i).map_err(|e| e.to_string())?;
            let p = zip_path(f.name())?;
            if f.is_symlink() || f.encrypted() || f.enclosed_name().is_none() {
                return Err(err("Unsupported archive link, encrypted entry or path"));
            }
            if let Some(mode) = f.unix_mode() {
                let kind = mode & 0o170000;
                if kind != 0 && kind != 0o100000 && kind != 0o040000 {
                    return Err(err("Nonregular archive entry"));
                }
            }
            if f.size() > ENTRY_MAX
                || f.size() > f.compressed_size().saturating_mul(RATIO_MAX).max(4096)
            {
                return Err(err("ZIP expansion limit exceeded"));
            }
            total = total
                .checked_add(f.size())
                .filter(|n| *n <= EXPANDED_MAX)
                .ok_or_else(|| err("ZIP aggregate expansion limit exceeded"))?;
            if !f.is_dir() {
                files.insert(p);
            }
        }
        let mut a = Self { zip, files };
        if a.read("mimetype", 128)? != b"application/epub+zip" {
            return Err(err("Not an EPUB mimetype"));
        }
        Ok(a)
    }

    fn read(&mut self, p: &str, max: u64) -> Result<Vec<u8>, String> {
        if !self.files.contains(p) {
            return Err(format!("Referenced EPUB entry missing: {p}"));
        }
        let f = self.zip.by_name(p).map_err(|e| e.to_string())?;
        let expected = f.size();
        if expected > max {
            return Err(err("EPUB entry exceeds inspection limit"));
        }
        let mut v = Vec::new();
        f.take(max + 1)
            .read_to_end(&mut v)
            .map_err(|_| err("Unreadable or corrupt EPUB entry"))?;
        if v.len() as u64 != expected {
            return Err(err("ZIP size mismatch"));
        }
        Ok(v)
    }

    fn xml(&mut self, p: &str, html: bool) -> Result<Node, String> {
        parse_xml(&self.read(p, XML_MAX)?, html)
    }
}

#[derive(Debug)]
enum Child {
    Text(String),
    Element(Node),
}

#[derive(Debug)]
struct Node {
    name: String,
    attrs: BTreeMap<String, String>,
    children: Vec<Child>,
}

impl Node {
    fn attr(&self, k: &str) -> Option<&str> {
        self.attrs.get(k).map(String::as_str)
    }

    fn attr_ignore_ns(&self, local: &str) -> Option<&str> {
        if let Some(v) = self.attrs.get(local) {
            return Some(v.as_str());
        }
        let suffix = format!(":{local}");
        self.attrs
            .iter()
            .find(|(k, _)| k.ends_with(&suffix))
            .map(|(_, v)| v.as_str())
    }

    fn elements(&self) -> impl Iterator<Item = &Node> {
        self.children.iter().filter_map(|c| match c {
            Child::Element(n) => Some(n),
            _ => None,
        })
    }

    fn child(&self, k: &str) -> Result<&Node, String> {
        let mut nodes = self.elements().filter(|n| n.name == k);
        let n = nodes
            .next()
            .ok_or_else(|| format!("Required XML element missing: {k}"))?;
        if nodes.next().is_some() {
            return Err(format!("Duplicate required XML element: {k}"));
        }
        Ok(n)
    }

    fn text(&self, out: &mut String) {
        for c in &self.children {
            match c {
                Child::Text(s) => out.push_str(s),
                Child::Element(n) => n.text(out),
            }
        }
    }

    fn normalized_text(&self) -> String {
        let mut t = String::new();
        self.text(&mut t);
        normalize(&t)
    }
}

fn build_node(e: &BytesStart<'_>) -> Result<Node, String> {
    let name = e.local_name().as_ref().to_owned();
    let mut attrs = BTreeMap::new();
    for a in e.attributes() {
        let a = a.map_err(|e| e.to_string())?;
        let key = a.key.as_ref().to_owned();
        let value = a
            .normalized_value(quick_xml::XmlVersion::default())
            .map_err(|e| e.to_string())?
            .into_owned();
        if attrs.insert(key, value).is_some() {
            return Err(err("Duplicate XML attribute"));
        }
    }
    Ok(Node {
        name,
        attrs,
        children: Vec::new(),
    })
}

fn place_node(n: Node, stack: &mut [Node], root: &mut Option<Node>) -> Result<(), String> {
    if let Some(parent) = stack.last_mut() {
        parent.children.push(Child::Element(n));
    } else if root.replace(n).is_some() {
        return Err(err("Multiple XML roots"));
    }
    Ok(())
}

fn push_text(stack: &mut [Node], s: &str) -> Result<(), String> {
    if s.chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err(err("Invalid XML text character"));
    }
    if let Some(n) = stack.last_mut() {
        n.children.push(Child::Text(s.to_owned()));
    } else if !s.trim().is_empty() {
        return Err(err("XML text outside root"));
    }
    Ok(())
}

fn parse_xml(bytes: &[u8], html: bool) -> Result<Node, String> {
    let raw = std::str::from_utf8(bytes).map_err(|_| err("Only UTF-8 EPUB XML supported"))?;
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut r = Reader::from_str(text);
    let mut stack: Vec<Node> = Vec::new();
    let mut root = None;
    let mut nodes = 0usize;
    loop {
        nodes += 1;
        if nodes > XML_NODES_MAX {
            return Err(err("XML event limit exceeded"));
        }
        match r.read_event().map_err(|e| e.to_string())? {
            Event::Start(e) => {
                if stack.len() >= DEPTH_MAX {
                    return Err(err("XML nesting limit exceeded"));
                }
                stack.push(build_node(&e)?);
            }
            Event::Empty(e) => place_node(build_node(&e)?, &mut stack, &mut root)?,
            Event::End(_) => {
                let n = stack.pop().ok_or_else(|| err("Unmatched XML close"))?;
                place_node(n, &mut stack, &mut root)?;
            }
            Event::Text(e) => push_text(&mut stack, &e.xml10_content())?,
            Event::CData(e) => push_text(&mut stack, &e.xml10_content())?,
            Event::GeneralRef(e) => {
                let s = if let Some(c) = e.resolve_char_ref().map_err(|e| e.to_string())? {
                    c.to_string()
                } else {
                    let name = e.xml10_content();
                    match name.as_ref() {
                        "amp" => "&",
                        "lt" => "<",
                        "gt" => ">",
                        "apos" => "'",
                        "quot" => "\"",
                        "nbsp" if html => "\u{00A0}",
                        "mdash" if html => "\u{2014}",
                        "ndash" if html => "\u{2013}",
                        "hellip" if html => "\u{2026}",
                        "lsquo" if html => "\u{2018}",
                        "rsquo" if html => "\u{2019}",
                        "ldquo" if html => "\u{201C}",
                        "rdquo" if html => "\u{201D}",
                        "laquo" if html => "\u{00AB}",
                        "raquo" if html => "\u{00BB}",
                        "bull" if html => "\u{2022}",
                        "middot" if html => "\u{00B7}",
                        "copy" if html => "\u{00A9}",
                        "reg" if html => "\u{00AE}",
                        "trade" if html => "\u{2122}",
                        "deg" if html => "\u{00B0}",
                        "times" if html => "\u{00D7}",
                        "divide" if html => "\u{00F7}",
                        "plusmn" if html => "\u{00B1}",
                        "shy" if html => "",
                        _ => return Err(err("Unsupported XML entity")),
                    }
                    .to_owned()
                };
                push_text(&mut stack, &s)?;
            }
            Event::DocType(e) => {
                let dt = e.xml10_content();
                let trimmed = dt.trim();
                let is_safe_xhtml_dt = html
                    && !trimmed.contains('[')
                    && (trimmed.eq_ignore_ascii_case("html")
                        || trimmed.to_ascii_lowercase().starts_with("html public")
                        || trimmed.to_ascii_lowercase().starts_with("html system"));
                let is_safe_ncx_dt = !trimmed.contains('[')
                    && trimmed.to_ascii_lowercase().starts_with("ncx public");
                if !is_safe_xhtml_dt && !is_safe_ncx_dt {
                    return Err(err("DTD or internal entity subset rejected"));
                }
            }
            Event::Decl(_) | Event::Comment(_) => {}
            Event::PI(_) => return Err(err("Processing instruction rejected")),
            Event::Eof => break,
        }
    }
    if !stack.is_empty() {
        return Err(err("Unclosed XML root"));
    }
    root.ok_or_else(|| err("Missing XML root"))
}

#[derive(Clone)]
struct ManifestItem {
    id: String,
    path: String,
    media: String,
}

fn metadata_values(n: &Node, k: &str) -> Vec<String> {
    n.elements()
        .filter(|x| x.name == k)
        .map(Node::normalized_text)
        .filter(|s| !s.is_empty())
        .collect()
}

fn metadata_one(n: &Node, k: &str) -> Option<String> {
    metadata_values(n, k).into_iter().next()
}

fn req_attr<'a>(n: &'a Node, k: &str) -> Result<&'a str, String> {
    n.attr(k)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Required EPUB attribute missing: {k}"))
}

fn is_admitted_raster(media: &str) -> bool {
    matches!(media, "image/png" | "image/jpeg" | "image/webp")
}

fn is_art_media(media: &str) -> bool {
    matches!(
        media,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/svg+xml"
    )
}

fn validate_and_decode_raster(bytes: &[u8]) -> Result<(&'static str, String, (u32, u32)), String> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("EPUB image exceeds 10 MiB limit or is empty.".into());
    }
    let format = image::guess_format(bytes)
        .map_err(|_| "Unsupported EPUB image bytes (expected PNG, JPEG, or WebP).".to_string())?;
    let ext = match format {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpg",
        ImageFormat::WebP => "webp",
        _ => return Err("Unsupported EPUB image format (expected PNG, JPEG, or WebP).".into()),
    };
    let decoded = image::load_from_memory_with_format(bytes, format)
        .map_err(|_| "EPUB image failed to decode cleanly.".to_string())?;
    let thumb = make_thumbnail_data_uri(&decoded)?;
    Ok((ext, thumb, decoded.dimensions()))
}

fn make_thumbnail_data_uri(img: &DynamicImage) -> Result<String, String> {
    let (w, h) = img.dimensions();
    let thumb = if w > 320 || h > 320 {
        img.thumbnail(320, 320)
    } else {
        img.clone()
    };
    let mut cursor = Cursor::new(Vec::new());
    thumb
        .write_to(&mut cursor, ImageFormat::Png)
        .map_err(|e| format!("Could not encode preview thumbnail: {e}"))?;
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64.encode(cursor.into_inner())
    ))
}

fn parse_nav_toc(nav_root: &Node, nav_path: &str, out: &mut Vec<(String, String)>) {
    fn find_nav_links(n: &Node, nav_path: &str, out: &mut Vec<(String, String)>) {
        if n.name == "a" {
            if let Some(href) = n.attr("href") {
                if let Ok((target, _)) = resolve_ref(nav_path, href, true) {
                    let label = n.normalized_text();
                    if !label.is_empty() {
                        out.push((target, label));
                    }
                }
            }
            return;
        }
        for child in n.elements() {
            find_nav_links(child, nav_path, out);
        }
    }

    fn walk_nav(n: &Node, nav_path: &str, out: &mut Vec<(String, String)>) {
        if n.name == "nav" {
            let nav_type = n.attr_ignore_ns("type").unwrap_or("");
            if nav_type.split_whitespace().any(|t| t == "toc") || out.is_empty() {
                let mut found = Vec::new();
                find_nav_links(n, nav_path, &mut found);
                if !found.is_empty() {
                    if nav_type.split_whitespace().any(|t| t == "toc") {
                        *out = found;
                        return;
                    }
                    *out = found;
                }
            }
        }
        for child in n.elements() {
            walk_nav(child, nav_path, out);
        }
    }

    walk_nav(nav_root, nav_path, out);
}

fn parse_ncx_toc(ncx_root: &Node, ncx_path: &str, out: &mut Vec<(String, String)>) {
    fn walk_point(n: &Node, ncx_path: &str, out: &mut Vec<(String, String)>) {
        if n.name == "navPoint" {
            let label = n
                .elements()
                .find(|c| c.name == "navLabel")
                .and_then(|nl| nl.elements().find(|t| t.name == "text"))
                .map(Node::normalized_text)
                .unwrap_or_default();
            let src = n
                .elements()
                .find(|c| c.name == "content")
                .and_then(|c| c.attr("src"));
            if let Some(src_val) = src {
                if let Ok((target, _)) = resolve_ref(ncx_path, src_val, true) {
                    if !label.is_empty() {
                        out.push((target, label));
                    }
                }
            }
        }
        for child in n.elements() {
            walk_point(child, ncx_path, out);
        }
    }

    walk_point(ncx_root, ncx_path, out);
}

#[derive(Default)]
struct Budget {
    text_blocks: usize,
    text_bytes: usize,
    art_markers: usize,
}

impl Budget {
    fn add_text(&mut self, len: usize) -> Result<(), String> {
        if self.text_blocks >= TEXT_BLOCKS_MAX || self.text_bytes.saturating_add(len) > TEXT_BYTES_MAX {
            return Err(err("EPUB extracted text exceeds safe limits"));
        }
        self.text_blocks += 1;
        self.text_bytes += len;
        Ok(())
    }

    fn add_art(&mut self) -> Result<(), String> {
        if self.art_markers >= ART_MARKERS_MAX {
            return Err(err("EPUB extracted artwork count exceeds safe limits"));
        }
        self.art_markers += 1;
        Ok(())
    }
}

#[derive(Clone, Debug)]
struct ExtractedImage {
    path: String,
    alt: String,
    caption: String,
    wrap_hint: bool,
    unlabeled_enlarge_control: bool,
}

#[derive(Clone, Debug)]
enum ChapterEvent {
    Heading(String),
    Paragraph { raw: String, formatted: String },
    Image(ExtractedImage),
    PageBreak,
}

struct ChapterExtractor<'a> {
    chapter_path: &'a str,
    manifest_by_path: &'a BTreeMap<String, String>,
    budget: &'a mut Budget,
    events: Vec<ChapterEvent>,
    footnotes: BTreeMap<String, String>,
    referenced_note_ids: Vec<String>,
    checklist: &'a mut EpubFidelityChecklist,
    warnings: &'a mut Vec<String>,
    stripped_external_links: usize,
    in_footnote_container: bool,
    pending_raw: String,
    pending_fmt: String,
    in_bold: bool,
    in_italic: bool,
    bold_buf: String,
    italic_buf: String,
}

impl<'a> ChapterExtractor<'a> {
    fn new(
        chapter_path: &'a str,
        manifest_by_path: &'a BTreeMap<String, String>,
        budget: &'a mut Budget,
        checklist: &'a mut EpubFidelityChecklist,
        warnings: &'a mut Vec<String>,
    ) -> Self {
        Self {
            chapter_path,
            manifest_by_path,
            budget,
            events: Vec::new(),
            footnotes: BTreeMap::new(),
            referenced_note_ids: Vec::new(),
            checklist,
            warnings,
            stripped_external_links: 0,
            in_footnote_container: false,
            pending_raw: String::new(),
            pending_fmt: String::new(),
            in_bold: false,
            in_italic: false,
            bold_buf: String::new(),
            italic_buf: String::new(),
        }
    }

    fn push_str(&mut self, s: &str) {
        self.pending_raw.push_str(s);
        if self.in_bold {
            self.bold_buf.push_str(s);
        } else if self.in_italic {
            self.italic_buf.push_str(s);
        } else {
            self.pending_fmt.push_str(s);
        }
    }

    fn flush_inline_styles(&mut self) {
        if !self.bold_buf.is_empty() {
            let raw = std::mem::take(&mut self.bold_buf);
            let leading = raw.starts_with(char::is_whitespace);
            let trailing = raw.ends_with(char::is_whitespace);
            let trimmed = normalize(&raw).replace('*', "");
            if !trimmed.is_empty() {
                if leading && !self.pending_fmt.ends_with(char::is_whitespace) {
                    self.pending_fmt.push(' ');
                }
                self.pending_fmt.push_str("**");
                self.pending_fmt.push_str(&trimmed);
                self.pending_fmt.push_str("**");
                if trailing {
                    self.pending_fmt.push(' ');
                }
                self.checklist.bold_runs += 1;
            }
        }
        if !self.italic_buf.is_empty() {
            let raw = std::mem::take(&mut self.italic_buf);
            let leading = raw.starts_with(char::is_whitespace);
            let trailing = raw.ends_with(char::is_whitespace);
            let trimmed = normalize(&raw).replace('*', "");
            if !trimmed.is_empty() {
                if leading && !self.pending_fmt.ends_with(char::is_whitespace) {
                    self.pending_fmt.push(' ');
                }
                self.pending_fmt.push('*');
                self.pending_fmt.push_str(&trimmed);
                self.pending_fmt.push('*');
                if trailing {
                    self.pending_fmt.push(' ');
                }
                self.checklist.italic_runs += 1;
            }
        }
    }

    fn flush_paragraph(&mut self) -> Result<(), String> {
        self.flush_inline_styles();
        let raw = normalize(&self.pending_raw);
        let fmt = normalize(&self.pending_fmt);
        self.pending_raw.clear();
        self.pending_fmt.clear();
        if !fmt.is_empty() {
            let safe_fmt = sanitize_plain_text_keep_newlines(&fmt);
            if !safe_fmt.is_empty() {
                self.budget.add_text(safe_fmt.len())?;
                self.events.push(ChapterEvent::Paragraph {
                    raw,
                    formatted: safe_fmt,
                });
            }
        }
        Ok(())
    }

    fn inert_external_anchor(&mut self, href: &str) -> Result<bool, String> {
        let lower = href.trim().to_ascii_lowercase();
        if !lower.starts_with("https://") && !lower.starts_with("http://") {
            return Ok(false);
        }
        if href
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
        {
            return Err(err("Malformed external anchor"));
        }
        let parsed = url::Url::parse(href).map_err(|_| err("Malformed external anchor"))?;
        if !matches!(parsed.scheme(), "https" | "http")
            || parsed.host().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(err("Unsupported external anchor"));
        }
        self.stripped_external_links += 1;
        Ok(true)
    }

    fn check_node_safety(&mut self, n: &Node) -> Result<(), String> {
        let lower_tag = n.name.to_ascii_lowercase();
        if matches!(
            lower_tag.as_str(),
            "script"
                | "iframe"
                | "object"
                | "embed"
                | "form"
                | "math"
                | "audio"
                | "video"
                | "base"
        ) {
            return Err(format!("Active or unsupported HTML element: <{lower_tag}>"));
        }
        for (k, v) in &n.attrs {
            let k_lower = k.to_ascii_lowercase();
            if k_lower.starts_with("on")
                || matches!(
                    k_lower.as_str(),
                    "srcset" | "srcdoc" | "xml:base" | "action" | "formaction"
                )
            {
                return Err(format!("Active or unsupported HTML attribute: {k_lower}"));
            }
            if matches!(
                k_lower.as_str(),
                "href" | "src" | "poster" | "data" | "xlink:href"
            ) {
                if n.name == "a" && k_lower == "href" && self.inert_external_anchor(v)? {
                    continue;
                }
                let (p, _) = resolve_ref(self.chapter_path, v, true)?;
                if p != self.chapter_path && !self.manifest_by_path.contains_key(&p) {
                    return Err(format!("HTML reference not admitted in EPUB manifest: {p}"));
                }
            }
        }
        Ok(())
    }

    fn extract_svg_cover(&mut self, n: &Node) -> Result<(), String> {
        if n.attr("xmlns") != Some("http://www.w3.org/2000/svg")
            || n.attrs.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "xmlns"
                        | "xmlns:xlink"
                        | "height"
                        | "width"
                        | "preserveAspectRatio"
                        | "version"
                        | "viewBox"
                )
            })
            || n.attr("xmlns:xlink")
                .is_some_and(|v| v != "http://www.w3.org/1999/xlink")
            || n.children
                .iter()
                .any(|c| matches!(c, Child::Text(s) if !s.trim().is_empty()))
        {
            return Err(err("Unsupported SVG cover wrapper"));
        }
        let mut children = n.elements();
        let image = children
            .next()
            .ok_or_else(|| err("SVG cover image missing"))?;
        if children.next().is_some()
            || image.name != "image"
            || image
                .attrs
                .keys()
                .any(|k| !matches!(k.as_str(), "width" | "height" | "href" | "xlink:href"))
            || image
                .children
                .iter()
                .any(|c| !matches!(c, Child::Text(s) if s.trim().is_empty()))
        {
            return Err(err("Unsupported SVG cover image"));
        }
        let href = match (image.attr("href"), image.attr("xlink:href")) {
            (Some(h), None) => h,
            (None, Some(h)) if n.attr("xmlns:xlink") == Some("http://www.w3.org/1999/xlink") => h,
            _ => return Err(err("Ambiguous SVG cover reference")),
        };
        let (path, _) = resolve_ref(self.chapter_path, href, false)?;
        if !self.manifest_by_path.get(&path).is_some_and(|m| is_admitted_raster(m)) {
            return Err(err("SVG cover does not reference an admitted PNG/JPG/WebP image"));
        }
        self.flush_paragraph()?;
        self.budget.add_art()?;
        self.checklist.inline_images += 1;
        self.events.push(ChapterEvent::Image(ExtractedImage {
            path,
            alt: String::new(),
            caption: String::new(),
            wrap_hint: false,
            unlabeled_enlarge_control: false,
        }));
        Ok(())
    }

    fn has_pagebreak_hint(n: &Node) -> bool {
        let epub_type = n.attr_ignore_ns("type").unwrap_or("");
        let role = n.attr("role").unwrap_or("");
        let class = n.attr("class").unwrap_or("").to_ascii_lowercase();
        let style = n.attr("style").unwrap_or("").to_ascii_lowercase();
        epub_type.split_whitespace().any(|t| t == "pagebreak")
            || role.split_whitespace().any(|r| r == "doc-pagebreak")
            || class.split_whitespace().any(|c| c == "pagebreak" || c == "page-break")
            || style.contains("page-break-before: always")
            || style.contains("page-break-before:always")
            || style.contains("break-before: page")
            || style.contains("break-before:page")
    }

    fn has_wrap_hint(n: &Node) -> bool {
        let style = n.attr("style").unwrap_or("").to_ascii_lowercase();
        let class = n.attr("class").unwrap_or("").to_ascii_lowercase();
        style.contains("float:")
            || style.contains("float :")
            || class.contains("wrap")
            || class.contains("float")
            || class.contains("side-by-side")
            || class.contains("inline-art")
    }

    fn is_footnote_def(n: &Node) -> bool {
        let epub_type = n.attr_ignore_ns("type").unwrap_or("");
        let role = n.attr("role").unwrap_or("");
        let class = n.attr("class").unwrap_or("").to_ascii_lowercase();
        epub_type
            .split_whitespace()
            .any(|t| matches!(t, "footnote" | "endnote" | "rearnote"))
            || role
                .split_whitespace()
                .any(|r| matches!(r, "doc-footnote" | "doc-endnote" | "doc-rearnote"))
            || (n.name == "aside" && (n.attr("id").is_some() || class.contains("note")))
    }

    fn is_footnotes_section(n: &Node) -> bool {
        let epub_type = n.attr_ignore_ns("type").unwrap_or("");
        let role = n.attr("role").unwrap_or("");
        epub_type
            .split_whitespace()
            .any(|t| matches!(t, "footnotes" | "endnotes" | "rearnotes"))
            || role.split_whitespace().any(|r| r == "doc-endnotes")
    }

    fn walk_check_only(&mut self, n: &Node) -> Result<(), String> {
        if n.name == "svg" {
            return Err(err("SVG not allowed inside head/style"));
        }
        self.check_node_safety(n)?;
        for child in n.elements() {
            self.walk_check_only(child)?;
        }
        Ok(())
    }

    fn walk(&mut self, n: &Node) -> Result<(), String> {
        if n.name == "svg" {
            return self.extract_svg_cover(n);
        }
        self.check_node_safety(n)?;

        if matches!(n.name.as_str(), "head" | "style") {
            for child in n.elements() {
                self.walk_check_only(child)?;
            }
            return Ok(());
        }

        if Self::has_pagebreak_hint(n) {
            self.flush_paragraph()?;
            self.checklist.page_breaks += 1;
            self.events.push(ChapterEvent::PageBreak);
            if n.name == "span" && n.children.is_empty() {
                return Ok(());
            }
        }

        // Footnote/endnote section or definition
        if Self::is_footnote_def(n)
            || (self.in_footnote_container
                && n.attr("id").is_some()
                && (matches!(n.name.as_str(), "li" | "p")
                    || (n.name == "div"
                        && !n.elements().any(|c| {
                            matches!(c.name.as_str(), "ol" | "ul" | "li" | "aside")
                                || Self::is_footnote_def(c)
                        }))))
        {
            self.flush_paragraph()?;
            let note_text = sanitize_plain_field(&n.normalized_text(), 800);
            if !note_text.is_empty() {
                let key = n
                    .attr("id")
                    .map(|s| format!("{}#{s}", self.chapter_path))
                    .unwrap_or_else(|| format!("{}#inline-{}", self.chapter_path, self.footnotes.len() + 1));
                if !self.footnotes.contains_key(&key) {
                    self.checklist.footnotes += 1;
                }
                self.footnotes.insert(key.clone(), note_text);
                if !self.in_footnote_container {
                    self.referenced_note_ids.push(key);
                }
            }
            return Ok(());
        }

        if Self::is_footnotes_section(n) {
            self.flush_paragraph()?;
            let prev = self.in_footnote_container;
            self.in_footnote_container = true;
            for child in n.elements() {
                self.walk(child)?;
            }
            self.in_footnote_container = prev;
            return Ok(());
        }

        // Note reference link (<a epub:type="noteref" href="#fn1">1</a>)
        if n.name == "a" {
            let epub_type = n.attr_ignore_ns("type").unwrap_or("");
            let role = n.attr("role").unwrap_or("");
            let is_noteref = epub_type.split_whitespace().any(|t| t == "noteref")
                || role.split_whitespace().any(|r| r == "doc-noteref");
            if let Some(href) = n.attr("href") {
                if !href.to_ascii_lowercase().starts_with("http") {
                    if let Ok((target_path, Some(frag))) = resolve_ref(self.chapter_path, href, true) {
                        if is_noteref || frag.starts_with("fn") || frag.starts_with("note") || frag.starts_with("endnote") {
                            let key = format!("{target_path}#{frag}");
                            self.referenced_note_ids.push(key);
                            let label = n.normalized_text();
                            let marker = if label.is_empty() {
                                format!("[{}]", self.referenced_note_ids.len())
                            } else {
                                format!("[{}]", label.trim_matches(|c| c == '[' || c == ']'))
                            };
                            self.push_str(&marker);
                            return Ok(());
                        }
                    }
                }
            }
        }

        // Headings h1..h6
        if matches!(n.name.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
            self.flush_paragraph()?;
            let heading_raw = n.normalized_text();
            let safe_heading = sanitize_plain_field(&heading_raw, 200);
            if !safe_heading.is_empty() {
                self.budget.add_text(safe_heading.len())?;
                self.checklist.headings += 1;
                self.events.push(ChapterEvent::Heading(safe_heading));
            }
            return Ok(());
        }

        // Figure with optional img + figcaption
        if n.name == "figure" {
            self.flush_paragraph()?;
            let wrap = Self::has_wrap_hint(n);
            let mut img_node: Option<&Node> = None;
            let mut caption_text = String::new();
            fn scan_figure<'n>(
                cur: &'n Node,
                img_out: &mut Option<&'n Node>,
                cap_out: &mut String,
            ) {
                if cur.name == "img" && img_out.is_none() {
                    *img_out = Some(cur);
                } else if cur.name == "figcaption" {
                    let t = cur.normalized_text();
                    if !t.is_empty() {
                        *cap_out = t;
                    }
                } else {
                    for child in cur.elements() {
                        scan_figure(child, img_out, cap_out);
                    }
                }
            }
            scan_figure(n, &mut img_node, &mut caption_text);
            if let Some(img) = img_node {
                self.record_img(img, Some(&caption_text), wrap)?;
                return Ok(());
            }
        }

        if n.name == "img" {
            self.flush_paragraph()?;
            let wrap = Self::has_wrap_hint(n);
            self.record_img(n, None, wrap)?;
            return Ok(());
        }

        if n.name == "br" {
            self.flush_paragraph()?;
            return Ok(());
        }

        if n.name == "hr" {
            self.flush_paragraph()?;
            let style = n.attr("style").unwrap_or("").to_ascii_lowercase();
            let class = n.attr("class").unwrap_or("").to_ascii_lowercase();
            if style.contains("page-break") || class.contains("page") {
                self.checklist.page_breaks += 1;
                self.events.push(ChapterEvent::PageBreak);
            }
            return Ok(());
        }

        // Inline emphasis
        let is_bold_tag = matches!(n.name.as_str(), "strong" | "b") && !self.in_bold && !self.in_italic;
        let is_italic_tag = matches!(n.name.as_str(), "em" | "i") && !self.in_bold && !self.in_italic;
        if is_bold_tag {
            self.flush_inline_styles();
            self.in_bold = true;
            for c in &n.children {
                match c {
                    Child::Text(s) => self.push_str(s),
                    Child::Element(child) => self.walk(child)?,
                }
            }
            self.flush_inline_styles();
            self.in_bold = false;
            return Ok(());
        }
        if is_italic_tag {
            self.flush_inline_styles();
            self.in_italic = true;
            for c in &n.children {
                match c {
                    Child::Text(s) => self.push_str(s),
                    Child::Element(child) => self.walk(child)?,
                }
            }
            self.flush_inline_styles();
            self.in_italic = false;
            return Ok(());
        }

        let is_block = matches!(
            n.name.as_str(),
            "p" | "div"
                | "section"
                | "article"
                | "li"
                | "blockquote"
                | "pre"
                | "tr"
                | "figcaption"
                | "aside"
                | "header"
                | "footer"
        );
        if is_block {
            self.flush_paragraph()?;
        }

        for c in &n.children {
            match c {
                Child::Text(s) => self.push_str(s),
                Child::Element(child) => self.walk(child)?,
            }
        }

        if is_block {
            self.flush_paragraph()?;
        }
        Ok(())
    }

    fn record_img(&mut self, img: &Node, caption_override: Option<&str>, wrap: bool) -> Result<(), String> {
        let src = req_attr(img, "src")?;
        let (path, _) = resolve_ref(self.chapter_path, src, false)?;
        let Some(media) = self.manifest_by_path.get(&path) else {
            return Err(format!("Image is not in EPUB manifest: {path}"));
        };
        if !is_art_media(media) {
            return Err(format!("Image media type not admitted: {media}"));
        }
        if !is_admitted_raster(media) {
            self.warnings.push(format!(
                "Skipped unsupported image format ({media}) at {path}; only PNG, JPEG, and WebP are embedded."
            ));
            return Ok(());
        }

        self.budget.add_art()?;
        self.checklist.inline_images += 1;

        let raw_alt = img.attr("alt").unwrap_or("");
        let mut image_alt = sanitize_plain_field(raw_alt, IMAGE_ALT_MAX_CHARS);
        if raw_alt.trim().chars().count() > IMAGE_ALT_MAX_CHARS {
            self.warnings.push(format!(
                "Truncated image alt text at {path} to {IMAGE_ALT_MAX_CHARS} characters."
            ));
        }

        let raw_cap = caption_override.unwrap_or("");
        let caption = sanitize_plain_field(raw_cap, CAPTION_MAX_CHARS);
        if !caption.is_empty() {
            self.checklist.captions += 1;
            if raw_cap.trim().chars().count() > CAPTION_MAX_CHARS {
                self.warnings.push(format!(
                    "Truncated figure caption at {path} to {CAPTION_MAX_CHARS} characters."
                ));
            }
        }
        if image_alt.is_empty() && !caption.is_empty() {
            image_alt = truncate_chars(&caption, IMAGE_ALT_MAX_CHARS);
        }

        let wrap_hint = wrap || Self::has_wrap_hint(img);
        // Preserve small illustrations unless the original file name explicitly denotes a
        // display control and there is no authored alt, caption or other accessible label.
        let unlabeled_enlarge_control = path
            .rsplit('/')
            .next()
            .and_then(|file| file.rsplit_once('.'))
            .is_some_and(|(stem, _)| stem.to_ascii_lowercase().ends_with("_enlarge"))
            && raw_alt.trim().is_empty()
            && raw_cap.trim().is_empty()
            && ["title", "aria-label", "aria-labelledby"]
                .iter()
                .all(|attr| img.attr(attr).unwrap_or("").trim().is_empty());
        self.events.push(ChapterEvent::Image(ExtractedImage {
            path,
            alt: image_alt,
            caption,
            wrap_hint,
            unlabeled_enlarge_control,
        }));
        Ok(())
    }
}

fn sanitize_plain_text_keep_newlines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for line in s.lines() {
        let mut cleaned = line.trim().to_string();
        // Ensure contains_markup cannot trigger on accidental '<alpha' sequences
        if contains_markup(&cleaned) {
            cleaned = cleaned.replace('<', " ").replace("javascript:", "javascript ");
        }
        if !cleaned.is_empty() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&cleaned);
        }
    }
    out
}

pub fn inspect_epub_for_import(path: &Path) -> Result<(EpubFidelityReport, PreparedEpubImport), String> {
    if path.as_os_str().is_empty() {
        return Err("Choose an EPUB file to inspect.".into());
    }
    for comp in path.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err("EPUB path rejects parent directory traversal ('..').".into());
        }
    }
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("Could not inspect EPUB file {}: {e}", path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("EPUB import requires a regular local file (no symlinks).".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err("EPUB import rejects reparse points or junctions.".into());
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|e| format!("Could not open EPUB file: {e}"))?;
    let mut bytes = Vec::new();
    file.take((ARCHIVE_MAX as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read EPUB file: {e}"))?;
    if bytes.len() > ARCHIVE_MAX {
        return Err("EPUB archive exceeds the 72 MiB safety limit.".into());
    }
    let source_name = path.file_name().and_then(|n| n.to_str());
    inspect_epub_bytes_for_import(&bytes, source_name)
}

pub fn inspect_epub_bytes_for_import(
    bytes: &[u8],
    source_name: Option<&str>,
) -> Result<(EpubFidelityReport, PreparedEpubImport), String> {
    let archive_sha256 = digest_hex(bytes);
    let mut archive = Archive::open(bytes)?;

    let container = archive.xml("META-INF/container.xml", false)?;
    if container.name != "container" {
        return Err(err("Invalid EPUB container root"));
    }
    let rootfile = container.child("rootfiles")?.child("rootfile")?;
    if req_attr(rootfile, "media-type")? != "application/oebps-package+xml" {
        return Err(err("Unsupported package media type"));
    }
    let (opf_path, _) = resolve_ref("", req_attr(rootfile, "full-path")?, false)?;
    let package = archive.xml(&opf_path, false)?;
    if package.name != "package" {
        return Err(err("Invalid OPF root"));
    }

    let metadata_node = package.child("metadata")?;
    let raw_title = metadata_one(metadata_node, "title");
    let creators = metadata_values(metadata_node, "creator");
    let language = metadata_one(metadata_node, "language");
    let rights_statement = metadata_one(metadata_node, "rights");
    let identifier = metadata_one(metadata_node, "identifier");

    let mut warnings: Vec<String> = Vec::new();

    let title = match raw_title {
        Some(ref t) if !t.trim().is_empty() => {
            let s = sanitize_plain_field(t, TITLE_MAX_CHARS);
            if t.trim().chars().count() > TITLE_MAX_CHARS {
                warnings.push(format!("Title truncated to {TITLE_MAX_CHARS} characters."));
            }
            if s.is_empty() {
                "Imported EPUB".to_string()
            } else {
                s
            }
        }
        _ => {
            let fallback = source_name
                .and_then(|n| n.strip_suffix(".epub"))
                .map(|s| sanitize_plain_field(&s.replace(['-', '_'], " "), TITLE_MAX_CHARS))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Imported EPUB".to_string());
            warnings.push("EPUB metadata lacked dc:title; used fallback title.".to_string());
            fallback
        }
    };

    let author = if creators.is_empty() {
        warnings.push("EPUB metadata lacked dc:creator; defaulted author to 'Unknown Author'.".to_string());
        "Unknown Author".to_string()
    } else {
        let joined = creators.join(", ");
        let s = sanitize_plain_field(&joined, AUTHOR_MAX_CHARS);
        if joined.chars().count() > AUTHOR_MAX_CHARS {
            warnings.push(format!("Author field truncated to {AUTHOR_MAX_CHARS} characters."));
        }
        if s.is_empty() {
            "Unknown Author".to_string()
        } else {
            s
        }
    };

    // Detect OPF metadata cover id (EPUB 2) and fixed-layout rendition property (EPUB 2 & 3)
    let mut opf_cover_id: Option<String> = None;
    let mut is_fixed_layout = false;
    for el in metadata_node.elements() {
        if el.name == "meta" {
            if el.attr("property") == Some("rendition:layout")
                && el.normalized_text().eq_ignore_ascii_case("pre-paginated")
            {
                is_fixed_layout = true;
            }
            if el.attr("name") == Some("fixed-layout")
                && el.attr("content").is_some_and(|c| c.eq_ignore_ascii_case("true"))
            {
                is_fixed_layout = true;
            }
            if el.attr("name") == Some("cover") {
                if let Some(cid) = el.attr("content") {
                    if !cid.trim().is_empty() {
                        opf_cover_id = Some(cid.trim().to_owned());
                    }
                }
            }
        }
    }

    // Parse Manifest
    let mut items_by_id: BTreeMap<String, ManifestItem> = BTreeMap::new();
    let mut media_by_path: BTreeMap<String, String> = BTreeMap::new();
    let mut manifest_bytes = 0usize;
    let mut nav_path: Option<String> = None;
    let mut ncx_path: Option<String> = None;
    let mut cover_image_path: Option<String> = None;

    for n in package.child("manifest")?.elements() {
        if n.name != "item" {
            return Err(err("Unexpected manifest element"));
        }
        let id = req_attr(n, "id")?.to_owned();
        let (path, _) = resolve_ref(&opf_path, req_attr(n, "href")?, false)?;
        let media = req_attr(n, "media-type")?.to_owned();
        let props = n.attr("properties").unwrap_or("").to_owned();
        manifest_bytes = manifest_bytes
            .saturating_add(id.len())
            .saturating_add(path.len())
            .saturating_add(media.len());
        if path.len() > 2048 || id.len() > 2048 || media.len() > 2048 || manifest_bytes > MANIFEST_META_MAX {
            return Err(err("EPUB manifest metadata exceeds safe limits"));
        }
        if !archive.files.contains(&path)
            || items_by_id.contains_key(&id)
            || media_by_path.insert(path.clone(), media.clone()).is_some()
        {
            return Err(err("Missing or duplicate manifest resource"));
        }
        if props
            .split_whitespace()
            .any(|x| matches!(x, "scripted" | "remote-resources"))
        {
            return Err(err("Active or remote EPUB manifest item rejected"));
        }
        if props.split_whitespace().any(|x| x == "nav") && media == "application/xhtml+xml" {
            nav_path = Some(path.clone());
        }
        if media == "application/x-dtbncx+xml" {
            ncx_path = Some(path.clone());
        }
        if props.split_whitespace().any(|x| x == "cover-image") {
            cover_image_path = Some(path.clone());
        }
        items_by_id.insert(
            id,
            ManifestItem {
                id: String::new(),
                path,
                media,
            },
        );
    }
    for (k, v) in items_by_id.iter_mut() {
        v.id = k.clone();
    }

    if cover_image_path.is_none() {
        if let Some(cid) = opf_cover_id {
            if let Some(item) = items_by_id.get(&cid) {
                if is_art_media(&item.media) {
                    cover_image_path = Some(item.path.clone());
                }
            }
        }
    }

    // Parse Spine
    let spine_node = package.child("spine")?;
    if ncx_path.is_none() {
        if let Some(toc_id) = spine_node.attr("toc") {
            if let Some(item) = items_by_id.get(toc_id) {
                if item.media == "application/x-dtbncx+xml" {
                    ncx_path = Some(item.path.clone());
                }
            }
        }
    }

    let mut checklist = EpubFidelityChecklist::default();

    // Parse TOC entries
    let mut toc_entries: Vec<(String, String)> = Vec::new();
    if let Some(np) = &nav_path {
        if let Ok(nav_node) = archive.xml(np, true) {
            parse_nav_toc(&nav_node, np, &mut toc_entries);
        }
    }
    if toc_entries.is_empty() {
        if let Some(ncx) = &ncx_path {
            if let Ok(ncx_node) = archive.xml(ncx, false) {
                parse_ncx_toc(&ncx_node, ncx, &mut toc_entries);
            }
        }
    }
    checklist.toc_entries = toc_entries.len();
    let mut toc_title_by_path: HashMap<String, String> = HashMap::new();
    for (target_path, label) in &toc_entries {
        toc_title_by_path
            .entry(target_path.clone())
            .or_insert_with(|| label.clone());
    }

    // Inspect spine items
    let mut seen_spine = BTreeSet::new();
    let mut budget = Budget::default();
    let mut all_footnotes: BTreeMap<String, String> = BTreeMap::new();

    struct ChapterData {
        linear: bool,
        chapter_title: Option<String>,
        events: Vec<ChapterEvent>,
        referenced_note_ids: Vec<String>,
    }
    let mut chapters_data: Vec<ChapterData> = Vec::new();
    let mut total_stripped_links = 0usize;

    for (spine_idx, n) in spine_node.elements().enumerate() {
        if n.name != "itemref" {
            return Err(err("Unexpected spine element"));
        }
        let idref = req_attr(n, "idref")?;
        if !seen_spine.insert(idref.to_owned()) {
            return Err(err("Duplicate spine reference"));
        }
        let item = items_by_id
            .get(idref)
            .ok_or_else(|| err("Spine ID not in manifest"))?;
        if item.media != "application/xhtml+xml" {
            return Err(err("Only XHTML spine items supported"));
        }
        if n.attr("properties")
            .is_some_and(|p| p.split_whitespace().any(|x| x == "rendition:layout-pre-paginated"))
        {
            is_fixed_layout = true;
        }
        let linear = match n.attr("linear") {
            None | Some("yes") => true,
            Some("no") => false,
            _ => return Err(err("Invalid spine linear attribute")),
        };

        // Skip pure nav document if listed as non-linear or dedicated nav
        if nav_path.as_deref() == Some(item.path.as_str()) && !linear {
            continue;
        }

        let html = archive.xml(&item.path, true)?;
        if html.name != "html" {
            return Err(err("Chapter must be XHTML"));
        }
        let _body = html.child("body")?;

        let mut extractor = ChapterExtractor::new(
            &item.path,
            &media_by_path,
            &mut budget,
            &mut checklist,
            &mut warnings,
        );
        extractor.walk(&html)?;
        extractor.flush_paragraph()?;

        total_stripped_links += extractor.stripped_external_links;
        for (k, v) in extractor.footnotes {
            all_footnotes.insert(k, v);
        }

        // Check if spine item 0 is a cover page whose image matches or establishes cover
        let is_cover_spine = spine_idx == 0
            && (idref.eq_ignore_ascii_case("cover")
                || item.path.to_ascii_lowercase().contains("cover"));
        if is_cover_spine {
            let first_img = extractor.events.iter().find_map(|ev| match ev {
                ChapterEvent::Image(img) => Some(img.path.clone()),
                _ => None,
            });
            if cover_image_path.is_none() {
                if let Some(img_path) = first_img {
                    cover_image_path = Some(img_path);
                }
            }
            let prose_count = extractor
                .events
                .iter()
                .filter(|ev| matches!(ev, ChapterEvent::Paragraph { .. }))
                .count();
            // Skip pure cover wrapper XHTML (already captured via cover_image + metadata)
            if prose_count <= 2 && extractor.events.iter().all(|ev| !matches!(ev, ChapterEvent::PageBreak)) {
                continue;
            }
        }

        // Determine chapter title from first Heading or TOC
        let first_heading = extractor.events.iter().find_map(|ev| match ev {
            ChapterEvent::Heading(h) => Some(h.clone()),
            _ => None,
        });
        let chapter_title = toc_title_by_path
            .get(&item.path)
            .cloned()
            .or(first_heading);

        // Skip nav.xhtml if it only had navigation links and no body prose
        if nav_path.as_deref() == Some(item.path.as_str())
            && extractor.events.iter().all(|ev| matches!(ev, ChapterEvent::Heading(_)))
        {
            continue;
        }

        if !extractor.events.is_empty() {
            chapters_data.push(ChapterData {
                linear,
                chapter_title,
                events: extractor.events,
                referenced_note_ids: extractor.referenced_note_ids,
            });
        }
    }

    checklist.fixed_layout = is_fixed_layout;
    if is_fixed_layout {
        warnings.push(
            "Fixed-layout EPUB detected (rendition:layout=pre-paginated); content will adapt to PageMaster spread layouts."
                .to_string(),
        );
    }
    if total_stripped_links > 0 {
        warnings.push(format!(
            "Converted {total_stripped_links} external web link(s) to plain inert text for child safety."
        ));
    }

    // Decode and validate cover image
    let mut cover_image_payload: Option<(String, Vec<u8>)> = None;
    if let Some(cov_path) = &cover_image_path {
        if let Some(media) = media_by_path.get(cov_path) {
            if is_admitted_raster(media) {
                let raw = archive.read(cov_path, MAX_IMAGE_BYTES)?;
                match validate_and_decode_raster(&raw) {
                    Ok((ext, _thumb, _dimensions)) => {
                        cover_image_payload = Some((ext.to_string(), raw));
                        checklist.has_cover = true;
                    }
                    Err(e) => warnings.push(format!("Cover image skipped: {e}")),
                }
            } else {
                warnings.push(format!(
                    "Cover image format ({media}) is not PNG/JPEG/WebP and was skipped."
                ));
            }
        }
    }

    // Cache decoded inline images & thumbnails by archive path
    let mut decoded_images: HashMap<String, (String, Vec<u8>, String, (u32, u32))> = HashMap::new();
    for ch in &chapters_data {
        for ev in &ch.events {
            if let ChapterEvent::Image(img) = ev {
                if !decoded_images.contains_key(&img.path) {
                    let raw = archive.read(&img.path, MAX_IMAGE_BYTES)?;
                    match validate_and_decode_raster(&raw) {
                        Ok((ext, thumb, dimensions)) => {
                            decoded_images.insert(img.path.clone(), (ext.to_string(), raw, thumb, dimensions));
                        }
                        Err(e) => warnings.push(format!("Skipped image {}: {e}", img.path)),
                    }
                }
            }
        }
    }

    // Track which footnotes were attached inline to chapters
    let mut consumed_notes: BTreeSet<String> = BTreeSet::new();
    for ch in &chapters_data {
        for id in &ch.referenced_note_ids {
            if all_footnotes.contains_key(id) {
                consumed_notes.insert(id.clone());
            }
        }
    }

    // Build spread pages from chapters, splitting on PageBreak and long prose thresholds
    struct RawSpread {
        chapter_title: Option<String>,
        raw_excerpt: String,
        pagemaster_text: String,
        image: Option<ExtractedImage>,
        has_footnotes: bool,
    }
    let mut spreads: Vec<RawSpread> = Vec::new();

    for ch in &chapters_data {
        // If this non-linear chapter was only a container for footnotes already attached to chapters, skip duplicating it
        if !ch.linear
            && ch.events.is_empty()
            && ch.referenced_note_ids.is_empty()
        {
            continue;
        }
        checklist.chapters += 1;

        let mut cur_raw = Vec::<String>::new();
        let mut cur_fmt = Vec::<String>::new();
        let mut cur_img: Option<ExtractedImage> = None;
        let mut cur_chars = 0usize;
        let mut attached_chapter_notes = false;

        let flush_spread = |spreads: &mut Vec<RawSpread>,
                            chapter_title: &Option<String>,
                            cur_raw: &mut Vec<String>,
                            cur_fmt: &mut Vec<String>,
                            cur_img: &mut Option<ExtractedImage>,
                            cur_chars: &mut usize,
                            extra_notes: Option<Vec<(String, String)>>| {
            let mut text = cur_fmt.join("\n\n");
            let mut excerpt = cur_raw.join(" ");
            let mut has_fn = false;
            if let Some(notes) = extra_notes {
                if !notes.is_empty() {
                    has_fn = true;
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str("Notes:");
                    for (idx, (_k, body)) in notes.iter().enumerate() {
                        text.push_str(&format!("\n[{}] {}", idx + 1, body));
                        if !excerpt.is_empty() {
                            excerpt.push(' ');
                        }
                        excerpt.push_str(&format!("[{}] {}", idx + 1, body));
                    }
                }
            }
            if !text.is_empty() || cur_img.is_some() {
                spreads.push(RawSpread {
                    chapter_title: chapter_title.clone(),
                    raw_excerpt: truncate_chars(&normalize(&excerpt), EXCERPT_MAX_CHARS),
                    pagemaster_text: text,
                    image: cur_img.take(),
                    has_footnotes: has_fn,
                });
            }
            cur_raw.clear();
            cur_fmt.clear();
            *cur_chars = 0;
        };

        for ev in &ch.events {
            match ev {
                ChapterEvent::PageBreak => {
                    flush_spread(
                        &mut spreads,
                        &ch.chapter_title,
                        &mut cur_raw,
                        &mut cur_fmt,
                        &mut cur_img,
                        &mut cur_chars,
                        None,
                    );
                }
                ChapterEvent::Heading(h) => {
                    if cur_chars > 300 || cur_img.is_some() {
                        flush_spread(
                            &mut spreads,
                            &ch.chapter_title,
                            &mut cur_raw,
                            &mut cur_fmt,
                            &mut cur_img,
                            &mut cur_chars,
                            None,
                        );
                    }
                    cur_raw.push(h.clone());
                    cur_fmt.push(format!("# {h}"));
                    cur_chars += h.len() + 2;
                }
                ChapterEvent::Paragraph { raw, formatted } => {
                    if cur_chars > 0 && cur_chars + formatted.len() > MAX_PAGE_TARGET_CHARS {
                        flush_spread(
                            &mut spreads,
                            &ch.chapter_title,
                            &mut cur_raw,
                            &mut cur_fmt,
                            &mut cur_img,
                            &mut cur_chars,
                            None,
                        );
                    }
                    cur_raw.push(raw.clone());
                    cur_fmt.push(formatted.clone());
                    cur_chars += formatted.len();
                }
                ChapterEvent::Image(img) => {
                    // Do not promote an unlabeled, icon-sized enlarge control to book artwork.
                    // Use intrinsic decoded dimensions, never untrusted HTML size attributes.
                    if img.unlabeled_enlarge_control
                        && decoded_images
                            .get(&img.path)
                            .is_some_and(|(_, _, _, (w, h))| *w <= 32 && *h <= 32)
                    {
                        checklist.inline_images -= 1;
                        warnings.push(format!(
                            "Skipped decorative enlarge control at {}; source EPUB unchanged.",
                            img.path
                        ));
                        continue;
                    }
                    if cur_img.is_some() || cur_chars > MAX_PAGE_TARGET_CHARS / 2 {
                        flush_spread(
                            &mut spreads,
                            &ch.chapter_title,
                            &mut cur_raw,
                            &mut cur_fmt,
                            &mut cur_img,
                            &mut cur_chars,
                            None,
                        );
                    }
                    cur_img = Some(img.clone());
                }
            }
        }

        // Collect unique footnotes referenced by this chapter
        let mut ch_notes = Vec::new();
        let mut seen_note = BTreeSet::new();
        for id in &ch.referenced_note_ids {
            if seen_note.insert(id.clone()) {
                if let Some(body) = all_footnotes.get(id) {
                    ch_notes.push((id.clone(), body.clone()));
                }
            }
        }
        if !ch_notes.is_empty() {
            attached_chapter_notes = true;
        }
        flush_spread(
            &mut spreads,
            &ch.chapter_title,
            &mut cur_raw,
            &mut cur_fmt,
            &mut cur_img,
            &mut cur_chars,
            if attached_chapter_notes { Some(ch_notes) } else { None },
        );
    }

    // Any remaining unconsumed footnotes go on an Endnotes spread
    let unconsumed: Vec<(String, String)> = all_footnotes
        .iter()
        .filter(|(k, _)| !consumed_notes.contains(*k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    if !unconsumed.is_empty() {
        let mut lines = vec!["# Notes".to_string()];
        let mut excerpt_parts = Vec::new();
        for (i, (_k, body)) in unconsumed.iter().enumerate() {
            lines.push(format!("[{}] {}", i + 1, body));
            excerpt_parts.push(format!("[{}] {}", i + 1, body));
        }
        spreads.push(RawSpread {
            chapter_title: Some("Notes".to_string()),
            raw_excerpt: truncate_chars(&excerpt_parts.join(" "), EXCERPT_MAX_CHARS),
            pagemaster_text: lines.join("\n\n"),
            image: None,
            has_footnotes: true,
        });
    }

    if spreads.is_empty() {
        return Err(err("EPUB has no readable story pages or artwork."));
    }

    // Consolidate if spreads exceed PAGE_COUNT_MAX (64)
    if spreads.len() > PAGE_COUNT_MAX as usize {
        warnings.push(format!(
            "EPUB produced {} sections; consolidated into {} pages to fit PageMaster's {}-page limit.",
            spreads.len(),
            PAGE_COUNT_MAX,
            PAGE_COUNT_MAX
        ));
        let mut consolidated: Vec<RawSpread> = Vec::with_capacity(PAGE_COUNT_MAX as usize);
        let chunk_size = spreads.len().div_ceil(PAGE_COUNT_MAX as usize);
        for chunk in spreads.into_iter().collect::<Vec<_>>().chunks(chunk_size) {
            let mut texts = Vec::new();
            let mut excerpts = Vec::new();
            let mut first_img: Option<ExtractedImage> = None;
            let mut ch_title: Option<String> = None;
            let mut has_fn = false;
            for item in chunk {
                if ch_title.is_none() {
                    ch_title = item.chapter_title.clone();
                }
                if !item.pagemaster_text.is_empty() {
                    texts.push(item.pagemaster_text.clone());
                }
                if !item.raw_excerpt.is_empty() {
                    excerpts.push(item.raw_excerpt.clone());
                }
                if first_img.is_none() && item.image.is_some() {
                    first_img = item.image.clone();
                }
                has_fn |= item.has_footnotes;
            }
            consolidated.push(RawSpread {
                chapter_title: ch_title,
                raw_excerpt: truncate_chars(&excerpts.join(" "), EXCERPT_MAX_CHARS),
                pagemaster_text: texts.join("\n\n"),
                image: first_img,
                has_footnotes: has_fn,
            });
        }
        spreads = consolidated;
    }

    let mut can_commit = true;
    let mut preview_pages: Vec<EpubPreviewPage> = Vec::with_capacity(spreads.len());
    let mut prepared_pages: Vec<PreparedEpubPage> = Vec::with_capacity(spreads.len());

    for (idx, sp) in spreads.into_iter().enumerate() {
        let pos = (idx + 1) as i64;
        if sp.pagemaster_text.len() > MAX_PAGE_TEXT_BYTES {
            can_commit = false;
            warnings.push(format!(
                "Page {pos} exceeds the {} KiB per-page limit.",
                MAX_PAGE_TEXT_BYTES / 1024
            ));
        }

        let (image_payload, thumb_uri, image_alt, caption, wrap_hint) = match sp.image {
            Some(img) => {
                if let Some((ext, raw, thumb, _dimensions)) = decoded_images.get(&img.path) {
                    let wrap = img.wrap_hint || !blank(&sp.pagemaster_text);
                    (
                        Some((ext.clone(), raw.clone())),
                        Some(thumb.clone()),
                        img.alt,
                        img.caption,
                        wrap,
                    )
                } else {
                    (None, None, String::new(), img.caption, false)
                }
            }
            None => (None, None, String::new(), String::new(), false),
        };

        let layout = if image_payload.is_none() {
            "text-only".to_string()
        } else if wrap_hint && !blank(&sp.pagemaster_text) {
            "side-by-side".to_string()
        } else {
            "art-top".to_string()
        };

        let page_text = if blank(&sp.pagemaster_text) && image_payload.is_some() {
            if !caption.is_empty() {
                caption.clone()
            } else if !image_alt.is_empty() {
                image_alt.clone()
            } else {
                format!("Illustration {pos}")
            }
        } else {
            sp.pagemaster_text
        };

        preview_pages.push(EpubPreviewPage {
            position: pos,
            chapter_title: sp.chapter_title,
            original_excerpt: sp.raw_excerpt,
            pagemaster_text: page_text.clone(),
            layout: layout.clone(),
            wrap_hint,
            caption: caption.clone(),
            image_alt: image_alt.clone(),
            image_thumbnail_data_uri: thumb_uri,
            has_footnotes: sp.has_footnotes,
        });

        prepared_pages.push(PreparedEpubPage {
            text: page_text,
            layout,
            image_alt,
            caption,
            image: image_payload,
        });
    }

    // Pad trailing blank/placeholder pages if fewer than PAGE_COUNT_MIN (4) for DB parity
    if prepared_pages.len() < PAGE_COUNT_MIN as usize {
        let needed = PAGE_COUNT_MIN as usize - prepared_pages.len();
        warnings.push(format!(
            "EPUB had {} section(s); padded {needed} trailing page(s) to meet PageMaster's {PAGE_COUNT_MIN}-page minimum.",
            prepared_pages.len()
        ));
    }

    let suggested_age_band = if checklist.inline_images >= 2 || is_fixed_layout {
        "7-9".to_string()
    } else {
        "8-12".to_string()
    };
    let suggested_trim = if checklist.inline_images > 0 && is_fixed_layout {
        TRIM_SQUARE_8X8.to_string()
    } else {
        TRIM_TRADE_6X9.to_string()
    };

    let mut credit_parts = Vec::new();
    if let Some(ref lang) = language {
        credit_parts.push(format!("Language: {lang}"));
    }
    if let Some(ref id) = identifier {
        credit_parts.push(format!("Identifier: {id}"));
    }
    if let Some(ref rights) = rights_statement {
        credit_parts.push(format!("Rights: {rights}"));
    }
    let credits = sanitize_plain_field(&credit_parts.join(" | "), CREDITS_MAX_CHARS);

    let import_token = uuid::Uuid::new_v4().to_string();

    let report = EpubFidelityReport {
        import_token: import_token.clone(),
        archive_sha256: archive_sha256.clone(),
        title: title.clone(),
        author: author.clone(),
        language,
        rights_statement,
        trim: suggested_trim.clone(),
        age_band: suggested_age_band.clone(),
        is_fixed_layout,
        checklist,
        warnings,
        pages: preview_pages,
        can_commit,
    };

    let prepared = PreparedEpubImport {
        import_token,
        archive_sha256,
        title: title.clone(),
        author,
        age_band: suggested_age_band,
        trim: suggested_trim,
        cover_color: DEFAULT_COVER_COLOR.to_string(),
        cover_alt: if cover_image_payload.is_some() {
            format!("Cover for {title}")
        } else {
            String::new()
        },
        credits,
        cover_image: cover_image_payload,
        pages: prepared_pages,
        can_commit,
    };

    Ok((report, prepared))
}

pub fn commit_epub_import_to_db(
    db: &Database,
    prepared: &PreparedEpubImport,
    expected_sha256: &str,
    overrides: Option<EpubCommitOverrides>,
    data_dir: &Path,
) -> Result<BookWithPages, String> {
    let _ = data_dir; // Database persists images atomically under its own local assets/<book_id>/ folder.
    if !prepared.can_commit {
        return Err("EPUB failed fidelity validation and cannot be imported.".into());
    }
    if prepared.archive_sha256 != expected_sha256 {
        return Err("EPUB archive fingerprint mismatch. Re-inspect the file before importing.".into());
    }

    let ov = overrides.unwrap_or_default();
    let title = ov
        .title
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prepared.title.clone());
    if title.is_empty() || title.chars().count() > TITLE_MAX_CHARS || contains_markup(&title) {
        return Err(format!("Title must be plain text (1–{TITLE_MAX_CHARS} characters)."));
    }

    let author = ov
        .author
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prepared.author.clone());
    if author.is_empty() || author.chars().count() > AUTHOR_MAX_CHARS || contains_markup(&author) {
        return Err(format!("Author must be plain text (1–{AUTHOR_MAX_CHARS} characters)."));
    }

    let age_band = ov
        .age_band
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prepared.age_band.clone());
    if !AGE_BANDS.contains(&age_band.as_str()) {
        return Err(format!("Age band must be one of {}.", AGE_BANDS.join(", ")));
    }

    let trim = ov
        .trim
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| prepared.trim.clone());
    validate_trim(&trim)?;

    let mut pages: Vec<ArchivePageImport> = prepared
        .pages
        .iter()
        .map(|p| ArchivePageImport {
            id: uuid::Uuid::new_v4().to_string(),
            text: p.text.clone(),
            text_align: "left".to_string(),
            font_size: "md".to_string(),
            layout: p.layout.clone(),
            image_alt: p.image_alt.clone(),
            caption: p.caption.clone(),
            image_fit: "contain".to_string(),
            image: p.image.clone(),
            audio: None,
        })
        .collect();

    while pages.len() < PAGE_COUNT_MIN as usize {
        pages.push(ArchivePageImport {
            id: uuid::Uuid::new_v4().to_string(),
            text: String::new(),
            text_align: "left".to_string(),
            font_size: "md".to_string(),
            layout: "text-only".to_string(),
            image_alt: String::new(),
            caption: String::new(),
            image_fit: "contain".to_string(),
            image: None,
            audio: None,
        });
    }

    if pages.len() > PAGE_COUNT_MAX as usize {
        return Err(format!("EPUB exceeds {PAGE_COUNT_MAX} pages."));
    }

    let import = ArchiveBookImport {
        id: uuid::Uuid::new_v4().to_string(),
        title,
        author,
        age_band,
        trim,
        cover_color: prepared.cover_color.clone(),
        cover_alt: prepared.cover_alt.clone(),
        dedication: String::new(),
        credits: prepared.credits.clone(),
        created_at: String::new(),
        updated_at: String::new(),
        cover_image: prepared.cover_image.clone(),
        pages,
        reader_state: Vec::new(),
    };

    db.import_archive_book_with_backup_sidecar(&import, None)
}

pub fn undo_epub_import_in_db(db: &Database, book_id: &str) -> Result<(), String> {
    if book_id.trim().is_empty() {
        return Err("Invalid book ID for undo.".into());
    }
    let existing = db.get_book(book_id)?;
    if existing.book.is_sample {
        return Err("The sample book cannot be removed via undo.".into());
    }
    db.delete_book(book_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::fs;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn tiny_png(r: u8, g: u8, b: u8) -> Vec<u8> {
        let img = RgbaImage::from_pixel(24, 24, Rgba([r, g, b, 255]));
        let mut cursor = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    fn build_synthetic_epub(entries: Vec<(&str, Vec<u8>)>) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, data) in entries {
            let opts = if name == "mimetype" { stored } else { deflated };
            zip.start_file(name, opts).unwrap();
            zip.write_all(&data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    const CONTAINER_XML: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    #[test]
    fn skips_only_unlabeled_tiny_enlarge_controls_without_losing_words_or_art() {
        let tiny = tiny_png(40, 120, 190);
        let mut cursor = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(RgbaImage::from_pixel(64, 48, Rgba([22, 33, 44, 255])))
            .write_to(&mut cursor, ImageFormat::Png)
            .unwrap();
        let large = cursor.into_inner();
        let opf = r#"<package xmlns="http://www.idpf.org/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture</dc:title><dc:creator>Fixture Author</dc:creator></metadata>
  <manifest>
    <item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>
    <item id="small" href="control_enlarge.png" media-type="image/png"/>
    <item id="icon" href="meaningful_icon.png" media-type="image/png"/>
    <item id="large" href="painting_enlarge.png" media-type="image/png"/>
    <item id="cover" href="cover_enlarge.png" media-type="image/png" properties="cover-image"/>
  </manifest><spine><itemref idref="c"/></spine>
</package>"#;
        let chapter = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body>
<p>Before the button.</p><img src="control_enlarge.png" alt=""/><p>After the button.</p>
<img src="control_enlarge.png" alt=""/>
<img src="meaningful_icon.png" alt=""/><p>A small image is still art.</p>
<img src="control_enlarge.png" alt="Tiny compass"/><p>A labelled tiny image matters.</p>
<figure><img src="control_enlarge.png" alt=""/><figcaption>Compass caption.</figcaption></figure>
<img src="painting_enlarge.png" alt=""/><p>A large illustration remains.</p>
<img src="meaningful_icon.png" alt=""/><p>Repeated illustrations remain.</p>
<img src="control_enlarge.png" title="A labelled pointer"/><p>Labels matter.</p>
</body></html>"#;
        let build = |body: &str| build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", CONTAINER_XML.as_bytes().to_vec()),
            ("OEBPS/content.opf", opf.as_bytes().to_vec()),
            ("OEBPS/chapter.xhtml", body.as_bytes().to_vec()),
            ("OEBPS/control_enlarge.png", tiny.clone()),
            ("OEBPS/meaningful_icon.png", tiny.clone()),
            ("OEBPS/painting_enlarge.png", large.clone()),
            ("OEBPS/cover_enlarge.png", tiny.clone()),
        ]);
        let epub = build(chapter);
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("fixture.epub");
        fs::write(&source, &epub).unwrap();
        let (report, prepared) = inspect_epub_for_import(&source).unwrap();
        // The control-free fixture is the exact expected page sequence, words and artwork.
        let without_controls = chapter.replacen(r#"<img src="control_enlarge.png" alt=""/>"#, "", 2);
        let (expected, expected_prepared) =
            inspect_epub_bytes_for_import(&build(&without_controls), None).unwrap();
        assert_eq!(fs::read(&source).unwrap(), epub);
        assert_eq!(report.pages, expected.pages);
        assert_eq!(report.checklist.inline_images, 6);
        assert_eq!(report.checklist.captions, 1);
        assert_eq!(report.warnings.iter().filter(|w| w.contains("Skipped decorative enlarge control")).count(), 2);
        assert_eq!(prepared.cover_image, Some(("png".to_string(), tiny.clone())));
        assert_eq!(
            prepared.pages.iter().map(|p| (&p.text, &p.image)).collect::<Vec<_>>(),
            expected_prepared.pages.iter().map(|p| (&p.text, &p.image)).collect::<Vec<_>>()
        );
        assert_eq!(prepared.pages.iter().filter(|p| p.image.is_some()).count(), 6);
        assert!(report.pages.iter().any(|p| p.image_alt == "Tiny compass"));
        assert!(report.pages.iter().any(|p| p.caption == "Compass caption."));
        assert!(report.pages.iter().any(|p| p.pagemaster_text.contains("Before the button.") && p.pagemaster_text.contains("After the button.")));
    }

    #[test]
    fn inspects_rich_epub_preserving_cover_toc_emphasis_figures_footnotes_pagebreaks_and_fixed_layout() {
        let cover_png = tiny_png(180, 70, 40);
        let fig_png = tiny_png(40, 120, 190);

        let opf = r#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Lantern by the Brook</dc:title>
    <dc:creator>Clara Vance</dc:creator>
    <dc:language>en-US</dc:language>
    <dc:rights>CC BY-NC 4.0</dc:rights>
    <dc:identifier id="uid">urn:isbn:9780000000001</dc:identifier>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cov-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="fig1" href="images/brook.png" media-type="image/png"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="notes" linear="no"/>
  </spine>
</package>"#;

        let nav = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="ch1.xhtml">Chapter One: The Lantern</a></li>
      <li><a href="ch2.xhtml">Chapter Two: Crossing</a></li>
    </ol>
  </nav>
</body>
</html>"#;

        let ch1 = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>The Lantern</h1>
  <p>She held the <strong>bright</strong> lantern beside the <em>whispering</em> reeds<a epub:type="noteref" href="notes.xhtml#fn1">1</a>.</p>
  <span epub:type="pagebreak" title="2"/>
  <figure style="float: left">
    <img src="images/brook.png" alt="A stone bridge over a brook"/>
    <figcaption>The old stone crossing at dusk.</figcaption>
  </figure>
  <p>Visit <a href="https://example.org/guide">the guide</a> for more.</p>
</body>
</html>"#;

        let ch2 = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h2>Across the Water</h2>
  <p>Morning arrived with <b>warm</b> sun and <i>clear</i> skies.</p>
</body>
</html>"#;

        let notes = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <section epub:type="footnotes">
    <ol>
      <li id="fn1">Reeds grow thickest along the north bank.</li>
    </ol>
  </section>
</body>
</html>"#;

        let epub = build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", CONTAINER_XML.as_bytes().to_vec()),
            ("OEBPS/content.opf", opf.as_bytes().to_vec()),
            ("OEBPS/nav.xhtml", nav.as_bytes().to_vec()),
            ("OEBPS/images/cover.png", cover_png),
            ("OEBPS/images/brook.png", fig_png),
            ("OEBPS/ch1.xhtml", ch1.as_bytes().to_vec()),
            ("OEBPS/ch2.xhtml", ch2.as_bytes().to_vec()),
            ("OEBPS/notes.xhtml", notes.as_bytes().to_vec()),
        ]);

        let dir = tempfile::tempdir().unwrap();
        let epub_path = dir.path().join("lantern.epub");
        fs::write(&epub_path, &epub).unwrap();
        let before_sha = digest_hex(&fs::read(&epub_path).unwrap());

        let (report, prepared) = inspect_epub_for_import(&epub_path).unwrap();
        assert_eq!(digest_hex(&fs::read(&epub_path).unwrap()), before_sha, "source epub modified");
        assert!(report.can_commit);
        assert_eq!(report.title, "Lantern by the Brook");
        assert_eq!(report.author, "Clara Vance");
        assert_eq!(report.language.as_deref(), Some("en-US"));
        assert_eq!(report.rights_statement.as_deref(), Some("CC BY-NC 4.0"));
        assert!(report.is_fixed_layout);
        assert!(report.checklist.has_cover);
        assert_eq!(report.checklist.toc_entries, 2);
        assert_eq!(report.checklist.headings, 2);
        assert_eq!(report.checklist.bold_runs, 2);
        assert_eq!(report.checklist.italic_runs, 2);
        assert_eq!(report.checklist.inline_images, 1);
        assert_eq!(report.checklist.captions, 1);
        assert_eq!(report.checklist.footnotes, 1);
        assert_eq!(report.checklist.page_breaks, 1);
        assert!(report.checklist.fixed_layout);
        assert!(report.warnings.iter().any(|w| w.contains("pre-paginated")));
        assert!(report.warnings.iter().any(|w| w.contains("external web link")));

        // Page 1 (before pagebreak): heading + bold + italic + noteref
        assert_eq!(report.pages[0].chapter_title.as_deref(), Some("Chapter One: The Lantern"));
        assert!(report.pages[0].pagemaster_text.contains("# The Lantern"));
        assert!(report.pages[0].pagemaster_text.contains("**bright**"));
        assert!(report.pages[0].pagemaster_text.contains("*whispering*"));
        assert!(report.pages[0].pagemaster_text.contains("[1]"));

        // Page 2 (after pagebreak): wrapped figure + caption + alt + stripped anchor + attached footnote
        assert!(report.pages[1].wrap_hint);
        assert_eq!(report.pages[1].layout, "side-by-side");
        assert_eq!(report.pages[1].caption, "The old stone crossing at dusk.");
        assert_eq!(report.pages[1].image_alt, "A stone bridge over a brook");
        assert!(report.pages[1].image_thumbnail_data_uri.as_deref().unwrap().starts_with("data:image/png;base64,"));
        assert!(report.pages[1].has_footnotes);
        assert!(report.pages[1].pagemaster_text.contains("Reeds grow thickest along the north bank."));
        assert!(report.pages[1].pagemaster_text.contains("Visit the guide for more."));

        // Commit to DB with overrides, then verify assets & undo
        let db_dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&crate::db::db_path(db_dir.path())).unwrap();
        let before_books = db.list_books().unwrap().len();

        // Wrong SHA must fail
        assert!(
            commit_epub_import_to_db(&db, &prepared, "badsha", None, db_dir.path()).is_err()
        );

        let overrides = EpubCommitOverrides {
            title: Some("Lantern Overridden".into()),
            author: None,
            age_band: Some("7-9".into()),
            trim: Some(TRIM_SQUARE_8X8.into()),
        };
        let committed = commit_epub_import_to_db(
            &db,
            &prepared,
            &report.archive_sha256,
            Some(overrides),
            db_dir.path(),
        )
        .unwrap();

        assert_eq!(committed.book.title, "Lantern Overridden");
        assert_eq!(committed.book.author, "Clara Vance");
        assert_eq!(committed.book.age_band, "7-9");
        assert_eq!(committed.book.trim, TRIM_SQUARE_8X8);
        assert!(committed.pages.len() >= PAGE_COUNT_MIN as usize);
        assert!(db.read_cover_image_bytes(&committed.book.id).unwrap().is_some());
        assert!(db.read_page_image_bytes(&committed.book.id, &committed.pages[1].id).unwrap().is_some());
        assert_eq!(committed.pages[1].caption, "The old stone crossing at dusk.");
        assert_eq!(committed.pages[1].layout, "side-by-side");
        assert_eq!(db.list_books().unwrap().len(), before_books + 1);

        // Undo removes book and its assets cleanly
        undo_epub_import_in_db(&db, &committed.book.id).unwrap();
        assert_eq!(db.list_books().unwrap().len(), before_books);
        assert!(db.get_book(&committed.book.id).is_err());
    }

    #[test]
    fn rejects_traversal_active_scripts_and_malformed_archives() {
        // Path traversal inside ZIP entry
        let traversal = build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("../escape.txt", b"bad".to_vec()),
        ]);
        assert!(inspect_epub_bytes_for_import(&traversal, None).is_err());

        // Active <script> inside chapter XHTML
        let opf = r#"<package xmlns="http://www.idpf.org/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Bad</dc:title><dc:creator>X</dc:creator></metadata><manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>"#;
        let bad_ch = r#"<html><body><p>Hi</p><script>alert(1)</script></body></html>"#;
        let scripted = build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", CONTAINER_XML.as_bytes().to_vec()),
            ("OEBPS/content.opf", opf.as_bytes().to_vec()),
            ("OEBPS/c.xhtml", bad_ch.as_bytes().to_vec()),
        ]);
        assert!(inspect_epub_bytes_for_import(&scripted, None).is_err());

        // Path traversal in inspect_epub_for_import Path
        let dir = tempfile::tempdir().unwrap();
        let bad_path = dir.path().join("..").join("foo.epub");
        assert!(inspect_epub_for_import(&bad_path).is_err());
    }

    #[test]
    fn staging_store_enforces_token_and_sha_and_discards() {
        let opf = r#"<package xmlns="http://www.idpf.org/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Simple</dc:title><dc:creator>Author</dc:creator></metadata><manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>"#;
        let ch = r#"<html><body><h1>One</h1><p>Plain story text.</p></body></html>"#;
        let epub = build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", CONTAINER_XML.as_bytes().to_vec()),
            ("OEBPS/content.opf", opf.as_bytes().to_vec()),
            ("OEBPS/c.xhtml", ch.as_bytes().to_vec()),
        ]);
        let (rep, prep) = inspect_epub_bytes_for_import(&epub, None).unwrap();
        let store = EpubStagingStore::default();
        stage_epub_import(&store, prep).unwrap();
        assert!(take_staged_epub_import(&store, &rep.import_token, "wrong").is_err());
        // Wrong sha already removed token or failed closed; re-stage to verify discard
        let (rep2, prep2) = inspect_epub_bytes_for_import(&epub, None).unwrap();
        stage_epub_import(&store, prep2).unwrap();
        discard_staged_epub_import(&store, &rep2.import_token);
        assert!(take_staged_epub_import(&store, &rep2.import_token, &rep2.archive_sha256).is_err());
    }

    #[test]
    fn inspects_epub2_ncx_meta_cover_and_blocks_sample_undo() {
        let cov = tiny_png(30, 90, 60);
        let opf = r#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="2.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>EPUB Two Classic</dc:title>
    <dc:creator>Ada Lovelace</dc:creator>
    <dc:identifier id="bookid">epub2:1</dc:identifier>
    <meta name="cover" content="cimg"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cimg" href="cover.png" media-type="image/png"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
  </spine>
</package>"#;
        let ncx = r#"<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Part One</text></navLabel>
      <content src="ch1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>"#;
        let ch1 = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Opening</h1><p>Paragraph text.</p></body></html>"#;
        let epub = build_synthetic_epub(vec![
            ("mimetype", b"application/epub+zip".to_vec()),
            ("META-INF/container.xml", CONTAINER_XML.as_bytes().to_vec()),
            ("OEBPS/content.opf", opf.as_bytes().to_vec()),
            ("OEBPS/toc.ncx", ncx.as_bytes().to_vec()),
            ("OEBPS/cover.png", cov),
            ("OEBPS/ch1.xhtml", ch1.as_bytes().to_vec()),
        ]);
        let (rep, prep) = inspect_epub_bytes_for_import(&epub, Some("classic.epub")).unwrap();
        assert!(rep.checklist.has_cover);
        assert_eq!(rep.checklist.toc_entries, 1);
        assert_eq!(rep.pages[0].chapter_title.as_deref(), Some("Part One"));
        assert!(!rep.is_fixed_layout);

        let db_dir = tempfile::tempdir().unwrap();
        let db = Database::open_seeded_test_fixture(&crate::db::db_path(db_dir.path())).unwrap();
        let sample_id = db
            .list_books()
            .unwrap()
            .into_iter()
            .find(|b| b.is_sample)
            .unwrap()
            .id;
        assert!(undo_epub_import_in_db(&db, &sample_id).is_err());

        let committed =
            commit_epub_import_to_db(&db, &prep, &rep.archive_sha256, None, db_dir.path()).unwrap();
        assert!(db.read_cover_image_bytes(&committed.book.id).unwrap().is_some());
        undo_epub_import_in_db(&db, &committed.book.id).unwrap();
    }
}
