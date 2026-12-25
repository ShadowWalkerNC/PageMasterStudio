# PageMasterStudio

> Previously `BraveBookMaker` (Pagemaster). Local storage remains `%APPDATA%\com.pagemaster.studio\pagemaster.db` so existing books are preserved.

**A local-first children's picture-book and family book studio for Windows x64 (v4.3 Beta).** Authors bring their own human-written stories, illustrations, and read-aloud narration recordings (or generate optional offline narration via **local Kokoro-82M ONNX neural voices** or built-in Windows voices), compose spreads in a live WYSIWYG storyboard, customize cloth-bound or illustrated covers, choose trim sizes and age-band layout presets, export print-ready PDFs (with visible captions and clean text extraction), EPUB 3 eBooks, and lossless `.pagemaster` v3 backups, and read offline through an animated CSS/SVG spine shelf, an **interactive Three.js 3D bookshelf & 3D page-flip reader**, or the accessible layout-aware `FlatReader`.

No account, no GPU required, no network calls, and no cloud uploads.

See [ROADMAP.md](ROADMAP.md) for shipped slices and future milestones.

## Features (`pagemaster/release1`)

- **Local-first desktop app:** Tauri 2 + WebView2, Svelte 5 + TypeScript + Vite, bundled `rusqlite` (SQLite with WAL, `busy_timeout`, foreign keys, safe in-place schema migration `PRAGMA user_version = 3`, local asset storage, and a seed-once read-only sample book).
- **Human-authored WYSIWYG Storyboard:**
  - Create books (4–64 pages) in **3 trim sizes** (`Square 8×8 in`, `Portrait 8.5×11 in`, `Trade 6×9 in`) with **age-band layout presets** across all 9 exact bands (`0-3`, `4-6`, `4-7` Picture-Led; `7-9`, `8-12`, `10-13` Middle-Grade; `14-18`, `Adult`, `College` Chapter Book) and customize **Cover & Book Settings** (Title, Author, Age Band, Trim Size, 6 cloth cover colors, PNG/JPG/WebP cover image, and cover alt text).
  - Live `contenteditable` **WYSIWYG editor** (`# Heading`, `**bold**`, `*italic*`, alignment, and font size `sm`/`md`/`lg`) built via safe DOM nodes (zero `{@html}`, plain-text paste, zero raw markdown tokens shown while editing), with **per-page Undo/Redo** (50-entry stack, toolbar buttons, `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`).
  - Choose from **4 per-page layouts** (`Art Top`, `Side-by-Side`, `Full-Bleed`, `Text Only`) updating the live spread immediately.
  - Attach magic-byte validated PNG/JPG/WebP page illustrations (`<= 10 MiB` each) with alt text and a **Fit / Fill** (`contain` / `cover`) toggle, add/delete/reorder pages while preserving persistent page UUIDs, and guard unsaved drafts on navigation and OS window close.
  - **Offline Read-Aloud Narration (per page):** Record directly via native `MediaRecorder` (with live timer & graceful mic-unavailable fallback), import local WAV, MP3, OGG, M4A, or WebM audio (`<= 15 MiB`, magic-byte validated), or generate 100% offline WAV narration via **optional local Kokoro-82M ONNX** (`%LOCALAPPDATA%\PageMasterStudio\models\kokoro\` or `PAGEMASTER_KOKORO_DIR`, zero cloud uploads) or installed Windows voices (`System.Speech`) with inline preview and stale-on-edit detection.
- **Portable `.pagemaster` Backup, PDF & EPUB 3 Export:**
  - **Lossless `.pagemaster` v3 ZIP backup:** Bundles `manifest.json` (book metadata, trim, cover settings, ordered pages, layouts, image fit, formatting, private reader notes/ink, and optional sidecar metadata for studio config, scene prompts, narration revision metadata, artwork provenance, and scene reference boards) plus `assets/cover.<ext>`, `assets/<page_uuid>.<ext>`, and `assets/<page_uuid>-audio.<ext>` (`<= 15 MiB`). Import accepts v3, older v2 (without creating sidecar tables), and legacy v1 `.json` publications, validates magic-byte images/audio and SHA-256 provenance, rejects duplicate entries/traversal/zip-bombs (`150 MiB` cumulative cap, `196` max entries), and remaps colliding IDs cleanly.
  - **PDF (`576×576`, `612×792`, or `432×648 pt`):** Real PDF 1.4 export matching the selected trim size, optional bleed boxes, effective DPI/overflow preflight, visible captions across `art-top`, `side-by-side`, and `full-bleed` layouts, space-separated text extraction, `flate2`-compressed illustrations, and cloth cover accent.
  - **EPUB 3:** Valid EPUB 3 package with `OEBPS/cover.xhtml`, `properties="cover-image"`, layout-aware XHTML/CSS (`layout-*`), styled `.page-caption`, narrow-screen stacking for `side-by-side`, `fit-contain` / `fit-cover` image sizing, and `text-only` illustration suppression.
- **Cover Showcase, 3D Bookshelf & Layout-Aware Reader:**
  - **Bookshelf (CSS Spine)**, **3D Shelf (Three.js WebGL)** with book pull-out animation, hover/click/double-click selection, and keyboard picker pills, and **Grid** cards show cover thumbnails or cloth-bound covers (`cover_color`) alongside completion progress bars.
  - **`Reader`** toggles seamlessly between **`FlatReader`** (accessible flat spread) and **`Reader3D`** (animated Three.js 3D page-flip spread). Both open on **Cover Page (Page 0)**, include the **Read-Aloud Audio Bar** (Play/Pause, `<audio controls>`, **Auto-turn pages** toggle), and support `ArrowLeft`/`ArrowRight`/`Esc`. Automatic fallback to accessible 2D views when WebGL is unavailable or `prefers-reduced-motion` is enabled.
- **Accessibility contract:** `18px` body text, `48px` primary actions and inputs, visible `:focus-visible` outlines, skip link, keyboard operability, `200%` zoom reflow under `40rem`, and `prefers-reduced-motion` support.
- **Strict offline boundary & human authorship:** `src-tauri/capabilities/default.json` grants `permissions: []`, `src-tauri/tauri.conf.json` enforces strict CSP (`default-src 'self'`), CI/cargo checks enforce zero network crates, and zero AI story, script, or curriculum writing is included.

## Deferred (Future Milestones)

- Three.js 3D WebGL shelf (Milestone 2, consuming the same publication data)
- Script import and audio narration
- Public library, publishing, free borrowing, paid downloads, revenue sharing, and Amazon/KDP print
- Optional user-supplied API keys for art or narration only (later milestone with Windows Credential Manager storage, explicit per-call consent, no automatic cloud transfers, and no child photos/likeness uploads)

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

Release binary: `src-tauri\target\release\pagemaster.exe`. Data and local book assets are stored at `%APPDATA%\com.pagemaster.studio\pagemaster.db`.

### Optional Local Kokoro-82M Neural Narration (100% Offline)

PageMaster never auto-downloads models or sends story text to cloud speech services. To enable natural local neural voices alongside Windows SAPI:

1. Create a local venv and install `kokoro-onnx` + `soundfile` into `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\venv`.
2. Place Apache-2.0 `kokoro-v1.0.int8.onnx` (or `kokoro-v1.0.onnx`), `voices-v1.0.bin`, and `kokoro_synth.py` in `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\` (or point `PAGEMASTER_KOKORO_DIR` to an explicit absolute local folder).
3. Restart PageMaster — Kokoro voices appear automatically in Storyboard → Narration (including **Narrate Entire Book** batch voice-over and **sentence-aligned Follow-Along word highlighting** with click-to-seek), and PageMaster falls back cleanly to Windows SAPI / Record / Import Audio if the model folder is absent.

### Standalone Local / LAN Web Server & Multi-Device PWA

Serve exported `.pagemaster` v2/v3 books to **iPhone, iPad, Android, Chromebook, Mac, and desktop browsers** without touching the offline desktop app or adding cloud accounts:

```powershell
# Loopback only (default: http://127.0.0.1:4177)
npm run server -- --library C:\path\to\books

# Home Wi-Fi LAN with auto-generated 6-digit PIN & HTTP 206 audio seeking
npm run server:lan -- --library C:\path\to\books

# Test the web server
npm run test:server
```

- Pure Node.js stdlib (zero npm dependencies), private reader notes stripped by default, opt-in `--allow-upload` (read-only by default), touch-swipe Follow-Along reader with `0.85×`/`1.0×`/`1.15×` playback speed, Auto-turn pages, Light/Sepia/Dark themes, and **Save Offline** PWA caching.

## License

Dual-licensed under either of:

- **MIT License** ([LICENSE-MIT](LICENSE-MIT))
- **Apache License, Version 2.0** ([LICENSE-APACHE](LICENSE-APACHE))

at your option. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled Rust and frontend dependency licenses.
