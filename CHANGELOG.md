# Changelog

## 0.1.0 · Windows x64

- Stabilized the page-range footer and reading progress on illustrated spreads.
- Preserved repeated illustrations across large backup imports and exports.
- Added a fresh-install Windows setup with a matching release manifest, notices and checksums.
- Clearly separated offline desktop use, hosted reading and voluntary website feedback.

All notable changes to **PageMaster Studio** are documented here.
Dual-licensed under **MIT OR Apache-2.0**.

## Unreleased — Release Sprint (Dec 27, 2026)

### Desktop App & Reader
- **Cozy Wooden Bookcase View:** Replaced chunky flat rectangular cards with a multi-cubby walnut/oak bookcase, left-aligned upright books respecting `--trim-aspect` proportions, full-bleed cover jackets with concise title/author/progress ribbons, warm collection plaques (`Faith & Family`, `Picture Books (Ages 0–9)`, `Middle Grade & Classics (Ages 8–13)`, `Teen & Adult`, and a separate `Optional Sample Shelf`), and a `Faith & Family` shelf filter.
- **Single Full-Bleed Shared-Spread Picture-Book Reader:** Deduplicates shared spread illustrations across facing pages by both `image_file` ID and identical image bytes, drawing one edge-to-edge spread illustration with live, selectable story text and non-baked captions inside theme-aware contrast safe-zone cards. Legacy inline wrapping remains opt-in under **Wrap text around art**.
- **Uncropped Vintage Plates & Compact Edge Controls:** Non-shared pages with `image_fit === "contain"` keep full artwork uncropped above the text safe zone; compact/mobile viewports keep left/right edge-turn arrows horizontal with zero horizontal overflow.
- **Discoverable Import & Honest Library Totals:** Added **Import Book ▾** directly beside **+ New Book** (`.pagemaster` Backup, `.epub` eBook, and review-mode Bundle), direct import buttons on empty shelves, non-destructive sample-book auto-hide/toggle (`Menu ▾`), and honest totals that never count the built-in sample as a user book.
- **Local Kokoro Default Narration (Fail-Closed):** Defaults offline voice generation to local Kokoro (`Heart`, `Sarah`, `Michael`) with pinned SHA-256 checks, non-destructive voice preview, zero silent Windows SAPI or cloud fallback, stale-audio warnings on text edit, deduplicated unavailable-runtime alert copy, and honest `Word timing unavailable` reporting when the int8 model lacks duration tensors.

### Optional Local / LAN Web Server & PWA
- **Sanitized Publication-Only Archives:** `POST /api/upload` and `GET /api/books/:slug/download` rebuild clean publication-only `.pagemaster` ZIPs, stripping `reader_state`, private notes, ink, `book_studio_config`, `page_scene_prompts`, `review_artwork_assignments`, `review_scene_references`, and unknown fields while preserving book metadata, pages, safe assets, and valid word-timing cues.
- **Fail-Closed Non-Loopback PIN Auth:** Any non-loopback host binding (`0.0.0.0`, LAN IP, or env `HOST`/`PORT` without loopback) refuses to start without a non-empty `--pin` / `PAGEMASTER_PIN` (`--lan` auto-generates a 6-digit PIN). Clarified scope as **single-PIN explicit export/upload** (no multi-user accounts or automatic sync).
- **Service Worker & Sign-Out Cache Safety:** Bumped `sw.js` to `pagemaster-shell-v4`; non-book API endpoints are strictly network-only, book/asset endpoints are network-first with automatic `pagemaster-book-*` purge on `401`/`403` and logout, and persistent offline caching is disabled when PIN protection is enabled.
- **Shared Full-Spread Web Parity:** Web reader deduplicates facing pages sharing identical image filenames, URLs, or `image_sha256` digests onto one full-bleed backdrop.
- **Portable Tests, Example Config & CI:** Added `server/example.env`, replaced workstation-specific test paths with an in-repo synthetic ZIP/PNG/WAV fixture, and added `npm run test:server` to `.github/workflows/ci.yml`.

## Previous Milestones
- **v4.5 (2026-12-27):** PageMaster Studio branding, two-page open-book spread, Kids vs. Advanced Study Notes, Light/Sepia/Dark themes, `EpubImportModal`, `PdfPreflightModal`, and headless `pagemaster-cli`.
- **v4.4 (2026-12-25):** Standalone zero-dependency local/LAN web server & PWA, sentence-aligned Kokoro Follow-Along sync, and Narrate Entire Book batch flow.
- **v4.3 (2026-12-25):** Local Kokoro-82M ONNX bridge, lossless `.pagemaster` v3 backup roundtrip, PDF visible captions/word spacing, and 9 age-band layout presets.
