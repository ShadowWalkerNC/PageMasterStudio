# PageMaster Studio

**PageMaster Studio 0.1.0 for Windows x64** · Unsigned · Fresh installations only

[Download the Windows installer](https://github.com/ShadowWalkerNC/PageMasterStudio/releases/download/v0.1.0/PageMasterStudio-0.1.0-windows-x64-setup.exe) · [SHA256SUMS.txt](https://github.com/ShadowWalkerNC/PageMasterStudio/releases/download/v0.1.0/SHA256SUMS.txt) · [Installation and optional feedback](https://pagemaster-web-production.up.railway.app/download)

The Reader reserves room for wrapped page ranges so reopening an illustrated spread stays steady. Progress follows source pages as the book finishes laying out. This version also supports larger illustrated backups with repeated images and corrected catalog downloads.

1. Use Windows 10 or 11 x64 with Microsoft Edge WebView2 Runtime. Back up your library and store the backup outside the program folder. Setup stops if an existing installation is detected. It does not perform an in-place upgrade.
2. In the download folder, run `Get-FileHash PageMasterStudio-0.1.0-windows-x64-setup.exe -Algorithm SHA256` in PowerShell. Confirm all 9,989,364 bytes and the checksum below. Stop if they differ or Windows blocks installation. Do not bypass Windows protections.
3. Run the verified setup for your Windows account. Open **PageMaster Studio** from Start. Select **Import Book** to open a PageMaster backup.

SHA-256 `34acf901e778384001a70f58065b12799fbacacb1db866dfe4b93762cb580bba`

The installer and app are unsigned. An earlier private 0.1.0 build has different bytes. Use this checksum to identify the public installer. No books, recordings or voice models are bundled. Review image resolution before printing. The desktop app works offline and sends no telemetry. [Privacy](https://pagemaster-web-production.up.railway.app/privacy) · [Terms and edition rights](https://pagemaster-web-production.up.railway.app/terms) · [Optional website reports](https://pagemaster-web-production.up.railway.app/telemetry)

[Build and packaging notes](scripts/windows-x64/README.md) · [Windows source notices](scripts/windows-x64/payload/THIRD_PARTY_NOTICES.md)

> Local storage remains `%APPDATA%\com.pagemaster.studio\pagemaster.db` so existing user books are preserved.

**A local-first children's picture-book and family book studio for Windows x64.** Authors bring their own human-written stories, illustrations, and read-aloud narration recordings (or generate optional offline narration via **local Kokoro-82M ONNX voices: Heart, Sarah, Michael**), compose spreads in a live WYSIWYG storyboard, customize cloth-bound or illustrated covers, choose trim sizes and age-band layout presets, export print-ready PDFs (with bleed, effective-DPI/overflow preflight, visible captions, and clean text extraction), EPUB 3 eBooks, and lossless `.pagemaster` v3 backups, and read offline in a cozy **wooden bookcase** and **single full-bleed spread reader** — **or drive everything headlessly via `pagemaster-cli`**.

No account, no GPU required, no network calls from the desktop app, and no cloud uploads. The optional standalone web server is completely independent of the desktop studio.

See [CHANGELOG.md](CHANGELOG.md) for recent changes and [ROADMAP.md](ROADMAP.md) for shipped slices and future milestones.

## Inside the Windows app

These screenshots show the regular installed PageMaster Studio 0.1.0 on Windows x64. Each image is cropped to the relevant controls or public book. The [Peter Rabbit EPUB](https://www.gutenberg.org/ebooks/14838) shown here imported as 39 pages. The [hosted 1902 edition](https://pagemaster-web-production.up.railway.app/app#book/the-tale-of-peter-rabbit-1902-illustrated-edition) has 29 pages. The desktop library is separate from the hosted catalog.

| Bookcase | Grid | Reader tools |
| --- | --- | --- |
| ![Peter Rabbit on the Picture Books shelf](server/public/screenshots/windows-0.1.0-bookcase.png) | ![Grid card with the Read and Builder buttons](server/public/screenshots/windows-0.1.0-grid.png) | ![Quiet Page, type size and theme controls](server/public/screenshots/windows-0.1.0-reader-tools.png) |

### Replacing an earlier Windows installation

Back up your books and verify the backup before removing an earlier installation. Close PageMaster and use **Settings → Apps → Installed apps → PageMaster Studio → Uninstall**. The supplied uninstaller leaves the separate book data folder in place. Keep your backup until your library is verified. If Windows blocks an action or requests deletion of book data, stop. Setup cannot overwrite or repair an existing installation.

For an earlier build that also displays 0.1.0, compare the installer checksum above. After installation, the [release manifest](scripts/windows-x64/payload/RELEASE-MANIFEST.json) identifies the matching GUI and CLI hashes.

## Features (`review/release-sprint-20261227`)

- **Local-first desktop app:** Tauri 2 + WebView2, Svelte 5 + TypeScript + Vite, bundled `rusqlite` (SQLite with WAL, `busy_timeout`, foreign keys, safe in-place schema migration `PRAGMA user_version = 4`, local asset storage, and a seed-once read-only sample book separated into an `Optional Sample Shelf` and excluded from real book totals).
- **Cozy Wooden Bookcase & Discoverable Import:**
  - Multi-cubby walnut/oak **Bookcase** view with upright `--trim-aspect` book covers, full-bleed cover jackets, title/author/progress ribbons, collection plaques (`Faith & Family`, `Picture Books (Ages 0–9)`, `Middle Grade & Classics (Ages 8–13)`, `Teen & Adult`, and separate `Optional Sample Shelf`), search, shelf/audience filtering, and sorting. **Grid** and opt-in **3D** views remain available.
  - Direct **`Import Book ▾`** action beside **`+ New Book`** (`.pagemaster` Backup, `.epub` eBook, and review-mode Bundle), direct import buttons on empty shelves, and non-destructive sample-book auto-hide/toggle.
- **Single Full-Bleed Spread Reader:**
  - Opens on **Cover Page (Page 0)** and renders a two-page open-book spread. When facing pages share the same `image_file` ID or identical image bytes, PageMaster draws **one** edge-to-edge full-bleed illustration across the spread (zero duplicate thumbnails) with live, selectable story text and non-baked captions inside theme-aware contrast safe-zone cards.
  - Non-shared vintage/portrait pages with `image_fit === "contain"` remain uncropped above the text safe zone. Legacy inline wrapping stays opt-in under **Wrap text around art**.
  - Unified bottom navigation bar, Focus Mode (`f`/`h`), Kids vs. Advanced mode (docked Study Notes in Advanced, hidden in Kids), Light/Sepia/Dark themes, margin ink annotations, and horizontal left/right edge arrows at compact widths (`ArrowLeft`/`ArrowRight`/`Esc`).
- **Human-authored WYSIWYG Storyboard:**
  - Create books (4–64 pages) in **3 trim sizes** (`Square 8×8 in`, `Portrait 8.5×11 in`, `Trade 6×9 in`) with **age-band layout presets** across all 9 exact bands (`0-3`, `4-6`, `4-7` Picture-Led; `7-9`, `8-12`, `10-13` Middle-Grade; `14-18`, `Adult`, `College` Chapter Book) and customize **Cover & Book Settings** (Title, Author, Age Band, Trim Size, 6 cloth cover colors, PNG/JPG/WebP cover image, cover alt text, dedication, and credits).
  - Live `contenteditable` **WYSIWYG editor** (`# Heading`, `**bold**`, `*italic*`, alignment, and font size `sm`/`md`/`lg`) built via safe DOM nodes (zero `{@html}`, plain-text paste, zero raw markdown tokens shown while editing), with **per-page Undo/Redo** (50-entry stack, toolbar buttons, `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`).
  - Choose from **4 per-page layouts** (`Art Top`, `Side-by-Side`, `Full-Bleed`, `Text Only`) with live spread preview matching the reader.
  - Attach magic-byte validated PNG/JPG/WebP page illustrations (`<= 10 MiB` each) with alt text, visible caption, and a **Fit / Fill** (`contain` / `cover`) toggle, add/delete/reorder pages while preserving persistent page UUIDs, and guard unsaved drafts on navigation and OS window close.
  - **Offline Read-Aloud Narration (per page):** Record directly via native `MediaRecorder` (with live timer & graceful mic-unavailable fallback), import local WAV, MP3, OGG, M4A, or WebM audio (`<= 15 MiB`, magic-byte validated), or generate 100% offline WAV narration via **optional local Kokoro-82M ONNX** (`Heart`, `Sarah`, `Michael` at `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\` or `PAGEMASTER_KOKORO_DIR`, pinned SHA-256 verification, zero silent Windows SAPI or cloud fallback) with inline non-destructive preview, stale-on-edit detection, and honest `Word timing unavailable` reporting when the int8 model lacks duration tensors.
- **EPUB Import with Fidelity Preview, `.pagemaster` Backup, PDF & EPUB 3 Export:**
  - **EPUB / eBook Import Preview:** Inspects EPUB 2/3 archives offline and presents a fidelity checklist (cover, TOC entries, chapters, headings, bold/italic emphasis, inline images & wrap hints, captions, footnotes/endnotes, page breaks, fixed-layout flag) and side-by-side preview before commit, with 1-click Undo.
  - **Lossless `.pagemaster` v3 ZIP backup:** Bundles `manifest.json` (book metadata, trim, cover settings, ordered pages, layouts, image fit, formatting, private reader notes/ink, and optional sidecar metadata for studio config, scene prompts, narration revision metadata, artwork provenance, and scene reference boards) plus `assets/cover.<ext>`, `assets/<page_uuid>.<ext>`, and `assets/<page_uuid>-audio.<ext>` (`<= 15 MiB`). Import accepts v3, older v2 (without creating sidecar tables), and legacy v1 `.json` publications, validates magic-byte images/audio and SHA-256 provenance, rejects duplicate entries/traversal/zip-bombs (`150 MiB` cumulative cap, `196` max entries), and remaps colliding IDs cleanly.
  - **PDF (`576×576`, `612×792`, or `432×648 pt`):** Real PDF 1.4 export matching the selected trim size, optional `0.125 in` bleed boxes, effective DPI/overflow preflight, visible captions across `art-top`, `side-by-side`, and `full-bleed` layouts, space-separated text extraction, `flate2`-compressed illustrations, and cloth cover accent.
  - **EPUB 3:** Valid EPUB 3 package with `OEBPS/cover.xhtml`, `properties="cover-image"`, layout-aware XHTML/CSS (`layout-*`), styled `.page-caption`, narrow-screen stacking for `side-by-side`, `fit-contain` / `fit-cover` image sizing, and `text-only` illustration suppression.
- **Headless CLI & MX Automation (`pagemaster-cli`):** Shares `pagemaster_lib` directly with the desktop GUI so scripts and AI agents can create, edit, illustrate, validate, import, inspect, and export books headlessly with deterministic exit codes and `--json` envelopes.
- **Accessibility contract:** `18px` body text, `48px` primary actions and inputs, visible `:focus-visible` outlines, skip link, keyboard operability, `200%` zoom reflow under `40rem`, and `prefers-reduced-motion` support.
- **Strict offline boundary & human authorship:** `src-tauri/capabilities/default.json` grants `permissions: []`, `src-tauri/tauri.conf.json` enforces strict CSP (`default-src 'self'`), CI/cargo checks enforce zero network crates, and zero AI story, script, or curriculum writing is included.

## Deferred / Out of Scope for This Release

- Multi-user accounts, cloud login, automatic background sync, or hosted publishing marketplaces.
- Paid downloads, free borrowing, and Amazon KDP print submission.
- Native Android / iOS app wrappers (tracked in `ROADMAP.md`; blocked on local Android NDK / JDK and Apple Developer auth).
- AI story, script, or curriculum authoring/rewriting.

## Headless CLI & MX Automation (`pagemaster-cli`)

`pagemaster-cli` is compiled from the same Rust core (`pagemaster_lib`) as the desktop GUI, guarantees identical SQLite storage and export output, requires zero network crates, and works completely headlessly for shell scripts and AI agents.

### Build and Run

```powershell
# Run directly via Cargo
cargo run --manifest-path src-tauri/Cargo.toml --bin pagemaster-cli -- --help

# Or build standalone release binaries (GUI + CLI)
cargo build --manifest-path src-tauri/Cargo.toml --release --bin pagemaster-cli
# Binary: src-tauri\target\release\pagemaster-cli.exe
```

### Global Flags & Environment Variables

Global flags are accepted **before or after** the subcommand:

| Flag / Env Var | Description |
| --- | --- |
| `--db <path>` | Explicit SQLite database file path (never touches `%APPDATA%\com.pagemaster.studio\pagemaster.db` when supplied). |
| `PAGEMASTER_DB` | Environment fallback for an explicit SQLite file path when `--db` is omitted. |
| `PAGEMASTER_DATA_DIR` | Isolated root directory matching the GUI review layout (`<dir>\app-data\pagemaster.db`). |
| `--json` | Emit a structured JSON envelope (`{ "ok": true, "command": "...", "data": ... }` or `{ "ok": false, "command": "...", "error": { ... } }`) on stdout. |
| `--dry-run` | Validate inputs, paths, and database/preflight rules and report the planned action without creating or mutating SQLite databases or output files. |
| `-h`, `--help` | Show global or per-subcommand usage help. |
| `-V`, `--version` | Print CLI name and version. |

### Subcommands

| Subcommand | Usage |
| --- | --- |
| `list` | `pagemaster-cli list [--search <q>] [--age-band <band>]` |
| `inspect` | `pagemaster-cli inspect <book-id>` |
| `validate` | `pagemaster-cli validate <book-id> [--bleed]` |
| `create-book` | `pagemaster-cli create-book --title <t> --author <a> [--age-band <band>] [--trim <trim>] [--pages <n>]` |
| `add-page` | `pagemaster-cli add-page <book-id> [--after <page-id>] [--text <t>] [--layout <l>] [--align <a>] [--size <s>]` |
| `update-page` | `pagemaster-cli update-page <book-id> <page-id> [--text <t>] [--layout <l>] [--align <a>] [--size <s>] [--alt <alt>] [--caption <cap>] [--fit <fit>]` |
| `attach-image` | `pagemaster-cli attach-image <book-id> (--cover \| --page <page-id>) --file <img-path> [--alt <alt>] [--caption <caption>]` |
| `import` | `pagemaster-cli import (--epub <path> \| --backup <path> \| --publication <path>) [--title <t>] [--author <a>]` |
| `export-pdf` | `pagemaster-cli export-pdf <book-id> --out <path> [--bleed]` |
| `export-epub` | `pagemaster-cli export-epub <book-id> --out <path>` |
| `export-backup` | `pagemaster-cli export-backup <book-id> --out <path>` |
| `manifest` | `pagemaster-cli manifest <book-id>` |

Valid field values:
- `--age-band`: `0-3`, `4-6`, `4-7`, `7-9`, `8-12`, `10-13`, `14-18`, `Adult`, `College`
- `--trim`: `square-8x8`, `portrait-8.5x11`, `trade-6x9`
- `--layout`: `art-top`, `side-by-side`, `full-bleed`, `text-only`
- `--align`: `left`, `center`, `right`
- `--size`: `sm`, `md`, `lg`
- `--fit`: `contain`, `cover`

### Deterministic Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Success |
| `2` | Usage error, invalid flags/arguments, or field validation error |
| `3` | Missing book, page, database (in `--dry-run`), or input file not found |
| `4` | Publication validation, PDF preflight (`!ok_to_export`), EPUB fidelity, or export failure |
| `5` | I/O or SQLite database error |

### JSON Response Envelope

Success (`--json`):

```json
{
  "ok": true,
  "command": "validate",
  "data": {
    "ok_to_export": true,
    "publication_valid": true,
    "book_id": "2f9c...",
    "preflight": { "trim": "square-8x8", "include_bleed": true, "overflow_errors": [] }
  }
}
```

Error (`--json`, printed on stdout with matching process exit code):

```json
{
  "ok": false,
  "command": "validate",
  "error": {
    "code": "PREFLIGHT_OR_EXPORT_ERROR",
    "message": "Publication validation failed: Page 1 is unfinished. Add the story text before exporting.",
    "exit_code": 4
  }
}
```

### End-to-End Scripted Workflow Example (PowerShell)

```powershell
$db = "C:\temp\pagemaster-mx-demo.db"
$cli = { cargo run --quiet --manifest-path src-tauri/Cargo.toml --bin pagemaster-cli -- @args }

# 1. Create a 4-page 8x8 book and capture book + page IDs
$created = (& $cli --db $db --json create-book --title "Lantern Trail" --author "Ada Script" --age-band 4-7 --trim square-8x8 --pages 4) | ConvertFrom-Json
$bookId = $created.data.book.id
$pages  = $created.data.pages

# 2. Populate all pages
for ($i = 0; $i -lt $pages.Count; $i++) {
  & $cli --db $db --json update-page $bookId $pages[$i].id --text "Page $($i + 1) of our lantern walk." --layout side-by-side --align left --size md | Out-Null
}

# 3. Attach cover and page-1 art
& $cli --db $db --json attach-image $bookId --cover --file "C:\temp\cover.png" --alt "Lantern cover" | Out-Null
& $cli --db $db --json attach-image $bookId --page $pages[0].id --file "C:\temp\page1.png" --alt "Glowing lantern" --caption "Dusk by the creek" | Out-Null

# 4. Validate, export PDF / EPUB / .pagemaster backup, and read back manifest
& $cli --db $db --json validate $bookId --bleed | Out-Null
& $cli --db $db --json export-pdf    $bookId --out "C:\temp\lantern.pdf" --bleed | Out-Null
& $cli --db $db --json export-epub   $bookId --out "C:\temp\lantern.epub" | Out-Null
& $cli --db $db --json export-backup $bookId --out "C:\temp\lantern.pagemaster" | Out-Null
& $cli --db $db --json manifest      $bookId
```

## Build and test from source (Windows x64)

```powershell
npm ci
npm test
npm run check
npm run build
cd src-tauri
cargo test
cargo build --release
```

Release binaries: `src-tauri\target\release\pagemaster.exe` (Desktop Studio) and `src-tauri\target\release\pagemaster-cli.exe` (Headless CLI). Data and local book assets are stored at `%APPDATA%\com.pagemaster.studio\pagemaster.db`.

### Optional Local Kokoro-82M Neural Narration (100% Offline)

PageMaster Studio never auto-downloads models or sends story text to cloud speech services. To enable natural local neural voices alongside Windows SAPI:

1. Create a local venv and install `kokoro-onnx` + `soundfile` into `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\venv`.
2. Place Apache-2.0 `kokoro-v1.0.int8.onnx` (or `kokoro-v1.0.onnx`), `voices-v1.0.bin`, and `kokoro_synth.py` in `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\` (or point `PAGEMASTER_KOKORO_DIR` to an explicit absolute local folder).
3. Restart PageMaster Studio — Kokoro voices appear automatically in Storyboard → Narration (including **Narrate Entire Book** batch voice-over and **sentence-aligned Follow-Along word highlighting** with click-to-seek), and PageMaster Studio falls back cleanly to Windows SAPI / Record / Import Audio if the model folder is absent.

### Standalone Local / LAN Web Server & Multi-Device PWA (Optional)

Serve explicitly exported `.pagemaster` v2/v3 books to **iPhone, iPad, Android, Chromebook, Mac, and desktop browsers** without touching the offline desktop app or adding cloud accounts. This is a **single-PIN explicit export/upload server** — **not** a user-account system and **not** automatic background sync.

- **Install-free setup:** Requires only **Node.js 20+** (pure stdlib, zero `npm install`). See [`server/example.env`](server/example.env) for all documented environment variables.
- **Security defaults:**
  - Private `reader_state`, notes, ink, `book_studio_config`, `page_scene_prompts`, `review_artwork_assignments`, and `review_scene_references` are **stripped on both upload and download** (`buildSafePublicationZip`).
  - Any non-loopback host binding (`0.0.0.0`, LAN IP, or `PORT`/`HOST` env vars) **requires a non-empty PIN** (fails closed without one; `--lan` auto-generates a 6-digit PIN).
  - Service worker (`pagemaster-shell-v4`) keeps non-book `/api/*` endpoints network-only, purges `pagemaster-book-*` caches on `401`/`403` and sign-out, and disables persistent offline caching when PIN protection is enabled.
  - Shared spread illustrations (identical filename, URL, or `image_sha256`) render once edge-to-edge across the two-page web spread.

```powershell
# Loopback only (default: http://127.0.0.1:4177, no PIN required)
npm run server -- --library C:\path\to\books

# Home Wi-Fi LAN with auto-generated 6-digit PIN & HTTP 206 audio seeking
npm run server:lan -- --library C:\path\to\books

# Explicit upload/replace/delete via single-PIN CLI uploader (refuses AppData/.db files)
node server/pagemaster-upload.mjs upload C:\path\to\book.pagemaster --url http://127.0.0.1:4177 --pin 123456

# Test the web server (portable in-repo synthetic ZIP/PNG/WAV fixtures, zero workstation paths)
npm run test:server
```

## License

Dual-licensed under either of:

- **MIT License** ([LICENSE-MIT](LICENSE-MIT))
- **Apache License, Version 2.0** ([LICENSE-APACHE](LICENSE-APACHE))

at your option. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled Rust and frontend dependency licenses.
