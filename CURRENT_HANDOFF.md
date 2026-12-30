# PageMaster Studio 0.1.0

The release source is tagged `v0.1.0`. See [installation](README.md), [packaging](scripts/windows-x64/README.md) and the [release manifest](server/release-meta.json). The Windows release uses the custom NSIS recipe in scripts/windows-x64. Earlier Tauri installer scaffolding and beta labels are historical.

## Historical handoff for the v4.3 beta work

Branch: **`feat/greatbooks-reader` (reconciled locally from verified v4.3 Beta stage; no merge to `main`, no push)**
Gate: one reviewed PR per slice; never merge without Nate.
License: Dual-licensed **`MIT OR Apache-2.0`** (`LICENSE-MIT`, `LICENSE-APACHE`; notices in `THIRD_PARTY_NOTICES.md`).

## v4.4 Full Desktop + Standalone Multi-Device Web Server & PWA (2026-12-25)

**Status:** Both **Milestone A** (Compact Shelf header above fold, sentence-aligned Kokoro timing cues persisted in SQLite & `.pagemaster` v3, Follow-Along `<audio>` word highlighting + click-to-seek + speed selector, and 1-click **Narrate Entire Book** batch voice-over with Skip-current & Cancel) and **Milestone B** (Standalone zero-dependency Node.js stdlib local/LAN web server + installable responsive Follow-Along PWA under `server/`) are built, tested, and verified live. Desktop app keeps `permissions: []` and zero network crates.

### Verification Evidence
- **Kokoro sentence-aligned timings (`kokoro_synth.py`, SHA-256 `8119393F7FD7067A0F01FCB3B68C894DC52941E3FD863114DE7E93CF2E8184CA`):** 2-sentence smoke test `wav_ms=3081`, `dur_ms=3081`, `cues=8` (exact 180 ms inter-sentence pause).
- **Desktop Frontend (`npm test`):** **`24/24` files, `163/163` tests passed**; **`npm run check`: `0 errors, 0 warnings`**.
- **Desktop Backend (`cargo test --offline --locked --jobs 2`):** **`123 passed; 0 failed; 1 ignored`** (`16.03s`).
- **Isolated v4.4 Review EXE:** `%USERPROFILE%\Portfolio-QA\PageMaster-v4-4-Full-Review-20261226\pagemaster-v4-4-full.exe` (`26,015,232` B, SHA-256 **`8E50A1D641BE6A605D870D878B4F75C3A35DB4336226313B16F169349C9E21AD`**); launcher SHA-256 `6E02DED10C97AB4FE92B95A35344FC9A60A29B1CFCD9BB74864F2416904A3CDC`.
- **Live `1103×651` Screenshot:** `live-v44-shelf.png` (`73,255` B, SHA-256 `54D7AB094F0EB95CA2A364780261B772D1BE55AB96C76B6318244A02BCC75EAD`) confirms `"Lantern Garden QA"` cover, title, author, and `4/4` badge visible above the fold.
- **Standalone Web Server & PWA (`npm run test:server`):** **`2/2 passed` (`542 ms`)** + live loopback smoke check (`206 Partial Content`, `bytes 0-1023/136236`, `b'RIFF'`, `PRIVATE_QA_NOTE` stripped, PIN auth `401`/`200`, uploads `403` when disabled).
- **Safety:** Real `%APPDATA%\com.pagemaster.studio\pagemaster.db` untouched (`40,960` B, `mtime=1798157007.689`); prior EXEs (`10B11A4C...`, `1070A8BA...`) untouched; `C:` free **`11.72 GiB`**.
- **Held until next slice:** Milestone C native Android/iOS wrappers (APK via `/android-cli`, iOS via `/xtool` + Apple Developer auth).

---

## v4.3 Beta Verified Milestone (2026-12-25)

**Status:** All approved v1.0 Beta completion phases built, tested, and launch-verified in an isolated sibling profile (`%APPDATA%\com.pagemaster.studio\pagemaster.db` verified byte-for-byte untouched). Zero cloud narration calls, zero API keys, zero merge to `main`, zero push.

### What Shipped in v4.3 (`v43-vs-v42.patch`, 13 files, `112,964` B, SHA-256 `AFEC8E4679F7C9F2A1847C5F1DC19111AF0AF95405FD7263616BA01DFCBF689D`)
1. **Acceptance Fixes (merged from held `PageMaster-v4-1-Acceptance-Fixes-Stage-20261226` onto `v4.2`):**
   - **Side-by-Side toolbar wrap (`src/app.css`, `src/lib/a11y-css.test.ts`):** `min-width: 0` on `.spread-pane`, `flex-wrap: wrap; min-width: 0;` on `.pane-header`/`.pane-actions`, compact `@media (max-height:760px)` gaps, and regression contract test.
   - **Lossless `.pagemaster` v3 backup roundtrip (`src-tauri/src/db.rs`, `src-tauri/src/backup.rs`):** Preserves `book_studio_config`, `page_scene_prompts`, `page_narration_meta`, `review_artwork_assignments`, and `review_scene_references` (with collision UUID/filename remapping and SHA-256 byte checks). Keeps v2 imports backward-compatible without creating sidecar tables; rejects v2 with sidecar. Fixed ZIP entry limit bug so `assets/*-audio.*` allows `15 MiB` (`MAX_AUDIO_BYTES`) while images keep `10 MiB`. Excludes per-library `bundle_import_ledger`.
   - **PDF visible captions & word spacing (`src-tauri/src/export_pdf.rs`):** Coalesced `draw_line()` with explicit ASCII `' '` (`0x20`) between every word (including across font switches; added `#[derive(PartialEq, Eq)]` on `FontKey`). Added `caption_lines()` and wired visible captions + overflow preflight into `side-by-side` and `full-bleed` (alongside `art-top`).
   - **EPUB CSS (`src-tauri/src/export_epub.rs`):** Added `.page-caption` styling and `@media (max-width: 34rem) { .layout-side-by-side { grid-template-columns: 1fr; } }`.
2. **100% Local Offline Kokoro-82M ONNX Narration (`src-tauri/src/tts.rs`, `src-tauri/src/lib.rs`, `src/lib/types.ts`, `src/lib/components/Storyboard.svelte`, `src/lib/components/Storyboard.test.ts`):**
   - Hardened env-only helper bridge (`python -P -B kokoro_synth.py`, `CREATE_NO_WINDOW`, zero shell interpolation, fail-closed `PAGEMASTER_KOKORO_DIR` with reparse/traversal checks, zero auto-download, zero network calls).
   - Installed outside repo at `%LOCALAPPDATA%\PageMasterStudio\models\kokoro\`: `kokoro-v1.0.int8.onnx` (`92,361,271` B, SHA-256 `6E742170D309016E5891A994E1CE1559C702A2CCD0075E67EF7157974F6406CB`), `voices-v1.0.bin` (`28,214,398` B, SHA-256 `BCA610B8308E8D99F32E6FE4197E7EC01679264EFED0CAC9140FE9C29F1FBF7D`).
   - Live smoke test: 6 curated storybook voices discovered in `0.67s`; synthesized `"A quiet lantern glowed beside the garden gate."` in `21.97s` -> `128,044` B `24 kHz` mono PCM16 WAV (`2.67s`, SHA-256 `4C6CF11B8AE1CA44522C27A081E580DD885B1ADC6E643C97CA8CFB38D52421F0`).
   - `generate_page_tts` tags `source_kind` as `"kokoro-offline-tts"` for `kokoro:` voices and `"windows-offline-tts"` for SAPI. Fails closed cleanly if Kokoro is absent or requested without weights.
3. **Age-Band Layout Presets (`src/lib/types.ts`, `src/lib/components/NewBookForm.svelte`, `src/lib/components/NewBookForm.test.ts`, `src-tauri/src/db.rs`):**
   - Covers all 9 exact `AGE_BANDS` (`0-3`, `4-6`, `4-7` Picture-Led; `7-9`, `8-12`, `10-13` Middle-Grade; `14-18`, `Adult`, `College` Chapter Book) without remapping labels.
   - Auto-applies `trim`/`pageCount` only when untouched by the user; `db::default_page_style_for_age_band` initializes page defaults in `create_book`.

### Verification Evidence (Raw Logs in `PageMaster-v4-3-Beta-Candidate-20261226\receipts\`)
- **Frontend (`npm test`):** `23/24` files / `159/160` passed on initial full run; fixed Svelte 5 `change` handler in `NewBookForm.svelte` + `bubbles: true` in `NewBookForm.test.ts`, rerun passed **`2/2`** (`24/24` files, `160/160` tests green overall).
- **Type check (`npm run check`):** **`0 errors, 0 warnings`**.
- **Backend (`cargo test --offline --locked --jobs 2`):** **`123 passed; 0 failed; 1 ignored`** in `17.44s` (including `16/16` `tts::`, `24/24` `backup:: export_pdf:: export_epub::`, and new `db::` 9-band preset test).
- **Muse CLI bounded audit:** Timed out at 45s (process tree terminated cleanly via `taskkill /F /T /PID`); deterministic static security/a11y audit passed `7/7` checks (zero network calls, zero shell exec, no `-ExecutionPolicy Bypass`, `-P -B`, reparse checks, v2 sidecar rejection, toolbar `min-width: 0`).
- **Live Isolated Windows Launch:** **`PASS`** (`Pagemaster (Isolated Review)`, window ready in `0.5s`, `1115x657` `PrintWindow` screenshot captured at `48,309` B, SHA-256 `9EC34E9AC838FF5AE03B0487A5A34B12A6AF4DB4EF9CEE0C89075BF6FEF97D09`, isolated DB at `PageMaster-v4-3-Beta-Profile-20261226\data\app-data\pagemaster.db`, `EBWebView` 28 entries).

### Executables & Integrity Checks
- **NEW Review EXE:** `%USERPROFILE%\Portfolio-QA\PageMaster-v4-3-Beta-Review-20261226\pagemaster-v4-3-beta.exe` (`25,998,848` B, SHA-256 **`11247DF5215BFE25E2E08CFEF5D01D48089EAA71F3C84CB2797C3AF1BBF79514`**)
- **No-Bypass Launcher:** `Launch-PageMaster-v4-3-Review.cmd` (SHA-256 `75EA157F155C99B02AC38AA8ABC5D2DE8B0D41FEEA9D5E32D9411C370B4D32F4`)
- **Prior EXEs untouched:** Release `10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`; Debug `1070A8BAF7262F72AD117276FB197D0436C7EB943DD39F55AD52027D27C32BB8`.
- **Real owner DB untouched:** `%APPDATA%\com.pagemaster.studio\pagemaster.db` (`40,960` B, `mtime=1798157007.689`).
- **Disk free (`C:`):** `8.25 GiB`.
- **Remaining manual QA:** Interactive click-through at `1103×651` (wrapped `Remove` button, Kokoro generation & playback in WebView2, v3 archive export/reimport, PDF reader copy/paste check) and optional user-initiated local Kokoro narration of the private 14-page Christmas book inside v4.3.

---

## Bundle Import Safety Hardening Slice — Candidate `1070A8BA...` (2026-12-25)

**Status:** Fixed all P0/P1 defects from the independent `102213` import safety review with minimal root-cause patches, red fail-first receipt + green targeted receipts (including physical NTFS hardlink rejection verified live with `--nocapture` and real `PG14838` 29-page/28-image DB reopen readback). Distinct isolated candidate staged (**NOT launched**). **NOT beta-complete until live visual QA passes.**

### P0/P1 Hardening Fixes
- **P0 Handle-Safe Opening & Root Containment (`src-tauri/src/lib.rs`, `src-tauri/src/studio.rs`):**
  - Added shared `validate_handle_info`, `canonical_local_disk_dir`, `inspect_opened_file_handle` (Win32 `GetFileInformationByHandle` + `GetFinalPathNameByHandleW`, rejects multi-link, reparse `0x0400`, directory `0x0010`, `\\?\UNC\`, `\\.\`, non-disk prefixes), `path_strictly_inside_root`, and `read_handle_safe_regular_file` (no-follow open `share_mode(1)` + `FILE_FLAG_OPEN_REPARSE_POINT`, pre-read + post-read identity/len/root verification on SAME handle + post-read non-reparse `symlink_metadata`).
  - Replaced `read_bounded_no_reparse` everywhere in `studio.rs` and checked canonical containment on allowed media subfolders.
- **P0 Single-Permit Admission Control & Memory Bounds (`src-tauri/src/studio.rs`, `src-tauri/src/lib.rs`):**
  - Replaced `MAX_STAGED_BUNDLES = 16` `HashMap` with single-slot `BundleStagingState` (`in_flight: bool`, `staged: Option<(String, StagedBundle)>`) + RAII `BundleOpPermit` releasing `in_flight` on every exit/error/cancel/panic.
  - Added `MAX_BUNDLE_DIR_ENTRIES = 512`, `MAX_BUNDLE_INPUT_BYTES = 64 MiB` (checked against handle `byte_len` before reading/decoding), and `MAX_BUNDLE_REPORT_BYTES = 8 MiB`.
  - `StagedBundle` stores metadata-only (zero raw media buffers retained across preview); commit re-inspects with `collect_payload = true` and move semantics.
- **P1 Canonical Length-Prefixed Snapshot Hash (`src-tauri/src/studio.rs`):**
  - Added `SnapshotHasher` (`"pagemaster-bundle-snapshot-v1"`, `u32_be(len) || bytes`) covering canonical roots, source kind, split mode, raw manifest/manuscript rel path + len + SHA-256 + handle identity, all metadata/rights, cover & every page's text len/SHA-256, notes, captions, alt text, and image/audio rel paths/exts/lens/SHA-256s/identities.
- **P1 Duplicate Detection, Explicit Copy, Idempotent Retry, DirtyFlag Recheck & Unverified Imported Audio (`src-tauri/src/db.rs`, `src-tauri/src/studio.rs`, `src-tauri/src/lib.rs`):**
  - Added `bundle_import_ledger` in `studio_sidecar_schema` (isolated review sidecar only; `PRAGMA user_version = 4` unchanged) + `find_books_by_bundle_sha256` / `find_book_by_commit_token`.
  - Removed automatic `"imported"`/`"current"` `page_narration_meta` fabrication on bundle import: imported audio bytes persist verbatim in `pages.audio_file` and report **`freshness: "unverified"`, `source_kind: "unverified"`**.
  - `commit_staged_bundle` enforces `allow_duplicate` when fingerprint already exists, supports idempotent `retry_committed`, and runs `pre_commit_check` (`DirtyFlag`) immediately BEFORE DB transaction after source re-inspection.
- **P1 Modal Async Race & Failure Cleanup (`src/lib/types.ts`, `src/lib/api.ts`, `src/lib/components/ContentBundleModal.svelte`, tests):**
  - Added `closed` + monotonic `pickGeneration` guards so closing/Esc during pending pick discards any late resolved token.
  - Clears `report`, `confirmedRights`, and `allowDuplicate` on commit failure (forces re-preview).
  - Requires explicit `"Import another copy"` checkbox when `duplicate_of_existing_book` is true.
- **P1 Strengthened Real `PG14838` Test (`src-tauri/src/studio.rs`):**
  - Pinned exact SHA-256 `11cf577316a5813923382a62c683478754c4496f31e4a01198504cc6c53f4d00` (fails explicitly if absent — no silent return), verified `29` pages, `28` exact original image SHA-256s + cover SHA-256, dropped & reopened SQLite DB to verify all `29` texts and all `28` images, and verified source archive SHA-256 unchanged.

### Standalone Raw Receipts (`%USERPROFILE%\Portfolio-QA\PageMaster-Bundle-Hardened-20261225\receipts\`)
- `01-fail-first-rust.log` (`2,032` B, SHA-256 `3A4FE41E437CA9D5EAB45E255BF5E1015C08F0393FC2123E193A60C1F5924B72`) — Red fail-first: `0 passed; 1 failed` (`EXIT_CODE=101`).
- `02-targeted-rust-pass.log` (`2,518` B, SHA-256 `F82BA18B9CF028D91E8551A53979C6324BC9FFE15C17125D031CB779B45EADC0`) — **`10 passed, 0 failed`** (`RUST_EXIT_CODE=0`); live `--nocapture` run confirmed physical NTFS `hard_link` succeeded and was rejected (no `SKIP`).
- `03-targeted-frontend-pass.log` (`971` B, SHA-256 `F4792AAF5580FF50C7D8B2867667C9B451DE0444BDB3E031FD7EDE1738192C62`) — Vitest **`24 passed (24)`** + `svelte-check` **`0 errors, 0 warnings`** (`FE_EXIT_CODE=0`).
- `04-vite-build.log` (`901` B, SHA-256 `F63756F55699F995523097C91BA7E275568CCDE629C22C81CA444918CC5D709F`) — `index-CUDH02cI.js` (`770,686` B, SHA-256 `E13F57C2FD8DB967CB74E3AA086A285FAB6EEA019A73B79AD481E855A7221F8C`), `index-15SnSRwL.css` (`42,013` B, SHA-256 `E10972DEE8BCE990C64BC86954B67F831FFB841A3DE934CAD23CAA76D44F7D2C`).
- `05-cargo-build.log` (`2,503` B, SHA-256 `E2E14830A4C493F7EC27E88CC02CD458673B2032C694175AC51501A60F4911A4`) — `CARGO_BUILD_EXIT_CODE=0` (`52.28s`, `11` warnings).

### Staged Candidate & Integrity Verification
- **NEW Candidate (NOT launched):**
  - `%USERPROFILE%\Portfolio-QA\PageMaster-Bundle-Hardened-20261225\bin\pagemaster-bundle-hardened.exe` (`24,671,744` B) — SHA-256 **`1070A8BAF7262F72AD117276FB197D0436C7EB943DD39F55AD52027D27C32BB8`** (`index-CUDH02cI.js = True`, `index-15SnSRwL.css = True`).
  - Pure no-bypass launcher: `Launch-PageMaster-Bundle-Hardened.cmd` (`1,662` B, SHA-256 `C41DC0706790D3B38312E62C337AD904FB0C1BC189249505374F5BD48125DB61`, `CERTUTIL_MATCH=True`, pins `1070A8BA...` via `certutil`, `tasklist` duplicate guard, zero `-ExecutionPolicy Bypass`, zero `-ResetProfile`).
- **All 7 prior executables untouched:** `10B1`, `8CCD`, `FE8C`, `22E6`, `30CD`, `BEEC`, and `102213` (`102213667ABFF00AB22DCFA57DBBF75D5C53B947EC5F6C1575610492A18A945B`).
- **`BEEC` profile untouched:** `pagemaster.db` `4,096` B (`2026-12-25T01:02:41.3766346-05:00`), `-wal` `53,592` B, `-shm` `32,768` B.
- **All 3 real `.pagemaster` archives untouched:** `PG14838` (`11CF5773...`), `PG24160` (`801FD004...`), `PG76281` (`ACAD8DB5...`).
- **Real owner DB untouched:** `pagemaster.db` `40,960` B (`2026-12-24T19:03:27.6891145-05:00`), `-wal` `8,272` B, `-shm` `32,768` B.
- **Disk free:** **`18.48 GiB`**; no active compilers.

### Untested Limits & Next Step
- **Untested limits:** `pagemaster-bundle-hardened.exe` has not been launched or visually exercised inside WebView2 yet (native OS picker UX + thumbnail layout + duplicate checkbox UI); `PG24160` and `PG76281` fixtures remain separate hash-verified archives (not yet extracted for bundle tests); *Parade Banner* and *Long Wake* archives remain absent; live `review_artwork_physical_hardlink_rejected` remains `#[ignore]`d (though our new `handle_safe_guards_permit_and_bounds` physically executed and passed `hard_link` rejection on NTFS here).
- **Next step:** Independent audit of `1070A8BA...` + receipts, followed by approved live visual QA of `Launch-PageMaster-Bundle-Hardened.cmd` using real extracted bundles (`PG14838`, plus `PG24160`/`PG76281` when ready).

---

## Local Content Bundle Import Slice — Candidate `10221366...` (2026-12-25)

**Status:** Wired existing `studio::inspect_content_bundle` + atomic transactional `db::import_archive_book_with_sidecar` + accessible `ContentBundleModal` preview/confirm UI. Proven with red fail-first receipt + green targeted Rust (including real `PG14838-The-Tale-of-Peter-Rabbit.pagemaster` source-byte test) & frontend receipts. Distinct isolated candidate staged (**NOT launched**). **NOT beta-complete until live visual QA passes.**

### Changed Files
- `src-tauri/src/asset_library.rs` — Added `decode_thumbnail_png` reusing `decode_asset` (bounded `8192` px / `16 MP` / `128 MiB` alloc) to emit genuine `<= 240×240` PNG thumbnails + dimensions.
- `src-tauri/src/db.rs` — Added `ArchiveBundleSidecar` + `import_archive_book_with_sidecar` reusing existing single-transaction archive importer (writes `book_studio_config`, `page_scene_prompts`, and `page_narration_meta` inside the same `tx` with `cleanup_written` on any failure); `import_archive_book` delegates with `None`. Made `Database::lock` `pub(crate)` for rollback trigger test.
- `src-tauri/src/studio.rs` — Added `MAX_BUNDLE_BYTES` (`150 MiB`), `MAX_BUNDLE_STAGE_AGE_SECS` (`15 min`), `reject_traversal_and_reparse_chain` (`..` and ancestor reparse/junction check), `bundle_sha256`, `rights_status`, `rights_warning` (`is_publication_cleared` always `false`), genuine PNG cover/page thumbnail URIs + dimensions + `audio_sha256`, `stage_bundle`, `discard_staged_bundle`, and `commit_staged_bundle` (requires `confirmed == true`, profile match, TTL, hash match, single-use token, and full source drift re-inspection before calling `import_archive_book_with_sidecar`). Added fail-first + rollback + drift/replay/cross-profile + corrupt-media + real `PG14838` Peter Rabbit source-byte tests.
- `src-tauri/src/lib.rs` — Managed `BundleStagingStore`; added review-mode-gated commands `pick_and_inspect_content_bundle`, `commit_content_bundle` (checks `DirtyFlag`), and `discard_content_bundle`.
- `src/lib/types.ts`, `src/lib/api.ts`, `src/lib/api.test.ts` — Added `PlainManuscriptSplitMode`, `BundlePageSummary`, `BundleInspectionReport`, and 3 API wrappers + unit assertions.
- `src/lib/components/ContentBundleModal.svelte`, `src/lib/components/ContentBundleModal.test.ts`, `src/lib/components/Shelf.svelte`, `src/lib/components/ShelfShowcase.test.ts`, `src/app.css` — Added accessible read-only preview/confirmation modal (genuine `<img>` decoded thumbnails, rights/license notice, validation/duplicate blockers, explicit confirmation checkbox bound to `bundle_sha256`, discard on close/Esc, single-column under `40rem`).

### Standalone Raw Receipts (`%USERPROFILE%\Portfolio-QA\PageMaster-Bundle-Import-20261225\receipts\`)
- `01-fail-first-rust.log` (`4,056` B, SHA-256 `B4963117A87CE9600EA3049471F295EADC8994016942A129AAAFF7B6A7F81F2A`) — Red fail-first: `0 passed; 1 failed` (`EXIT_CODE=101`).
- `02-targeted-rust-pass.log` (`2,433` B, SHA-256 `3706B9BBC5A02CD89B0DDA0AD620375309A83705CD819F5F79262532A2838DB4`) — **`10 passed, 0 failed`** (`RUST_EXIT_CODE=0`), incl. real `PG14838` Peter Rabbit source-byte + thumbnail + atomic commit check.
- `03-targeted-frontend-pass.log` (`971` B, SHA-256 `6493FDABA3D0151F6276A684C387A83641F0BE8856A035C34EAF045C953B3C54`) — Vitest **`22 passed (22)`** + `svelte-check` **`0 errors, 0 warnings`** (`FE_EXIT_CODE=0`).
- `04-vite-build.log` (`901` B, SHA-256 `FCDBE56EDB5E046714005C2D8EA2CCBA1AA0D692E32906B6170CC2BB82067C24`) — `index-kuPOv3NL.js` (`769,531` B, SHA-256 `94615BB59D24DA731A524240F41E093B2B3A8F3656CD92C74AA9E351CE14A6E1`), `index-15SnSRwL.css` (`42,013` B, SHA-256 `E10972DEE8BCE990C64BC86954B67F831FFB841A3DE934CAD23CAA76D44F7D2C`).
- `05-cargo-build.log` (`2,290` B, SHA-256 `9025A053E5640C961B6815021170B0982A92DA97441A20F6E310BF5C2EAF9A95`) — `CARGO_BUILD_EXIT_CODE=0` (`48.71s`; compiler warnings reduced from 28 to 10).

### Staged Candidate & Integrity Verification
- **NEW Candidate (NOT launched):**
  - `%USERPROFILE%\Portfolio-QA\PageMaster-Bundle-Import-20261225\bin\pagemaster-bundle-import.exe` (`24,615,424` B) — SHA-256 **`102213667ABFF00AB22DCFA57DBBF75D5C53B947EC5F6C1575610492A18A945B`**
  - Embedded `dist/` verified: `index-kuPOv3NL.js = True`, `index-15SnSRwL.css = True`.
  - Pure no-bypass launcher: `Launch-PageMaster-Bundle-Import.cmd` (`1,652` B, SHA-256 `CE09AC1B4AC082DD8547FEDF231E438BDEAE59AF5173EB743BDE6FFEF93CCBD9`, `CERTUTIL_MATCH=True`, pins `10221366...` via `certutil`, `tasklist` duplicate guard, zero `-ExecutionPolicy Bypass`, zero `-ResetProfile`).
- **All 6 prior executables untouched:** `10B1`, `8CCD`, `FE8C`, `22E6`, `30CD`, `BEEC` (`BEEC4DEA71FE2D0CD05546B0A31962297FEAF4678A53812B7C357DE60B2EDCB8`).
- **`BEEC` profile untouched:** `pagemaster.db` `4,096` B (`2026-12-25T01:02:41.3766346-05:00`), `-wal` `53,592` B, `-shm` `32,768` B.
- **All 3 real `.pagemaster` source archives untouched:** `PG14838` (`11CF5773...`), `PG24160` (`801FD004...`), `PG76281` (`ACAD8DB5...`).
- **Real owner DB untouched:** `pagemaster.db` `40,960` B (`2026-12-24T19:03:27.6891145-05:00`), `-wal` `8,272` B, `-shm` `32,768` B.
- **Disk free:** **`18.67 GiB`**; no active compilers.

### Untested Limits & Next Step
- **Untested limits:** Native OS file/folder pickers and `ContentBundleModal` live rendering inside WebView2 have not been visually exercised yet; `pagemaster-bundle-import.exe` has not been launched; `PG24160` and `PG76281` were hash-verified read-only (only `PG14838` was extracted to a disposable bundle test); *Parade Banner* and *Long Wake* original archives remain absent (not fabricated); no external provider/paid call exists.
- **Next step:** Visually inspect `Launch-PageMaster-Bundle-Import.cmd` in a fresh disposable session with a real extracted bundle (or owner-supplied manifest/art/audio) to confirm native picker flow, decoded thumbnails, confirmation/cancel, and shelf-to-reader reopen fidelity.

---

## Review-Gate Slice — `30CD` P0/P1 Blocker Fixes & Corrected Candidate `BEEC4DEA...` (2026-12-25)

**Status:** All P0/P1 blockers from Codex's independent `30CD` review fixed with minimal root-cause patches, proven with red fail-first receipt + green targeted receipts, and staged as a separate isolated candidate **`BEEC4DEA...`** with a pure no-bypass `.cmd` launcher (**NOT launched** — held for Codex genuine 3-Gutenberg visual QA). **NOT beta-complete until live visual QA passes.**

### P0/P1 Fixes Implemented
- **P0 Atomic Narration CAS (`src-tauri/src/db.rs`, `src-tauri/src/lib.rs`):**
  - Replaced non-atomic `set_page_audio` + separate `record_page_narration_meta` in `generate_page_tts` with transactional `attach_page_audio_cas` (`store_page_audio_inner`).
  - Validates `book_id`, `page_id`, non-sample, `sha256(current_text) == expected_text_sha256`, `current_audio_file == expected_prior_audio`, and `UPDATE ... WHERE audio_file IS ?4` (`rows == 1`) inside ONE SQLite transaction alongside `page_narration_meta` upsert.
  - Added `DirtyFlag` checks both before synthesis and before commit; on any mismatch/error/rollback, preserves prior audio file + metadata untouched and removes ONLY the newly staged owned file.
- **P0 Explicit `"unverified"` Narration Freshness (`src-tauri/src/db.rs`, `src/lib/types.ts`, `src/lib/components/Storyboard.svelte`):**
  - Added `PageNarrationStatus.freshness` (`"none" | "current" | "stale" | "unverified"`).
  - Mismatched `page_narration_meta.audio_file != pages.audio_file` AND missing/legacy metadata rows now return `freshness: "unverified"`, `is_stale: false`, `source_kind: "unverified"`, `voice_name: ""`, `speech_rate: 0` (never masquerading as current or leaking prior provenance).
  - Updated `Storyboard.svelte` with a distinct `"Narration status is unverified"` alert separate from `"stale"`.
- **P1 Normal-Profile Sidecar Isolation (`src-tauri/src/db.rs`, `src-tauri/src/lib.rs`):**
  - Added `require_review_mode` gating `get_studio_config`, `save_studio_config`, `list_scene_prompts`, `save_scene_prompt`, `estimate_illustration_job`, and `list_narration_status` strictly to `layout.is_review_mode == true`.
  - Split `set_page_audio_in_mode` / `set_page_audio_bytes_in_mode`; normal-mode `set_page_audio` / `set_page_audio_bytes` / `remove_page_audio` touch ONLY `pages.audio_file` with zero sidecar table creation (`PRAGMA user_version = 4` unchanged).
- **P1 Rights & Estimate Honesty (`src-tauri/src/studio.rs`, `src-tauri/src/db.rs`, `src/lib/types.ts`, `src/lib/components/Storyboard.svelte`):**
  - Added `"unverified-private"` first in `RIGHTS_OPTIONS` and changed `default_rights()` + `studio_sidecar_schema` SQL default + bundle-inspector non-sample default + UI default from `"author-original"` to `"unverified-private"`.
  - Changed `AssetProvenance.rights_confirmed` default from `true` (`default_true`) to `false`.
  - Added `IllustrationEstimate.price_verified` (`false` for `FencedByokProviderAdapter`, with honest unverified rough-estimate / fenced-offline wording; `true` for `$0.00` offline `LocalDeterministicPreviewAdapter`).
- **P1 Backup Exclusion Disclosure (`src-tauri/src/backup.rs`, `src/lib/api.ts`, `src/lib/components/Storyboard.svelte`):**
  - Removed `"lossless"` claims from `backup.rs`, `api.ts`, and `Storyboard.svelte` Backup button `title`/toast; explicitly discloses `.pagemaster` v2 excludes studio settings, scene references, artwork catalog provenance, and narration revision metadata.
- **P1 Canonical Path Fail-Closed & Sibling Checks (`src-tauri/src/lib.rs`):**
  - Changed `canonical_deepest_existing` to `Result<PathBuf, String>` (fails closed on missing root or `canonicalize` error).
  - Both `validate_strict_review_dir` and `resolve_runtime_layout` fail closed on canonical protected-path checks and enforce pairwise canonical non-overlap across all 6 isolated directories before and after `create_dir_all`.
- **P1 Pure No-Bypass Launcher (`%USERPROFILE%\Portfolio-QA\PageMaster-Review-Gate-20261225\Launch-PageMaster-Review-Gate.cmd`):**
  - Zero `-ExecutionPolicy Bypass`, zero PowerShell policy change, zero `-ResetProfile` / recursive delete.
  - Pins exact `pagemaster-review-gate.exe` SHA-256 via native `certutil -hashfile` (exit 4 on mismatch) and guards duplicate process via native `tasklist` (exit 3 if already running).

### Standalone Raw Receipts (`%USERPROFILE%\Portfolio-QA\PageMaster-Review-Gate-20261225\receipts\`)
- `01-fail-first-rust.log` (`4,971` B, SHA-256 `B1416BD51B9F365C0922785B31779509D4D874418D27E1131711466FA9294F1C`) — red fail-first proof (`EXIT_CODE=101`, `0 passed; 2 failed`).
- `02-targeted-rust-pass.log` (`5,328` B, SHA-256 `C69FF6C70AC10F3B912412C2A5D51F3619DB4A78B7F3F60C93DBA543E9C54D15`) — **`18 passed, 0 failed`** (`RUST_EXIT_CODE=0`).
- `02b-audio-studio-config-pass.log` (`3,758` B, SHA-256 `195538B4D99633D925E3ECF0B27E56E5244116C3A1A12A627E4488B4452AE208`) — **`5 passed, 0 failed`** (`RUST2_EXIT_CODE=0`).
- `03-targeted-frontend-pass.log` (`847` B, SHA-256 `C546EFC722890BE24D400437E0959A921BC9E0677E8A86B42BBE4A7AA57C346E`) — Vitest **`28 passed (28)`** (`api.test.ts` 12 + `Storyboard.test.ts` 16) + `svelte-check` **`0 errors, 0 warnings`** (`FE_EXIT_CODE=0`).
- `04-vite-build.log` (`901` B, SHA-256 `C5D1C24E5D44AE777EB2CA0766F4A52D5451BED258D9377BA8556DF7583B1279`) — `index-CM2-107T.js` (`760,000` B, SHA-256 `6E4B5F3BF93EDB2F4BBBFEF8BFEA255A99E94DE241E6CCC00DC573395F5857C4`), `index-CSQXswqU.css` (`39,775` B, SHA-256 `986E62F76D7E24C06C6481C2A609DD2FBA3F451EBD7D0AA96C428678DF03EE0E`).
- `05-cargo-build.log` (`5,809` B, SHA-256 `135CBBDF2295CDEB7597A24E0256EF671CBC2BEB0F078AE6A3F29B81C60EDE57`) — `CARGO_BUILD_EXIT_CODE=0` (`49.48s`).

### Staged Review-Gate Candidate & Integrity Verification
- **NEW Candidate (NOT launched):**
  - `%USERPROFILE%\Portfolio-QA\PageMaster-Review-Gate-20261225\bin\pagemaster-review-gate.exe` (`24,161,792` B)
  - SHA-256: **`BEEC4DEA71FE2D0CD05546B0A31962297FEAF4678A53812B7C357DE60B2EDCB8`**
  - Embedded `dist/` verified: `index-CM2-107T.js = True`, `index-CSQXswqU.css = True`.
  - Pure no-bypass launcher: `%USERPROFILE%\Portfolio-QA\PageMaster-Review-Gate-20261225\Launch-PageMaster-Review-Gate.cmd` (`1,642` B, SHA-256 `F54261DB2857497CA324291DFD16B990E43E4C2CA2C5B9740042733082A35183`, `CERTUTIL_MATCH=True`).
- **All 5 prior executables untouched:**
  - `stable-10B1` (`14,311,424` B): `10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`
  - `preiso-8CCD` (`22,523,904` B): `8CCD811423DEDB745ABA5FB49991389B10900EF4EFAB55001BDD233B3046C6B8`
  - `live-FE8C` (`22,577,664` B): `FE8C7DE4A63B01226B5B622D91956F960146B4612A918BE38F6CE6CD93E7DF83`
  - `scene-22E6` (`23,783,424` B): `22E6C9CD83FA34A88EE1251B6D04A85533E0277CB8CA3306DE16C7439067D26D`
  - `unified-30CD` (`24,147,968` B): `30CD659EE721A80088D281420EADEE3418677B3CECF4D915A523CBA206E3AD7A`
- **Real owner DB untouched:** `pagemaster.db` `40,960` B (`2026-12-24T19:03:27.6891145-05:00`), `-wal` `8,272` B (`2026-12-24T19:09:02.3038517-05:00`), `-shm` `32,768` B (`2026-12-24T19:09:02.3033452-05:00`).
- **Disk free:** **`18.40 GiB`** (no active compilers).

### Untested Limits & Next Step
- **Untested limits:** `generate_page_tts` was NOT invoked end-to-end with Windows SAPI speech synthesis (tests use synthetic WAV bytes/doubles only per policy); `pagemaster-review-gate.exe` has NOT been launched or visually exercised; `review_artwork_physical_hardlink_rejected` remains sandbox-ignored; sidecar backup/restore is disclosed as excluded (not yet versioned).
- **Next step:** Codex drives live visual QA on **`PageMaster-Review-Gate-20261225\Launch-PageMaster-Review-Gate.cmd`** using the 3 lawful public-domain Gutenberg books with real original artwork, verifying shelf/reader/alt-caption separation, unverified/stale narration UI, backup exclusion disclosure, and PDF/EPUB export readback before wiring `studio::inspect_content_bundle` guided import UI.

---

## Midnight Unified Slice — `22E6` Reconciliation + Studio Config / Narration Staleness / Canonical Path Guard (2026-12-25)

**Status:** Source reconciled, focused frontend & Rust tests green, new isolated unified review candidate built and staged (NOT launched — window focus preserved for Codex/Muse coordination). **NOT beta-complete until live visual QA passes.**

### Changed / Reconciled Files
- **Reconciled from verified `22E6` build (`PageMaster-Scene-Combined-Build-20261225`, 18/18 SHA-256 verified):**
  - *New:* `src-tauri/src/asset_library.rs`, `src/lib/referenceRoles.ts`, `src/lib/referenceRoles.test.ts`, `src/lib/components/ArtworkLibrary.svelte`, `src/lib/components/ArtworkLibrary.reference.test.ts`
  - *Additive-superset:* `src/app.css`, `src/App.svelte`, `src/lib/manuscript.ts`, `src/lib/manuscript.test.ts`, `src/lib/components/BookCard.svelte`, `src/lib/components/GuidedIntakeModal.svelte`, `src/lib/components/Shelf.svelte`, `src/lib/components/Shelf3D.svelte`, `src/lib/components/ShelfShowcase.test.ts`, `src/lib/components/SpineShelf.svelte`, `src-tauri/src/db.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/studio.rs`
  - Verified Turn 45 `.art-meta-fields` overlap fix remained intact in both `src/app.css` and `Storyboard.svelte`.
- **New unified vertical slice edits (zero breaking schema bump; `CURRENT_SCHEMA_VERSION = 4` unchanged):**
  - `src-tauri/src/db.rs`: Lazy sidecar tables `book_studio_config`, `page_scene_prompts` (typed `cover:` / `page:<id>` keys + delete trigger), and `page_narration_meta` (text SHA-256 revision linkage + delete trigger). Added `get_studio_config`, `save_studio_config`, `list_scene_prompts`, `save_scene_prompt`, `record_page_narration_meta`, `list_page_narration_status` (marking `is_stale = true` when text changes after audio attach; survives `move_page` via stable `page_uuid`). Updated `set_page_audio` (`"imported"`), `set_page_audio_bytes` (`"recorded"`), and `remove_page_audio`. Added 2 Rust tests.
  - `src-tauri/src/lib.rs`: Added `strip_windows_verbatim` + `canonical_deepest_existing` (resolving Windows 8.3 short names, subst drives, and mount aliases via `std::fs::canonicalize` before & after `create_dir_all`). Updated `generate_page_tts` to record `"windows-offline-tts"` metadata (`voice_name`, `speech_rate`). Registered 6 new Tauri commands: `get_studio_config`, `save_studio_config`, `list_scene_prompts`, `save_scene_prompt`, `estimate_illustration_job`, `list_narration_status`. Added `canonical_deepest_existing_resolves_existing_ancestor_cleanly` test.
  - `src-tauri/src/export_pdf.rs`: Added non-blocking `static_pdf_audio_note` preflight warning disclosing visual-only PDF export when pages carry narration audio. Added `preflight_discloses_static_pdf_when_book_has_narration_audio` test.
  - `src/lib/types.ts`, `src/lib/api.ts`, `src/lib/components/Storyboard.svelte`, `src/lib/components/FlatReader.svelte`, `src/app.css`, `src/lib/api.test.ts`, `src/lib/components/Storyboard.test.ts`: Wired collapsible **Art Direction & Provider Settings** panel (default OFF, saves config + per-page visual scene note + transparent usage estimate; zero fake generation), **Speech speed** selector (`-2`..`+2`), narrated count + **stale narration warning**, explicit static PDF/EPUB audio disclosure, read-only attached **Scene References** strip, missing-voice fallback hint, and `FlatReader` per-page missing narration status line. Added 3 Storyboard tests (separate alt/caption fields across 3 layouts, stale narration + speed rate, provider config/note/estimate) + typed API wrapper tests.

### Exact Test & Build Results (2026-12-25)
- `npx vitest run src/lib/a11y-css.test.ts src/lib/manuscript.test.ts src/lib/referenceRoles.test.ts src/lib/components/ArtworkLibrary.reference.test.ts src/lib/components/ShelfShowcase.test.ts src/lib/api.test.ts src/lib/components/Storyboard.test.ts`: **54/55 passed** (1 async `studioBusy` button wait in new Storyboard test fixed → re-run passed **`1/1`** → **7/7 files, 55/55 unique tests green**).
- `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
- `cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib -j 2`:
  - `-- review_profile_tests review_artwork review_scene studio_config narration_meta studio::tests static_pdf_audio_note asset_library::tests`: **22 passed, 0 failed, 1 ignored** (`review_artwork_physical_hardlink_rejected`, sandbox denies NTFS hardlink creation).
  - `-- scene_reference static_pdf_audio_note`: **3 passed, 0 failed** (typed cover/page collision, save/reopen/replace/remove, foreign/stale/deleted refusal).
  - `-- preflight_discloses_static_pdf`: **1 passed, 0 failed**.
  - Total targeted Rust executed: **26 passed, 0 failed, 1 ignored** (72 total tests compiled in `pagemaster_lib`).
- `npm run build` (`vite v6.4.6`): **exit 0 (`4.36s`)**, `147` modules (`dist/assets/index-DL18pegw.js` `759,406` B, `dist/assets/index-CSQXswqU.css` `39,775` B).
- `cargo build --manifest-path src-tauri/Cargo.toml --offline --locked --bin pagemaster -j 2`: **exit 0 (`1m 00s`)**; `28` warnings from staged-only unwired helpers in `studio.rs` (bundle importer / provider `generate`) and test-only `export_pdf::build_pdf` (honestly left unused until wired).

### Staged Unified Candidate & Preserved Baselines (Verified 2026-12-25)
- **NEW Unified Review Candidate (NOT launched):**
  - Binary: `%USERPROFILE%\Portfolio-QA\PageMaster-Unified-Review-20261225\bin\pagemaster-unified-review.exe` (`24,147,968` B, LWT `2026-12-25T00:10:29.7997875-05:00`)
  - SHA-256: **`30CD659EE721A80088D281420EADEE3418677B3CECF4D915A523CBA206E3AD7A`**
  - Embedded `dist/` confirmed inside binary: `index-DL18pegw.js` = `True`, `index-CSQXswqU.css` = `True`.
  - No-reset launchers (zero `-ResetProfile` / zero recursive delete):
    - `Launch-PageMaster-Unified-Review.ps1` — SHA-256 **`75DA7DA3C70E8F498184273F41EA29511B814D42C4C7B116367F5717955DC5F0`**
    - `Launch-PageMaster-Unified-Review.cmd` — SHA-256 **`530022C84AB632277DC87253DC7DFCCA356FFAC62EC5E4F5B2E170025DEC82A7`**
- **All 4 prior executables verified untouched:**
  - Release baseline (`src-tauri\target\release\pagemaster.exe`): `10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329` (`MATCH=True`)
  - Pre-isolation debug (`pagemaster-8ccd8114.exe`): `8CCD811423DEDB745ABA5FB49991389B10900EF4EFAB55001BDD233B3046C6B8` (`MATCH=True`)
  - Live QA (`FE8C7DE4...` in `PageMaster-Live-Review-20261224`): `FE8C7DE4A63B01226B5B622D91956F960146B4612A918BE38F6CE6CD93E7DF83` (`MATCH=True`)
  - Combined Scene (`22E6C9CD...` in `PageMaster-Scene-Combined-Review-20261225`): `22E6C9CD83FA34A88EE1251B6D04A85533E0277CB8CA3306DE16C7439067D26D` (`MATCH=True`)
- **Real user DB untouched (`%APPDATA%\com.pagemaster.studio\pagemaster.db`):** `40,960` B (LWT `2026-12-24T19:03:27.6891145-05:00`), `-wal` `8,272` B (LWT `2026-12-24T19:09:02.3038517-05:00`).
- **Disk & Compilers:** `ACTIVE_COMPILERS=0` · `C:` free **`19,986,210,816` B (`18.61 GiB`)**.

### Remaining Live Acceptance Gates & Next Plan
1. **Live visual acceptance on `30CD659E...`** (coordinated by Codex; do not steal focus from any active session): import the 3 lawful public-domain Gutenberg native books (`Peter Rabbit`, `Basket of Flowers`, `Wanderer in Africa`) into the fresh `PageMaster-Unified-Review-20261225` profile, verify alt/caption separation at `1100×620`, Artwork Library & typed scene references, Art Direction & Provider settings panel, narration speed + stale warning + static PDF warning, and PDF/EPUB/backup round-trip.
2. **Next source slice:** Wire `studio::inspect_content_bundle` (manifest + numbered media bundle preview/commit UI with unique SHA-256 checks and explicit missing-asset inventory) and per-job preview/consent/accept flow for the optional illustration provider (waiting on owner decision for any external cloud image endpoint/API key).
3. **External owner gates:** Original *Parade Banner* (40 PNGs + cover) and *Long Wake* archives require owner attachments; physical NTFS hardlink test remains sandbox-ignored on this PC.

---

## Independent Review & Live State Audit (2026-12-24)

**Verdict: NOT ready for private beta or partner demo (e.g., Troy).**

### Workspace / Git / Binary Reconciliation (Critical Drift)

- **Checked-out `HEAD`:** `feat/greatbooks-reader` (`0c83d09`, `2026-12-23 22:29:09 -0500`) — stacked on `fix/shelf-flip-reader` (`f6c77d6`, `2026-12-22 23:20:12 -0500`) stacked on `pagemaster/release1` (`7fd9dab`, `2026-12-22 20:59:29 -0500`). Branch was not switched during this review.
- **Built binary on disk (`src-tauri\target\release\pagemaster.exe`):** `14,311,424` B, LastWriteTime `2026-12-22 23:52:44`, SHA-256 `10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`. **Matches `fix/shelf-flip-reader` (`f6c77d6`)**, NOT `7fd9dab` (2.0-C, recorded as `14,309,888` B / `628FC878...`) and NOT checked-out `HEAD` (`0c83d09`).
- **Live SQLite DB (`%APPDATA%\com.pagemaster.studio\pagemaster.db`, `PRAGMA user_version = 3`):** 4 books (`test` by `nate`, `square-8x8`, 12/12, `#8c3f1d`; `Muse QA` by `muse`, `portrait-8.5x11`, 0/8, `#8c3f1d`; `Muse QA` by `muse`, `portrait-8.5x11`, 1/9, `#8c3f1d`; `V16 QA` by `muse`, `portrait-8.5x11`, 0/8, `#6b5825`). **0 cover images, 0 page images, 0 audio files, 0 sample books** (`is_sample=0` on all 4).
- **Stale docs flagged:**
  - `CURRENT_HANDOFF.md` previously reported checked-out branch `pagemaster/release1`, old exe hash `628FC878...`, overstated 3D reader smoothness (calling rigid flat rotation "flips smoothly"), and left historical "Remaining" bullets listing "Three.js 3D shelf" and "legacy BB icon".
  - `README.md` lines 29–34 (`## Deferred (Future Milestones)`) still lists "Three.js 3D WebGL shelf (Milestone 2)" and "Script import and audio narration" despite both being listed in `## Features`.

### Fresh Test Counts (Verified 2026-12-24 on `HEAD` `0c83d09`; `git diff --stat 7fd9dab..HEAD -- src-tauri/` is empty)

- `npm test` (`vitest run`): **16/16 test files passed, 85/85 tests passed, 0 failed** (`48.40s`). *(Quarantine note: branch was not switched; `7fd9dab` itself recorded 11 files / 56 tests historically, not re-run via checkout.)*
- `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
- `cargo test --manifest-path src-tauri/Cargo.toml --offline`: **29 passed, 0 failed, 0 ignored** (`pagemaster_lib`, `5.84s`); `0` tests in `main.rs`; `0` doc-tests. Rust source is identical to `7fd9dab`.

### Live Verification Verdicts (Findings 1–9)

Distinguishes `7fd9dab` 2.0-C evidence (`.qa/v20c_lib.png`, `.qa/v20c_shelf3d.png`, `.qa/v20c_reader3d.png`, `.qa/v20c_reader3d_p1.png`) from live `pagemaster.exe` (`f6c77d6` build) screenshots (`review_01_bookshelf.png`–`review_11_new_book.png`, captured `2026-12-24` at `1672×986` physical / `1100×620` logical @ 150% DPI, saved in artifact scratch dir):

1. **No artwork / hidden add-image / no illustrated sample:** **CONFIRMED.** 0 cover images, 0 page images, 0 sample books in DB; no Library/Reader hint that artwork exists. *Nuance:* `V16 QA` is now `#6b5825` warm ochre in the live DB (`review_01_bookshelf.png`), while all 4 books appeared `#8c3f1d` brown in `.qa/v20c_lib.png` (`7fd9dab`).
2. **Missing illustrated sample book:** **CONFIRMED.** `db.rs` only seeds text-only `Bramble the Brave Bunny` once, and it is absent/deleted in the live DB.
3. **3D Shelf:** **PARTIALLY CONFIRMED.** Flat slab/void/no side panels/no back/no shadow (`shadowMap` never enabled) and tiny/blurry `256×768` spines are confirmed in both `7fd9dab` and `f6c77d6`. Selected book blocking neighbor is confirmed in `7fd9dab` (`.qa/v20c_shelf3d.png`), fixed in `f6c77d6` (`review_03_shelf3d_idle.png`, `review_05_shelf3d_clicked.png`). **REFUTED:** mouse wheel over 3D canvas does NOT hijack page scroll (`review_04_shelf3d_after_wheel.png` scrolled cleanly; no `wheel` listener or `OrbitControls`). Clicking a 3D book works in `f6c77d6` (`review_05_shelf3d_clicked.png`); in `7fd9dab`, book 0 was pre-selected and blocked book 1 so clicking appeared broken.
4. **3D Page-Flip:** **CONFIRMED (with `f6c77d6` delta noted).** Blank left page on Cover confirmed. Off-screen nav, no click-to-turn listener, and no hint confirmed in `7fd9dab` (`.qa/v20c_reader3d.png`). In `f6c77d6`, click-to-turn works (`review_08_reader3d_after_click.png`) and `.reader-nav` moved above — **but** moving nav above pushed the bottom ~35% of the 3D book, page number, and turn hint below the fold! Duplicate `Flat Reader` button confirmed in `7fd9dab`, `f6c77d6` (`review_07_reader3d_cover.png`), AND `0c83d09` (renamed `Quiet Page` in `Reader.svelte` / `Reader3D.svelte`). Title/author repeat twice across 4 stacked chrome rows consuming >55% of viewport before the book starts.
5. **Grid & Cover preview aspect distortion:** **CONFIRMED.** `.book-card-cover` (`height: 9.5rem`, `object-fit: cover`, `review_02_grid.png`) and `.cover-preview-card` (`height: 12.5rem`, `object-fit: cover`, `review_10_cover_settings.png`) render wide landscape rectangles regardless of `square-8x8`, `portrait-8.5x11`, or `trade-6x9`.
6. **Inconsistent status labels:** **CONFIRMED.** Same book shows `Complete` in Grid (`BookCard.svelte:58`, `review_02_grid.png`) vs `Ready to export` in Bookshelf (`SpineShelf.svelte:114`, `review_01_bookshelf.png`) and `Shelf3D.svelte:543`.
7. **QA junk books & no visible Delete/hide:** **CONFIRMED.** 3 QA books (`Muse QA` ×2, `V16 QA`) sit beside `test` with no hide/archive feature. Delete buttons exist in code, **but** sit below the fold at default `1100×620` window height in Bookshelf (`y=1016` vs `986` window), 3D Shelf, and Grid (`review_01`, `review_02`, `review_05`).
8. **Focus outline stuck on "Your Library":** **CONFIRMED.** Blue `:focus-visible` box around `<h2>Your Library</h2>` on initial load in both `7fd9dab` (`.qa/v20c_lib.png`) and `f6c77d6` (`review_01_bookshelf.png`; `Shelf.svelte:36` `headingEl?.focus()` + `src/app.css:49`).
9. **Builder, Cover & Settings, Create New Book are the strong screens:** **AGREED** (`review_09_builder.png`, `review_10_cover_settings.png`, `review_11_new_book.png`), noting vertical fold caveats on Builder (`Save page`, narration bar, dock below fold) and Cover & Settings (landscape cover preview + `Save settings` below modal scroll fold).

### 3D Flip Root-Cause Summary & Artwork End-to-End Gaps

- **3D Flip root causes (`Reader3D.svelte`):** Rigid `1×1` `PlaneGeometry(2.2, 2.75)` (zero page curl/bend/spine arch); coplanar `leafFront` / `leafBack` at `z = 0` (z-fighting + horizontally mirrored `BackSide` UVs); unbounded `texCache` pushing new `640×800` `CanvasTexture`s on every flip without disposing until unmount; continuous 60fps idle `requestAnimationFrame` loop; fixed 4:5 page aspect ignoring trims, `side-by-side` / `full-bleed` layouts, and bold/italic formatting.
- **Artwork end-to-end gaps:** Landscape crop in Grid (`.book-card-cover`) and Cover & Settings (`.cover-preview-card`); hardcoded `512×680` portrait cover with dark bottom overlay bar in `Shelf3D`; hardcoded `640×800` `art-top` box ignoring layouts & rich text in `Reader3D`; `feat/greatbooks-reader` (`0c83d09`) regresses `full-bleed` in `FlatReader` (`src/app.css:2113-2126`, overriding `position: absolute` with `position: static; max-height: 16rem`); `export_pdf.rs` uses fixed `contain` cover sizing and omits PDF/UA alt-text tags; `export_epub.rs` uses `height: 18rem` for `.fit-cover`.

### Build & Disk Gate + `feat/greatbooks-reader` (`0c83d09`) Audit

- **Heavy build gate (PAUSED):** `C:` free space measured **`18.54 GiB`** (`< 20 GiB` threshold; 0 active `cargo`/`rustc` builds). Heavy release compilation (`cargo build --release`) is paused until `C:` exceeds `20 GiB`.
- **Unbuilt `HEAD` (`0c83d09`):** `pagemaster.exe` on disk (`14,311,424` B, `f6c77d6`) does NOT yet include `0c83d09` ("Quiet Page" margin ink, `localStorage` study notes, `A-`/`A+` + desk themes, tap-a-word `speechSynthesis`, page markers). Live WebView2 behavior and restart persistence of `0c83d09` remain **unverified** until rebuilt and visually QA'd (e.g., via Muse desktop).
- **Code-verified `0c83d09` defects:**
  - `src/app.css:2113-2126`: `.quiet-sheet.reader-layout-full-bleed.has-art .reader-art` overrides `position: absolute` with `position: static; max-height: 16rem`, regressing `full-bleed` spreads in `FlatReader`.
  - `src/lib/ink.ts` & `src/lib/components/FlatReader.svelte`: margin ink (`pagemaster.ink.v1.*`) and private study notes (`pagemaster.notes.v1.*`) persist in `localStorage` only — not in SQLite (`pagemaster.db`) and not in `.pagemaster` backups.
  - Duplicate `"Quiet Page"` button remains across `Reader.svelte` and `Reader3D.svelte`; `.quiet-tools` + `.quiet-voice-hint` add extra chrome rows above the page at `1100×620`.

### Content Handoff & Illustrated Sample Gates (`Pagemaster-Content-Handoff-20261222`)

- Audited `ANTIGRAVITY-HANDOFF.txt`, `catalog-status.json` (34 titles across 6 series), `tools/README.md`, `ParadeBanner/page-manifest.json` (40 exact sequential pages, audience `7–9`, `status: "private test content; not verified human-authored or cleared for public sale"`), and `GardenArkStarryNight/book-backup.json` (24 pages, `age_band: "4-7"` vs `4–6` catalog / `5–8` manuscript, `author: "To be decided"`).
- **Verified blockers (no fabrication, no fake import):**
  - **0 PNG bytes locally** for Parade Banner (40 original page PNGs in 4 `libfile_*` archives + standalone approved cover remain untransferred in private Library) and **0 PNGs** for Garden, Ark, and Starry Night. No real archive has been assembled or imported.
  - **Exact age-band incompatibility:** App validation (`src-tauri/src/models.rs:9`, `src/lib/types.ts:141`) accepts only `["0-3", "4-7", "8-12"]`, rejecting catalog bands `4-6`, `7-9` (*Parade Banner*), `10-13`, `14-18`, `Adult`, and `College`. SQLite (`src-tauri/src/db.rs:1645`) defines `age_band TEXT NOT NULL` with **no `CHECK` constraint**, so extending `AGE_BANDS` + adding an `ageBandLabel()` helper (avoiding `"Ages Adult"`) requires **zero DB schema migration**.
  - **Rights/authorship gate:** *Parade Banner* manifest explicitly marks itself `"private test content; not verified human-authored or cleared for public sale"`; any bundled/private-beta illustrated sample requires explicit author/rights clearance and authorized original unique PNGs + standalone cover.

### Binding Product Acceptance Scenario — Personal Gift Book (2026-12-24)

- **Target creator:** Non-technical parent or grandparent writing an original story (e.g., Christian children's gift book) with their own original artwork. AI never authors/rewords story text; optional captions/read-aloud only from author-approved material.
- **Priority rule:** **Simple guided creation takes precedence over additional 3D polish** (3D shelf/flip work is frozen/deferred behind an opt-in secondary view until the gift-book creation-to-print workflow passes end-to-end).
- **Code-verified critical gaps against the 10-step gift-book workflow:**
  - **Manuscript import / paste-and-split:** Missing (currently page-by-page typing only).
  - **Bulk art import & page assignment:** Missing (currently one-by-one file pick inside Builder).
  - **Drag-and-drop page reorder:** Missing (currently `Move ←` / `Move →` buttons below fold in `Storyboard.svelte`).
  - **Age / trim / accessible templates:** `AGE_BANDS` locked to `["0-3", "4-7", "8-12"]` (`models.rs:9`, `types.ts:141`); covers ignore trim aspect ratio; `0c83d09` regressed `full-bleed` (`src/app.css:2113-2126`).
  - **Dedication & Credits:** Missing from `Book` model (`models.rs:28-40`), SQLite, Reader, PDF, and EPUB.
  - **Print-ready PDF / crop / bleed / preflight checks:** Critical catches in `src-tauri/src/export_pdf.rs`: (a) `compress_rgb()` (`export_pdf.rs:246`, plus line `327`) caps images at `max_dim = 1200` (~150 DPI on 8×8, ~109 DPI on 8.5×11 — below 300 DPI print standard), (b) no optional `0.125 in` (`9 pt`) print bleed (`BleedBox`/`TrimBox`), (c) `draw_blocks()` (`export_pdf.rs:220,230`) silently truncates overflowing text (`if y < min_y { return; }`) with no warning, (d) no focal-point crop control (center-crop only) and no pre-export preflight check (low DPI, empty pages, overflow, safe-margin warning).
  - **Optional visible captions:** Overloaded with `image_alt` (`FlatReader` in `0c83d09` renders `image_alt` as `<figcaption>`, while PDF/EPUB do not render visible captions separately).

### Completed Review-Only Checkpoints (2026-12-24, uncommitted on `feat/greatbooks-reader`)

- **Gate status (updated 2026-12-24):** Disk space dipped as low as `13–14.67 GiB` (`< 20 GiB` gate). **NO `cargo`, `rustc`, `MSBuild`, `npm run build`, package installs, Muse CLI runs, or cache cleanup were executed in the Slice 3-safety + Slice 4 source-only pass.** Existing verified binary `src-tauri\target\release\pagemaster.exe` (`14,311,424` B, `f6c77d6`, SHA-256 `10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`) and `%APPDATA%\com.pagemaster.studio\pagemaster.db` remain untouched.
- **Slice 1 — Exact Age-Band & Trim Metadata (EXECUTED GREEN prior pass):**
  - *Changed files:* `src-tauri/src/models.rs`, `src-tauri/src/export_pdf.rs`, `src-tauri/src/export_epub.rs`, `src-tauri/src/backup.rs`, `src-tauri/src/publication.rs`, `src/lib/types.ts`, `src/lib/validation.ts`, `src/lib/validation.test.ts`, `NewBookForm.svelte`, `Storyboard.svelte`, `BookCard.svelte`, `SpineShelf.svelte`, `Shelf3D.svelte`, `FlatReader.svelte`, `Reader3D.svelte`.
  - *Behavior (wording corrected):* Extended `AGE_BANDS` to `["0-3", "4-6", "4-7", "7-9", "8-12", "10-13", "14-18", "Adult", "College"]`. **Exact ASCII `"7-9"` is accepted natively**, while **Unicode en-dash `"7–9"` (U+2013)** and other unapproved strings are rejected intentionally (zero silent remapping, zero DB migration). Added `age_band_label()` / `ageBandLabel()` (renders `"Ages 7-9"`, `"Adult"`, `"College"`, never `"Ages Adult"`) across UI, PDF, and EPUB, plus `trimAspectRatio()`.
- **Slice 2 — Trim-Accurate Covers, `full-bleed` Fix, Library/Reader UX & Opt-In 3D (EXECUTED GREEN prior pass):**
  - *Changed files:* `src/app.css`, `BookCard.svelte`, `SpineShelf.svelte`, `Shelf3D.svelte`, `Storyboard.svelte`, `Shelf.svelte`, `Reader.svelte`, `Reader3D.svelte`, `src/lib/a11y-css.test.ts`, `src/lib/components/ShelfShowcase.test.ts`, `src/lib/components/Three3D.test.ts`.
  - *Behavior (wording corrected):* Trim-accurate `--trim-aspect` covers with sticky `.cover-modal-footer`; restored `full-bleed` edge-to-edge art in `FlatReader`; unified `"Complete"` badge; suppressed stuck heading focus ring (`h2[tabindex="-1"]:focus { outline: none; }`) while preserving `:focus-visible`; tightened Library/Reader spacing; added **reversible local filter hiding only synthetic QA-like titles** (`author === "muse"` matching `Muse QA` / `V<n> QA`, `pagemaster.hideQaBooks.v1`, zero DB deletions); removed duplicate `"Quiet Page"` button in `Reader3D.svelte` and marked 3D views as opt-in previews (not removed).
- **Slice 3 — Guided Manuscript & Art Intake + Narrow Safety Review Fixes (FRONTEND GREEN; RUST ATOMIC APPLY AUTHORED ONLY):**
  - *Skills verified & loaded:* `ponytail` (`full`) and `team`. Antigravity remained sole app writer; **independent source review interrupted earlier by Windows sharing violations — NOT claimed complete**; no further Muse runs executed.
  - *Added safety fixes:*
    - `src/lib/manuscript.ts`: added `MAX_PAGE_TEXT_BYTES = 32 * 1024` UTF-8 byte cap check via `TextEncoder` (mirroring `db.rs`).
    - `src-tauri/src/db.rs` & `lib.rs` & `api.ts`: added transactional all-or-nothing `apply_manuscript_pages` (validates every page for blank, 32 KiB UTF-8 byte cap, markup, and `<= 64` pages BEFORE mutating SQLite; rejects read-only sample; preserves existing page UUIDs/art/audio/layout).
    - `src-tauri/src/lib.rs`: scoped `ArtTray` entries by `book_id` (`ArtTrayEntry`), rejected cross-book token use, replaced silent `map.clear()` on overflow with an explicit error, and added `clear_art_tray(id)` invoked on modal close/unmount.
    - `GuidedIntakeModal.svelte`: switched from sequential `addPage`/`savePage` calls to single atomic `applyManuscriptPages`; added explicit confirmation before replacing existing cover/page images (both per-item `"Confirm replace"` and batch `"Replace existing artwork on N page(s)"` checkbox). Keyboard `Move ←`/`Move →` controls preserved alongside drag-and-drop.
- **Slice 4 — Optional Dedication/Credits/Caption + Durable Private Reader Ink/Notes (SOURCE ONLY; `PRAGMA user_version = 4`) + Migration Safety Fix (2026-12-24):**
  - *Changed files:* `src-tauri/src/models.rs`, `src-tauri/src/db.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/backup.rs`, `src-tauri/src/publication.rs`, `src-tauri/src/export_epub.rs`, `src-tauri/src/export_pdf.rs`, `src/lib/types.ts`, `src/lib/validation.ts`, `src/lib/api.ts`, `src/lib/publication.ts`, `src/lib/components/Storyboard.svelte`, `src/lib/components/FlatReader.svelte`, plus test files (`validation.test.ts`, `manuscript.test.ts`, `publication.test.ts`, `api.test.ts`, `Storyboard.test.ts`, `FlatReader.test.ts`, `ShelfShowcase.test.ts`, `Three3D.test.ts`).
  - *Behavior:*
    - Added optional plain-text `dedication` (`<= 400` chars) and `credits` (`<= 600` chars) on `Book`, and optional visible `caption` (`<= 240` chars, **strictly separate from `image_alt`**) on `Page`. Author `pages.text` untouched.
    - Added separate SQLite table `reader_page_state (book_id, page_key, note_text, ink_json, updated_at)` (`PRAGMA user_version = 4` forward migration via idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE` — **never auto-migrates or touches the real `%APPDATA%` DB in tests**). `FlatReader` reads SQLite first and falls back non-destructively to legacy `localStorage` so no existing notes/ink are lost; debounced `250ms` save + immediate flush on page turn/unmount.
    - **Forward-version guard, transactional migration & stale test fixes (`src-tauri/src/db.rs`):** Added `pub const CURRENT_SCHEMA_VERSION: i64 = 4;`. `migrate(conn: &mut Connection)` now reads `PRAGMA user_version` first and returns an error refusing to open/downgrade any DB with `user_version > 4` before running any DDL. Wrapped table creation, column additions, and `PRAGMA user_version = 4` in a SQLite transaction so partial migration failures roll back cleanly. Fixed the 3 stale migration assertions (`migrates_legacy_pages_table_without_losing_books`, `migrates_v1_schema_to_v2_with_default_image_fit`, `migrates_v2_schema_to_v3_and_validates_page_audio`) to assert `CURRENT_SCHEMA_VERSION` (`4`) while preserving all data-retention assertions (plus checking empty `dedication`/`credits`/`caption` defaults on legacy migration). Authored `rejects_future_schema_version_without_downgrading`.
    - **Old-to-new archive compatibility (NOT reverse compatibility):** Older v2 `.pagemaster` archives and legacy v1 `.json` publications lacking `dedication`/`credits`/`caption`/`reader_state` import cleanly into v4 with empty defaults. New v2 archives serialize optional `reader_state` (remapping `page_key` on UUID collision) while **PDF and EPUB export author metadata only (`dedication`, `credits`, visible `caption`) and NEVER include private reader notes/ink**.
- **Slice 5 — Print-Ready PDF & Preflight (SOURCE ONLY, 2026-12-24):**
  - *Changed files:* `src-tauri/src/export_pdf.rs`, `src-tauri/src/lib.rs`, `src/lib/types.ts`, `src/lib/api.ts`, `src/lib/components/Storyboard.svelte`, `src/app.css`, `src/lib/api.test.ts`, `src/lib/components/Storyboard.test.ts`.
  - *Behavior:*
    - **Zero silent text truncation:** Replaced silent `if y < min_y { return; }` / `break` truncation across Cover, Dedication, Credits, `art-top` caption, and all 4 story page layouts with `count_blocks_overflow` / `check_lines_overflow` and `draw_blocks(...) -> Result<(), usize>`. `preflight_pdf` and `build_pdf_with_options` reject overflowing pages with actionable messages naming the exact section/page.
    - **Physical-trim effective DPI & 1200 px cap removed:** Replaced hardcoded `max_dim = 1200_u32` with `target_pixels_for_box(draw_w_pt, draw_h_pt)` targeting `300 DPI` (memory-bounded at `MAX_PRINT_PIXEL_EDGE = 4200`, never upsampling low-res images). Added header-only `image::ImageReader` dimension check and shared `crop_rect_for_fit` / `placed_box_and_dpi` helpers computing `effective_dpi` from **actual cropped pixels ÷ placed physical inches** (`low_dpi` warning `< 300`, `very_low_dpi` warning `< 150`).
    - **Print-safe margins & optional `0.125 in` (`9.0 pt`) bleed:** Added `PdfExportOptions { include_bleed: bool }` (`save_pdf_to_path_with_options` / `build_pdf_with_options`; `build_pdf` kept as default `false` wrapper). Emits `/MediaBox`, plus `/BleedBox` and `/TrimBox [9 9 9+trim_w 9+trim_h]` when bleed is enabled; extends backgrounds & `full-bleed` artwork across `MediaBox` while shifting text & footer coordinates inside safe margins (`0.75 in` inset from `TrimBox`).
    - **Tauri & Storyboard Print Preflight bar:** Added `preflight_pdf(id, include_bleed)` command and backward-compatible `include_bleed: Option<bool>` on `export_pdf` (running preflight before opening the native Save dialog). Added accessible inline `Print PDF Preflight` bar in `Storyboard.svelte` showing trim size, safe margin, `Include 0.125 in print bleed` toggle, overflow errors with `Go to Page N` jump buttons (disabling `Save Print PDF`), low-DPI warnings, and `Esc` dismissal. Zero new dependencies; author text untouched verbatim.

### Native Acceptance Run & Isolated Review Executable (2026-12-24, `20:32:27–20:36:26 -0500`)

- **Compiler slot & disk budget:** Exclusive main-PC compiler slot released by Codex (`ACTIVE_COMPILERS=0` before & after).
  - Baseline: `C:` = `22,577,414,144` B (`21.03 GiB`)
  - After `npm run build`: `22,576,848,896` B (`21.03 GiB`)
  - After `cargo test --lib` (first run): `22,570,098,688` B (`21.02 GiB`)
  - After `cargo test --lib` (second run): `22,514,769,920` B (`20.97 GiB`)
  - After 2-test re-run: `22,527,762,432` B (`20.98 GiB`)
  - After debug `custom-protocol` review exe build: **`21,881,884,672` B (`20.38 GiB`)** (well above `6 GiB` floor; no cache cleanup run).
- **Commands executed & exact outcomes:**
  1. `npm run build` (`vite v6.4.6`): **exit 0 (`2.78s`)**, `143` modules → `dist/index.html` (`406` B), `dist/assets/index-C6ldJB2G.js` (`731,615` B, `Print PDF Preflight` confirmed present), `dist/assets/index-CGuBvWDu.css` (`34,855` B).
  2. `cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib -j 2` (initial): **exit 101** — `backup.rs:744-805` test helper `valid_manifest_json` missing new Slice 4 struct fields (`dedication`, `credits`, `caption`, `reader_state`) + 2 unused test-only imports (`validate_credits`, `validate_dedication`) in `db.rs:20-21`. **Fixed both cleanly.**
  3. `cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib -j 2`: **43 passed, 2 failed** (0 warnings, `5.68s`). Both failures were test-fixture bugs (zero production bugs):
     - `db::tests::apply_manuscript_pages_is_atomic_on_error_and_blocks_sample`: `sample_input()` creates `6` pages, test asserted `4`; updated to assert `6` unchanged and grow `6 → 8` preserving all 6 UUIDs.
     - `export_pdf::tests::rejects_overflowing_story_dedication_or_credits_instead_of_truncating`: passed >400-char dedication which `publication::from_book()` rightly rejected; updated to valid-length strings (`384` chars / `593` chars) on `TRIM_TRADE_6X9` so the actual PDF layout overflow guard executes end-to-end.
  4. `cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib -j 2 -- apply_manuscript_pages_is_atomic_on_error_and_blocks_sample rejects_overflowing_story_dedication_or_credits_instead_of_truncating`: **exit 0, 2/2 passed (`0.11s`)** → **45/45 total unique Rust `--lib` unit tests green**.
  5. `cargo build --manifest-path src-tauri/Cargo.toml --offline --locked --bin pagemaster -j 2` (default `custom-protocol` feature active, reusing debug deps): **exit 0 (`1m 07s`)**, 1 minor `dead_code` warning on test-only helper `export_pdf::build_pdf` (`src/export_pdf.rs:897`).
- **Artifacts & Untouched Baseline Proof:**
  - **NEW isolated review executable:** `%USERPROFILE%\BraveBookMaker\src-tauri\target\debug\pagemaster.exe`
    - Size: `22,523,904` B · LastWriteTime: `2026-12-24T20:36:13.2751851-05:00`
    - SHA-256: **`8CCD811423DEDB745ABA5FB49991389B10900EF4EFAB55001BDD233B3046C6B8`**
    - Embedded production `dist/` verified statically inside binary: `index-C6ldJB2G.js` = `True`, `index-CGuBvWDu.css` = `True`.
  - **Preserved stable release executable:** `src-tauri\target\release\pagemaster.exe` — SHA-256 **`10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`** (`MATCH=True`, untouched; no shortcut changed).
  - **Real user DB untouched (`%APPDATA%\com.pagemaster.studio\pagemaster.db`):** Before & after identical — `pagemaster.db` `40,960` B (LWT `2026-12-24T19:03:27.6891145-05:00`), `-wal` `8,272` B (LWT `2026-12-24T19:09:02.3038517-05:00`).

### Tests Executed vs. Authored Only (2026-12-24)

| Suite / Scope | Status | Exact Result |
|---|---|---|
| `npx vitest run src/lib/api.test.ts src/lib/components/Storyboard.test.ts src/lib/a11y-css.test.ts` (Slice 5) | **EXECUTED (prior)** | **3/3 files, 32/32 tests passed** (`a11y-css` 8/8, `api` 12/12, `Storyboard` 12/12) |
| `npm run check` (`svelte-check`, post-Slice 5) | **EXECUTED (prior)** | **0 errors, 0 warnings** |
| `npm run build` (`vite v6.4.6`) | **EXECUTED** | **exit 0 (`2.78s`)**, `143` modules, `Print PDF Preflight` confirmed in bundle |
| `cargo test --offline --locked --lib -j 2` (full unit suite + 2 fixture re-runs) | **EXECUTED** | **45/45 passed, 0 failed, 0 ignored** (all 3 updated v4 migration tests + forward-version guard + all 9 Slice 3/4/5 authored tests green) |
| `db::tests::migrates_legacy_pages_table_without_losing_books` (updated `== CURRENT_SCHEMA_VERSION`) | **EXECUTED** | **ok** |
| `db::tests::migrates_v1_schema_to_v2_with_default_image_fit` (updated `== CURRENT_SCHEMA_VERSION`) | **EXECUTED** | **ok** |
| `db::tests::migrates_v2_schema_to_v3_and_validates_page_audio` (updated `== CURRENT_SCHEMA_VERSION`) | **EXECUTED** | **ok** |
| `db::tests::rejects_future_schema_version_without_downgrading` | **EXECUTED** | **ok** |
| `db::tests::apply_manuscript_pages_is_atomic_on_error_and_blocks_sample` | **EXECUTED** | **ok** (after 6→8 fixture fix) |
| `db::tests::migrates_v3_schema_to_v4_preserving_books_and_persists_reader_state` | **EXECUTED** | **ok** |
| `backup::tests::imports_old_v2_archive_and_round_trips_v4_metadata_and_reader_state` | **EXECUTED** | **ok** |
| `export_epub::tests::exports_dedication_credits_and_caption_without_private_reader_notes` | **EXECUTED** | **ok** |
| `export_pdf::tests::renders_dedication_credits_and_caption_without_private_reader_notes` | **EXECUTED** | **ok** |
| `export_pdf::tests::rejects_overflowing_story_dedication_or_credits_instead_of_truncating` | **EXECUTED** | **ok** (after Trade 6×9 valid-length fixture fix) |
| `export_pdf::tests::computes_effective_dpi_from_cropped_pixels_and_physical_trim_without_1200px_cap` | **EXECUTED** | **ok** |
| `export_pdf::tests::emits_exact_mediabox_bleedbox_and_trimbox_when_bleed_enabled` | **EXECUTED** | **ok** |
| `cargo build --offline --locked --bin pagemaster -j 2` (`custom-protocol`) | **EXECUTED** | **exit 0 (`1m 07s`)**, `target\debug\pagemaster.exe` (`8CCD8114...`) |

### Safe Live-Review Isolation Gate, Targeted Build & Live Launch (2026-12-24, `20:41–20:51 -0500`)

- **Skills loaded & applied:** `ponytail` (`%USERPROFILE%\.agents\skills\ponytail\SKILL.md`, `full`) and `team` (`%USERPROFILE%\.gemini\config\skills\team\SKILL.md`). Antigravity remained sole app-code writer; zero duplicate writers, zero new dependencies, zero repeated unchanged `45` Rust / `32` frontend suites.
- **Exact source changes for fail-closed review isolation (only 2 files touched):**
  - `src-tauri/src/lib.rs`:
    - Added opt-in `PAGEMASTER_DATA_DIR` and `PAGEMASTER_WEBVIEW2_DIR` resolved at startup **before** `tauri::Builder::default()...run(context)`.
    - **Default production mode (`None, None`):** `is_review_mode = false`, `app_directories_override = None`, dialogs and `app.path().app_data_dir()` completely unchanged.
    - **Fail-closed review mode:** Exits immediately with code `2` before window/WebView2/DB creation if `PAGEMASTER_DATA_DIR` (or `PAGEMASTER_WEBVIEW2_DIR`) is empty/whitespace, non-UTF8, relative, root/drive-relative, UNC/device, `< 2` normal segments deep, contains `.`/`..`/`$`/control/wildcard chars, points to a file, traverses any symlink or Windows NTFS reparse point/junction (`FILE_ATTRIBUTE_REPARSE_POINT = 0x0400` checked on every ancestor and created subdir), overlaps any protected real-data directory (`%APPDATA%\com.pagemaster.studio`, `%LOCALAPPDATA%\com.pagemaster.studio`, `%USERPROFILE%\AppData\{Roaming,Local}\com.pagemaster.studio`, executable directory), or if `PAGEMASTER_WEBVIEW2_DIR` is set alone or overlaps `app-data`/`cache`/`config`/`logs`/`files`.
    - **Documented Tauri 2 + WebView2 isolation:** Sets `context.config_mut().app.app_directories_override = Some(AppDirectoriesOverride::Directories(AppDirectoryOverrides { config, data, local_data, cache, log }))` so Tauri's `manager/webview.rs` passes the isolated `webview_data_dir` directly to `CreateCoreWebView2EnvironmentWithOptions` as WebView2's `userDataFolder` (`EBWebView`), retitles window `"Pagemaster (Isolated Review)"`, asserts `app.path().app_data_dir()` and `app.path().app_local_data_dir()` match in `.setup()`, routes all 11 native file/export/backup dialogs to `<review_root>\files` via `file_dialog()`, and routes TTS temp files to `<review_root>\cache`.
  - `src-tauri/src/tts.rs`: Added `synthesize_to_wav_in_dir(..., scratch_dir: Option<&Path>)` so TTS scratch `.txt` stays in isolated `<review_root>\cache` during review mode (`synthesize_to_wav` preserved unchanged for default/tests).
- **Targeted test command & result (new path tests only):**
  - `cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib -j 2 -- review_profile_tests`
  - **Result:** **exit 0, `3 passed; 0 failed; 0 ignored; 45 filtered out` (`0.04s`, 0 compiler warnings on test target)**:
    1. `review_profile_tests::default_resolution_leaves_production_mode_untouched` — **ok**
    2. `review_profile_tests::fail_closed_rejects_empty_relative_invalid_overlapping_and_reparse_paths` (including real Windows `mklink /J` NTFS junction direct + ancestor rejection) — **ok**
    3. `review_profile_tests::isolated_synthetic_open_persists_db_backup_and_notes_without_touching_default` — **ok**
- **Single custom-protocol candidate build & artifact hashes:**
  - Command: `cargo build --manifest-path src-tauri/Cargo.toml --offline --locked --bin pagemaster -j 2` → **exit 0 (`42.38s`)**.
  - **Preserved stable release baseline (untouched, original path):**
    `%USERPROFILE%\BraveBookMaker\src-tauri\target\release\pagemaster.exe` (`14,311,424` B)
    SHA-256: **`10B11A4C8E0D56081A8276D914365766199599EF9B1069F8B8415D67829E8329`** (`MATCH=True`)
  - **Preserved pre-isolation debug candidate (archived before rebuild):**
    `%USERPROFILE%\Portfolio-QA\PageMaster-Candidate-PreIsolation-20261224\pagemaster-8ccd8114.exe` (`22,523,904` B)
    SHA-256: **`8CCD811423DEDB745ABA5FB49991389B10900EF4EFAB55001BDD233B3046C6B8`** (`MATCH=True`)
  - **NEW isolated review candidate executable:**
    `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\bin\pagemaster-review.exe` (copied from `src-tauri\target\debug\pagemaster.exe`, `22,577,664` B, LWT `2026-12-24T20:49:45.5869590-05:00`)
    SHA-256: **`FE8C7DE4A63B01226B5B622D91956F960146B4612A918BE38F6CE6CD93E7DF83`**
    Embedded unchanged `dist/` verified inside binary: `index-C6ldJB2G.js` = `True`, `index-CGuBvWDu.css` = `True`.
  - **Safe isolated review launchers:**
    - `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\Launch-PageMaster-Review.ps1`
      SHA-256: **`C413CFAE68D7EB06C91841546FE4B339478B743B2ACE7C222E199230D3067099`**
    - `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\Launch-PageMaster-Review.cmd`
      SHA-256: **`2150D01AB6092CCD623DFAE9F0DA4C99C11648663FA9E878E8ADD4F06F30333B`**
- **Live isolated launch & fail-closed runtime proof (currently open and visible for Muse Desktop):**
  - Binary fail-closed smoke (`PAGEMASTER_DATA_DIR="   "`): exited immediately with **`FAIL_CLOSED_EXIT=2`** (`Pagemaster startup aborted (fail-closed review profile): PAGEMASTER_DATA_DIR must not be empty when set.`), zero window/DB touch.
  - Launched via `Launch-PageMaster-Review.ps1 -ResetProfile`:
    - **`LIVE_PID=25948`**, `HasExited=False`, `Responding=True`, **`MainWindowTitle="Pagemaster (Isolated Review)"`** (left open & visible on screen).
    - Isolated SQLite DB created: `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\profile\app-data\pagemaster.db` (`ISO_DB_EXISTS=True`).
    - Isolated WebView2 User Data Folder created: `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\webview2\EBWebView` (`ISO_WEBVIEW2_EXISTS=True`).
    - Staged synthetic non-story fixtures in `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\profile\files\`: `synthetic-manuscript-4pages.txt`, `synthetic-overflow-block.txt`, `synthetic-cover-1600x1600.png`, `synthetic-hi-300dpi-2400x2400.png`, `synthetic-lowdpi-600x600.png`, `synthetic-wide-crop-3000x900.png`.
    - **Owner real DB 100% untouched (`%APPDATA%\com.pagemaster.studio\pagemaster.db`):** `40,960` B, LWT `2026-12-24T19:03:27.6891145-05:00`; `-wal` `8,272` B, LWT `2026-12-24T19:09:02.3038517-05:00` (identical before & after).
  - **Measured disk remaining:** `C:` = **`21,470,265,344` B (`20.00 GiB`)** (well above `6 GiB` floor).

### Live Human / Muse Desktop Computer Use Acceptance Handoff (Pending Visual Verification — NOT Beta-Complete Yet)

- **Launch rule (MANDATORY):** Attach to the already-visible window **`Pagemaster (Isolated Review)` (`PID 25948`)**. For restart persistence checks, close the window normally and relaunch **ONLY** via `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\Launch-PageMaster-Review.cmd` (without `-ResetProfile` so saved books/notes persist across restart). **Never** launch `src-tauri\target\release\pagemaster.exe` or `pagemaster-review.exe` without the launcher, and **never** browse outside `%USERPROFILE%\Portfolio-QA\PageMaster-Live-Review-20261224\profile\files\`.
- **10-Step Live Walkthrough Checklist for Muse Desktop:**
  1. **Library & Resize / Accessibility Baseline (`1100×620` & resized):** Confirm titlebar reads `Pagemaster (Isolated Review)`, `Your Library` has **no** stuck blue focus ring on load, `Tab` produces clear `:focus-visible` outlines, and seeded fictional sample opens read-only.
  2. **Create New Book:** Click `+ New Book`; enter synthetic non-story title `"Synthetic Layout Harness"`, author `"QA Fixture"`, age band `"7-9"` (renders `"Ages 7-9"`), trim `"Square 8×8 in"`, `4` pages → create.
  3. **Verbatim Manuscript Intake + Overwrite Cancel & Commit:** Click `Import Story & Art` → load `synthetic-manuscript-4pages.txt` (default dialog folder is already `profile\files`). Verify 4 split cards preserve exact markdown/punctuation/line breaks verbatim. Apply once; then reopen `Import Story & Art`, test that overwrite warning appears and cancelling aborts cleanly before confirming commit.
  4. **Batch Art Tray, Cover, Alt Text & Separate Visible Caption:** In `Import Story & Art` → `Art Tray`, pick the 4 `synthetic-*.png` cards. Assign `synthetic-cover-1600x1600.png` to Cover, `synthetic-hi-300dpi-2400x2400.png` to Page 1 (`Full-Bleed`), `synthetic-lowdpi-600x600.png` to Page 2 (`Art Top`), and `synthetic-wide-crop-3000x900.png` to Page 3 (`Full-Bleed`). Verify replacing an already-assigned page requires `Confirm replace`. Set Page 2 **Alt text** (`ALT_ONLY_MARKER`) and **Visible caption** (`CAPTION_VISIBLE_MARKER`) separately and save.
  5. **Drag-and-Drop + Keyboard Reorder:** Drag Page 3 onto Page 2 chip in the bottom page strip (verify `[P3-ORIGINAL]` moves to position 2), then use keyboard `Move →` button to move it back to position 3.
  6. **Cover & Book Metadata (Dedication & Credits):** Open `Cover & Settings`; verify square `1:1` cover preview (not stretched landscape) and sticky `Save settings` footer; enter `Dedication` (`[SYNTHETIC DEDICATION]`) and `Credits` (`[SYNTHETIC CREDITS]`), test `Adult` age band renders `"Adult"` (not `"Ages Adult"`), then switch back to `"7-9"` and save.
  7. **Save, Close, Restart & Reopen Durability:** Close window (`X` — also verify unsaved-edit prompt blocks accidental close if a page has unsaved edits), relaunch via `Launch-PageMaster-Review.cmd`, confirm book, trim-accurate cover, page order, alt text, caption, dedication, and credits all persisted in `profile\app-data\pagemaster.db`.
  8. **Quiet Page Reader — Private Margin Ink & Study Notes:** Click `Read`; verify Dedication, visible `<figcaption>` (`CAPTION_VISIBLE_MARKER`, distinct from `ALT_ONLY_MARKER`), `Full-Bleed` edge-to-edge layout, and Credits render cleanly. Add a private study note (`PRIVATE_NOTE_DO_NOT_EXPORT`) and draw a margin ink stroke; turn pages, close and reopen Reader (and restart app) to verify note + ink persist via SQLite `reader_page_state`.
  9. **Print PDF Preflight (Overflow Rejection, Effective DPI & Bleed Toggle):** In Builder, paste `synthetic-overflow-block.txt` onto Page 4, save, click `Export PDF` → verify `Print PDF Preflight` disables `Save Print PDF`, names `Page 4` overflow, and `Go to Page 4` jumps directly to Page 4. Restore short `[SYNTHETIC QA FIXTURE - PAGE 4]` text, save, re-run `Export PDF`:
     - With bleed **OFF**: verify Page 1 (`2400×2400` on `8×8`) has **no** DPI warning (`300 DPI`), while Page 2 (`600×600`) and Page 3 (`3000×900` cropped `900×900` = `112 DPI`) show actionable `< 150 DPI` warnings. Export `synthetic-no-bleed.pdf` to `profile\files\`.
     - Toggle **`Include 0.125 in print bleed` ON**: verify Page 1 now warns `290 DPI at 8.25×8.25 in`! Export `synthetic-with-bleed.pdf` to `profile\files\`.
  10. **Export EPUB & `.pagemaster` Backup + Visual File Inspection & Privacy Check:** Export `synthetic.epub` and `synthetic.pagemaster` to `profile\files\`. Visually open/inspect the exported PDFs and EPUB, verify `/TrimBox [9 9 585 585]` + `/Width 2400` on the PDFs, confirm `DEDICATION`, `CREDITS`, and `CAPTION_VISIBLE_MARKER` appear while **`PRIVATE_NOTE_DO_NOT_EXPORT` is completely absent from PDF and EPUB**, and import `synthetic.pagemaster` via `Import Backup` to verify lossless round-trip (including private reader notes).
- **Remaining Known Gaps (Do NOT label beta ready before live visual QA passes):**
  - Live visual QA of Slices 1–5 + `0c83d09` Quiet Reader in WebView2 has **not yet been executed by Muse Desktop** (automated unit suites != visual layout/DPI/dialog proof).
  - Real authorized illustrated sample book (*Parade Banner* 40 original PNGs + cover + authorship/rights sign-off) remains gated on external asset transfer.
  - 3D Shelf & 3D Page-Flip remain opt-in secondary previews (rigid plane geometry; deferred behind guided creation priority).
  - Final optimized `--release` binary rebuild waits until live Muse visual QA signs off so we don't spend disk/compile cycles twice.

### Three Things That Must Happen First Before Showing Troy

1. **Bundle a real illustrated, human-written sample book offline** (plus clean up/hide QA junk books) so the app proves its value in 5 seconds on first launch.
2. **Fix above-the-fold layout, Library polish & cover trim fidelity** (remove stuck focus ring, unify status labels, match trim aspect ratios on Grid/Cover preview, bring Delete + key actions above the fold, remove duplicate `Flat Reader`/`Quiet Page` button, collapse bloated Reader chrome).
3. **Fix 3D Page-Flip + 3D Shelf properly** (curved multi-segment flip mesh, trim-accurate book/page geometry, layout/rich-text rendering, bookcase frame + shadows, on-demand render, dispose textures) **or demote/hide 3D behind an experimental toggle** so a partner's first click never hits a rigid cardboard flip or floating slab.

## Verification — Version 2.0-C (Stage 1 of Multi-Platform Plan, 2026-12-22)

- **Dependencies added:** `three@0.188.0` (`MIT`) and `@types/three@0.188.0` (`MIT`) — recorded in `THIRD_PARTY_NOTICES.md`. Zero Rust dependencies added.
- **Offline boundary:** `capabilities/default.json` `permissions: []`, strict CSP (`media-src 'self' data:;`, zero remote hosts), `0` `{@html}` hits, `0` forbidden network crates.
- **Frontend:**
  - `npm test` (`vitest run`): **11/11 files, 56/56 tests pass** (adds `Three3D.test.ts` verifying graceful fallback to `SpineShelf` / `FlatReader` when WebGL is unavailable).
  - `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
  - `npm run build` (`vite build`): exit 0 (`2.48s`, `136` modules transformed; note Rollup >500 kB chunk warning from bundled Three.js).
- **Rust (`src-tauri`):**
  - `cargo test --offline`: **29/29 pass**, 0 warnings.
  - `cargo build --release --offline` (`custom-protocol` enabled): exit 0 (`1m 07s`), `src-tauri\target\release\pagemaster.exe` (`14,309,888` B, SHA-256 `628FC878D98211ACED4A381A0654B070E7BADB0CED0A66B295B3B78C3957423C`).
- **Live WebView2 WebGL verification:**
  - Attempted Muse CLI QA (`muse exec --trust-workspace --effort medium`); it produced no output or `.qa/v20c*` files after 3m17s and was cancelled. Completed direct DPI-aware PowerShell screenshot QA instead (`HasExited=False`, `Responding=True`, `Title='Pagemaster'`, exited cleanly via `CloseMainWindow()`).
  - `.qa/v20c_lib.png`: Branded `PM` titlebar icon and clean `Bookshelf | 3D Shelf | Grid | Import Backup | + New Book` toolbar.
  - `.qa/v20c_shelf3d.png`: Real Three.js WebGL bookshelf renders wooden plank, 4 3D cloth hardcover books, `test` pulled forward and rotated to show front cover (`test / by nate`), keyboard selector pills underneath.
  - `.qa/v20c_reader3d.png` & `.qa/v20c_reader3d_p1.png`: Real Three.js 3D open-book spread renders cover on right, flips smoothly on `ArrowRight` to put cover on left and Page 1 (`test`, page `1`) on right.
- **Minor UI note:** In `Reader3D`, the `Flat Reader` button appears both in the top mode toggle bar and inside `Reader3D`'s toolbar (safe to remove the duplicate in a future slice).

## Verification — Version 2.0-B (Historical, commit `7a933a4`, 2026-12-22)

- **Offline boundary:** `capabilities/default.json` `permissions: []`, strict CSP (`media-src 'self' data:;`, zero remote hosts), `0` `{@html}` hits, `0` forbidden network crates, `0` new Cargo/npm dependencies.
- **Rust (`src-tauri`):**
  - `cargo test --offline`: **29/29 pass**, 0 warnings (adds `story_to_spoken_text_strips_markdown`, `list_offline_voices_returns_windows_voices`, and `synthesizes_valid_wav_offline`).
  - `cargo build --release --offline` (`custom-protocol` enabled): exit 0 (`1m 49s`), `src-tauri\target\release\pagemaster.exe` (`14,184,448` B, SHA-256 `85CE44F0D2F5F829805F1C7D99658A2B67C38CA4C1A9485FB9C88F762F9192CE`).
- **Frontend:**
  - `npm test` (`vitest run`): **10/10 files, 54/54 tests pass** (adds `listOfflineVoices` / `generatePageTts` API tests and Storyboard `Generate Voice` test).
  - `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
  - `npm run build` (`vite build`): exit 0 (`4.99s`, `131` modules).
- **Live Windows screenshot verification (`.qa/v20b_builder.png`, no new books added, exited cleanly):**
  - New terracotta **`PM`** icon renders crisply in the Windows titlebar, replacing the legacy `"BB"` icon.
  - **Read-Aloud Narration (Page 1)** bar displays `● Record`, `Import Audio`, `David ▾` (installed offline Windows voice), `Generate Voice`, and local-only hint on a single clean row above the page dock with zero overlap.

## What Was Added in Version 2.0-B

- **Offline Windows SAPI Voice Synthesis (`src-tauri/src/tts.rs`, `src-tauri/src/lib.rs`):** Queries installed enabled `System.Speech.Synthesis.SpeechSynthesizer` voices (`list_offline_voices`) and synthesizes canonical story text (`story_to_spoken_text` stripping `#`/`**`/`*` markers) to WAV (`generate_page_tts`) using hidden PowerShell (`CREATE_NO_WINDOW`), UTF-8 temp file + environment variables (zero shell interpolation of user text), `validate_audio_bytes()` verification, and unconditional temp cleanup.
- **Storyboard Voice Picker (`src/lib/types.ts`, `src/lib/api.ts`, `src/lib/components/Storyboard.svelte`):** Displays installed offline voices `<select>` and `Generate Voice` button inside `.narration-bar` (blocks with a clear toast if unsaved edits or blank text).
- **Branded `PM` Icon Set (`src-tauri/icons/`):** Regenerated all desktop/app/store icon assets via `npx tauri icon` from a terracotta `#9c4a1f` rounded square with bold `#fffdf8` `"PM"` monogram.

## Remaining for Future Milestones

- Optional neural offline TTS (Piper/Kokoro ONNX), optional BYO-key art/narration via Windows Credential Manager with explicit per-call consent, Three.js 3D shelf, Windows code-signing certificate (NSIS/MSIX), and embedded Unicode TTF font subsetting in PDF export.

## Verification — Version 2.0-A (Historical, commit `1e50782`, 2026-12-22)

- **Offline boundary:**
  - `src-tauri/capabilities/default.json`: `permissions` is `[]`.
  - `src-tauri/tauri.conf.json`: strict CSP adds `media-src 'self' data:;` (zero remote hosts).
  - `cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc -e normal --offline`: **0** forbidden network crates.
  - `src/` grep for `{@html`: **0** matches.
  - **0** new Cargo or npm dependencies added.
- **Rust (`src-tauri`):**
  - `cargo test --offline`: **26/26 pass**, 0 warnings (adds `migrates_v2_schema_to_v3_and_validates_page_audio` covering `PRAGMA user_version = 3`, WAV/WebM magic-byte validation, fake HTML/SVG rejection, sample read-only rejection, and extends `.pagemaster` v2 backup round-trip + collision-safe copy with WAV narration bytes).
  - `cargo build --release --offline` (`custom-protocol` enabled): exit 0 (`1m 25s`), `src-tauri\target\release\pagemaster.exe` (`13,983,232` B, SHA-256 `FD7F2D52FCB0CD6E375535A507E495CB90BFDCD27C84313492851FAFB9981BC6`).
- **Frontend:**
  - `npm test` (`vitest run`): **10/10 files, 53/53 tests pass** (adds audio API command tests, Storyboard Import/Remove narration tests, and FlatReader audio + Auto-turn pages tests).
  - `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
  - `npm run build` (`vite build`): exit 0 (`1.75s`, `131` modules).
- **Live Windows screenshot verification** (no new books added; app exited cleanly):
  - `.qa/v20_library_low.png`: `12 / 12 written (100%)` wraps cleanly below the progress bar with zero clipping next to `Open Builder`, and `"Square 8×8 in"` stays on one line. Existing books intact across `user_version = 2 → 3` migration.
  - `.qa/v20_builder_scrolled.png`: New **Read-Aloud Narration (Page 1)** bar (`● Record`, `Import Audio`, `WAV, MP3, OGG, M4A, or WebM · stays local`) renders cleanly between `.text-pane` and `.builder-dock` with zero overlap.
- **Muse CLI note:** Delegated Slice 1 to `muse exec --trust-workspace --effort medium`; it drifted to a different feature (`narration_text` text script instead of `audio_file` real audio) and was cancelled and reverted cleanly via `git checkout -- .` before implementing v2.0-A directly.

## What Was Added in Version 2.0-A

- **Schema v3 & magic-byte audio storage (`models.rs`, `db.rs`):** Added `Page.audio_file: Option<String>` and in-place `PRAGMA user_version = 3` migration; `MAX_AUDIO_BYTES = 15 MiB`; `validate_audio_bytes()` sniffing WAV, OGG, WebM, MP3, and M4A/MP4 headers (rejects empty/oversized/HTML/SVG files); `set_page_audio`, `set_page_audio_bytes`, `remove_page_audio`, `read_page_audio_bytes`, `read_page_audio_data_uri`; best-effort audio cleanup on page delete.
- **`.pagemaster` backup & IPC (`backup.rs`, `publication.rs`, `lib.rs`):** Raised backup limits (`150 MiB`, `196` entries) for 64-page illustrated+narrated books; bundles `assets/<page_id>-audio.<ext>` losslessly with magic-byte re-validation on import; added 4 `async` + `spawn_blocking` commands (`pick_page_audio`, `save_page_audio_bytes`, `remove_page_audio`, `read_page_audio`).
- **Storyboard & Reader audio UI (`Storyboard.svelte`, `FlatReader.svelte`, `app.css`):** Added native `MediaRecorder` Record/Stop with live timer and graceful mic-unavailable fallback, Import/Remove Audio, `<audio controls>` preview, Reader Play/Pause + **Auto-turn pages** toggle (advances on `ended` and auto-plays next narrated page), and fixed `SpineShelf` progress-row clipping.

## Deferred for Future v2.0 Slices / Milestones

- Live microphone capture & real audio file playback end-to-end inside an interactive Windows session (automated QA verified UI rendering, DB/backup unit tests, and frontend mocks).
- Optional offline local TTS (Piper/Kokoro ONNX), optional BYO-key art/narration via Windows Credential Manager with explicit per-call consent, Three.js 3D shelf, Windows code-signing certificate, PDF TTF font subsetting, and replacing legacy `"BB"` icon in `src-tauri/icons/`.

## Verification — Version 1.6 Layout & Ergonomics Polish (Historical, commit `3f449e7`, 2026-12-22)

- Fixes applied (`src-tauri/tauri.conf.json`, `src/app.css`, `src/lib/components/Storyboard.svelte`, `src/lib/components/SpineShelf.svelte`):
  - **Window height & centering:** Default window set to `1100×620` with `"center": true` so at 150% DPI on 1920×1080 the full window (`1672×986` physical) clears the Windows taskbar.
  - **Builder scrolling & zero overlap:** `.builder-shell` scrolls vertically; `.builder-spread` uses `flex: 1 0 auto; min-height: 0;` with `.builder-spread.layout-art-top { grid-template-rows: auto minmax(14rem, 1fr); }`; `.art-pane` and `.text-pane` use `overflow: visible` (`text-pane` `min-height: 14rem`, `.wysiwyg-editor` `min-height: 7rem`) so `Save page` / `Discard` always pushes `.builder-dock` cleanly below it.
  - **Two-column Create New Book form:** `.book-form` uses a 2-column grid (collapsing to 1 column under `40rem`) so **Trim size** and **Create Book** fit above the fold without scrolling.
  - **Toolbar clarity & Undo/Redo icons:** Added uppercase `Size` and `Align` captions in `Storyboard.svelte` and enlarged Undo/Redo glyphs (`.tool-btn-icon` `1.35rem`).
  - **Toast placement:** Moved `.toast-region` to `top: 5.5rem; right: 1rem;` so the taskbar cannot overlap notifications.
  - **Library trim wrapping:** Wrapped `trimLabel(book.trim)` in `<span class="nowrap">` inside `SpineShelf.svelte` so `"Square 8×8 in"` stays on one line.
- `npm test` (`vitest run`): **10/10 files, 51/51 tests pass**.
- `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
- `npm run build` (`vite build`): exit 0 (`3.13s`, `131` modules).
- `cargo build --manifest-path src-tauri/Cargo.toml --release --offline` (`custom-protocol` default feature): exit 0 (`2m 06s`), `src-tauri\target\release\pagemaster.exe` (`13,798,400` B, SHA-256 `D60EC30CDF62E3090994DBE0DC439A306EFE4088A3CD5CBAF98D55A6C980B1AF`).
- Live Windows screenshot verification (`.qa/v16_library.png`, `.qa/v16_library_low.png`, `.qa/t2_form.png`, `.qa/v16_builder_top.png`, `.qa/v16_builder_scrolled.png`; no new books added during re-check, app exited cleanly via `CloseMainWindow()`):
  - Window clears the taskbar (`1672×986` at `124,16`).
  - Create New Book fits all fields and `Create Book` / `Cancel` in two columns above the fold; toast appears cleanly top-right (`t3_builder.png`).
  - Builder displays full illustration pane, alt text input, `SIZE` / `ALIGN` captions, enlarged Undo/Redo icons, generous multi-line editor, and zero overlap between `.text-pane` (`Up to date` + `Save page`) and `.builder-dock` (`Prev`, chips `1..9`, `Next`, `Move`, `+ Page`, `Delete`).
  - `"Square 8×8 in"` renders on a single line in `SpineShelf` details.
- Remaining minor notes:
  - In `SpineShelf` details row (`v16_library_low.png`), `"12 / 12 written (100%)"` slightly clips next to `Open Builder` at default width (flex wrap/min-width tweak left for next slice).
  - Earlier automated GUI QA runs created 3 temporary books (`Muse QA` ×2, `V16 QA`) in `%APPDATA%\com.pagemaster.studio\pagemaster.db` alongside Nate's intact `"test"` (`12/12`) book; they can be deleted from the shelf.
  - Legacy `"BB"` titlebar/app icon files remain in `src-tauri/icons/`.

## Verification — Version 1.5 Software Polish (Historical, commit `bf37868`, 2026-12-22)

- Offline boundary & license check:
  - `src-tauri/capabilities/default.json`: `permissions` is `[]`.
  - `src-tauri/tauri.conf.json`: strict CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`).
  - `cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc -e normal --prefix none --offline`: **0** forbidden network crates (`294` total resolved Windows normal crates); **0** GPL/AGPL/SSPL-only crates.
  - `src/` grep for `{@html`: **0** matches.
  - Generated [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) from local manifests/caches.
- `npm test` (`vitest run`): **10/10 files, 51/51 tests pass**.
- `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
- `npm run build` (`vite build`): exit 0 (`3.93s`, `131` modules transformed, `dist/` embedded via `custom-protocol`).
- `cargo test --manifest-path src-tauri/Cargo.toml --offline`: **25/25 pass**, 0 warnings, exit 0 (adds v1 → v2 `PRAGMA user_version = 2` migration test with default `image_fit = "contain"`, multi-trim persistence in DB & `.pagemaster` backup round-trip, `MediaBox` checks for `portrait-8.5x11` `[0 0 612 792]` and `trade-6x9` `[0 0 432 648]` + center-cropped `cover` RGB XObject in PDF, and `fit-cover` class in EPUB 3).
- `cargo build --manifest-path src-tauri/Cargo.toml --release --offline` (`custom-protocol` default feature): exit 0 (`2m 30s`), `src-tauri\target\release\pagemaster.exe` (`13,797,888` B, SHA-256 `D38E9E6E7B4C8C55E01A3ED559D312CDDFA581F53ACC075D4FF1C1BCB651D357`).
- Live Windows launch & visual screenshot check (against real `%APPDATA%\com.pagemaster.studio`, user data preserved):
  - `HasExited: False`, `Responding: True`, `MainWindowTitle: 'Pagemaster'`, `PID: 7696`.
  - Confirmed SQLite migrated cleanly in place (`pagemaster.db` `4,096` B, `pagemaster.db-shm` `32,768` B, `pagemaster.db-wal` `271,952` B).
  - `PrintWindow` screenshot (`ok=True`, `1115×737`, `69,790` B) visually inspected: embedded UI loads with zero localhost errors, `PM Pagemaster · Offline Book Studio` header renders crisply, and existing `"test"` book by `nate` (`12/12` pages written) is intact on the shelf.
  - Note: Under 150% Windows DPI scaling, `PrintWindow` captured the top-left `1115×737` pixels, so the lower Shelf details panel (with the new trim label) was below the capture crop.
  - `CloseMainWindow()` exited cleanly (`CloseMainWindow: True`, `ExitedAfterClose: True`).
- Earlier QA note: An attempted headless `muse exec --trust-workspace` GUI QA run stalled >5 min with zero output after boot and was cancelled; visual verification above was performed directly via `PrintWindow` + image inspection.

## Version 1.5 Software Polish Summary

- **Multi-Trim Support (`models.rs`, `db.rs`, `publication.rs`, `backup.rs`, `export_pdf.rs`, `types.ts`, `validation.ts`, `NewBookForm.svelte`, `Storyboard.svelte`, `Shelf.svelte`, `SpineShelf.svelte`):** Added `"square-8x8"` (`576×576 pt`), `"portrait-8.5x11"` (`612×792 pt`), and `"trade-6x9"` (`432×648 pt`) with validation, trim `<select>` in New Book and Cover & Book Settings, shelf trim labels, and dynamic PDF `MediaBox`/layout geometry.
- **Image Fit Toggle (`image_fit`: `"contain" | "cover"`, `PRAGMA user_version = 2`):** Safe in-place migration adding `pages.image_fit TEXT NOT NULL DEFAULT 'contain'`; persisted in SQLite, publication v1, and `.pagemaster` v2 backup; live **Fit / Fill** toggle in `Storyboard.svelte` illustration pane; `.fit-contain` / `.fit-cover` CSS in `FlatReader.svelte` and EPUB 3; center-cropped RGB XObject embedding for `cover` in `export_pdf.rs`.
- **WYSIWYG Undo/Redo (`WysiwygEditor.svelte`, `Storyboard.svelte`):** Per-page in-memory history stack capped at 50 entries, reset cleanly on page switch or external sync, wired to Undo/Redo toolbar buttons and `Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z` (preventing native WebView2 `contenteditable` undo drift).
- **Third-Party Notices (`THIRD_PARTY_NOTICES.md`):** Documented all direct Rust and npm dependencies, versions, and permissive licenses (0 GPL/AGPL/SSPL-only crates).

## Remaining for Full Public v1.5 Distribution

- Windows code-signing certificate for NSIS/MSIX installers.
- Embedded Unicode TTF font subsetting in PDF export (for non-Latin-1 scripts).
- Optional replacement of the legacy `"BB"` titlebar/app icon files in `src-tauri/icons/`.

## Post-Review Verification — Version 1.0 (Historical, commit `42edde8`, 2026-12-22)

- Toolchain: Node `v24.21.0`, npm `11.19.0`, `rustc 1.99.0`, `cargo 1.99.0`.
- Offline boundary policy check (matches `.github/workflows/ci.yml`):
  - `src-tauri/capabilities/default.json`: `permissions` is `[]`.
  - `src-tauri/tauri.conf.json`: strict CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`).
  - `src-tauri/Cargo.toml` / `cargo tree --target x86_64-pc-windows-msvc -e normal`: zero forbidden network crates; `flate2 = "1"` (`v1.1.11`) declared directly.
  - `src/` grep for `{@html`: 0 matches.
- `npm test` (`vitest run`): **48/48 pass** across 10 test files (`a11y-css`, `publication`, `api`, `richtext`, `validation`, `FlatReader`, `WysiwygEditor`, `WysiwygEditor.regression`, `ShelfShowcase`, `Storyboard`).
- `npm run check` (`svelte-check`): **0 errors, 0 warnings**.
- `npm run build` (`vite build`): exit 0 (`7.00s`, `dist/` embedded via `custom-protocol`).
- `cargo test` (`src-tauri`): **23/23 pass**, 0 warnings, exit 0 (covers legacy DB `books`+`pages` migration and `PRAGMA user_version = 1`, cover CRUD + sample read-only guard, `.pagemaster` v2 ZIP lossless round-trip + collision-safe reimport + raw Central Directory duplicate check + ZIP64 checked-offset/multi-disk & traversal/zip-bomb limits, `flate2` PDF export, and EPUB 3 cover/layouts).
- `cargo build --release` (`src-tauri`, `custom-protocol` default feature): exit 0 (`4m 25s`), `src-tauri\target\release\pagemaster.exe` (`13,719,552` B, SHA-256 `ECCAFEC5AD2C6CA470523A90A70022AB2FB2CB75D63458BDBDDBFB01B5417AE0`).
- Windows release launch smoke (launched with isolated `APPDATA` temp dir; Tauri `SHGetKnownFolderPath` resolved `%APPDATA%\com.pagemaster.studio\pagemaster.db` cleanly):
  - `HasExited: False`, `Responding: True`, `MainWindowTitle: 'Pagemaster'`.
  - Confirmed SQLite store (`pagemaster.db` `4,096` B, `pagemaster.db-shm` `32,768` B, `pagemaster.db-wal` `251,352` B) opened cleanly; temp directory removed and no `pagemaster.exe` process left running.
  - `CloseMainWindow()` exited cleanly (`CloseMainWindow: True`, `ExitedAfterClose: True`).

## Version 1.0 Studio Upgrade Summary

- **Schema & Cover Storage (`models.rs`, `db.rs`):** Added `PAGE_LAYOUTS` (`art-top`, `side-by-side`, `full-bleed`, `text-only`), `Book` cover fields (`cover_color`, `cover_image`, `cover_alt`), `Page.layout`, safe in-place `ALTER TABLE` migration for `books` and `pages` with `PRAGMA user_version = 1`, `update_book`, `set_cover_image`/`remove_cover_image`/`read_cover_image_*` with magic-byte PNG/JPG/WebP validation and `is_sample` read-only enforcement.
- **Lossless `.pagemaster` Backup & Exporters (`backup.rs`, `export_pdf.rs`, `export_epub.rs`, `lib.rs`):**
  - `.pagemaster` v2 ZIP backup & auto-detect import (`.pagemaster` ZIP + legacy v1 `.json`) with raw ZIP Central Directory duplicate detection, `100 MiB` cumulative decompressed limit, `10 MiB` per-image / `4 MiB` manifest limits, `<= 128` entries, traversal/unreferenced-asset rejection, and collision-safe UUID remapping.
  - Real `flate2` zlib compression, cover art + `cover_color` Cover Page 0, and all 4 layouts on `8×8 in` (`576×576 pt`) PDF pages.
  - EPUB 3 cover page (`OEBPS/cover.xhtml`), `properties="cover-image"`, per-layout CSS classes, and `text-only` illustration suppression.
  - Added 6 `async` + `spawn_blocking` Tauri commands (`update_book`, `pick_cover_image`, `remove_cover_image`, `read_cover_image`, `export_backup`, `import_backup`) with `.set_parent(&window)` on native file dialogs.
- **WYSIWYG Studio, Layouts, Cover Showcase & Reader (`src/`):**
  - `WysiwygEditor.svelte` (`contenteditable` built strictly with `document.createElement` + `textContent`, zero `{@html}`, plain-text paste, live Bold/Italic/Heading DOM `Range` formatting, canonical `#`/`**`/`*` serialization).
  - Live 4-layout selector and accessible Cover & Book Settings modal in `Storyboard.svelte`, plus `.pagemaster` backup export/import actions.
  - Cover art thumbnails / cloth-bound `cover_color` covers + completion progress bars in `Shelf.svelte`, `SpineShelf.svelte`, and `BookCard.svelte`; Cover Page 0 + layout-aware `FlatReader.svelte`.

## Review Fixes Applied (Baseline over `b0b49c4`, preserved in Version 1.0)

- **High #1:** OS window close (`X` / `Alt+F4`) intercepts `WindowEvent::CloseRequested` using `DirtyFlag` + `set_dirty_state`/`confirm_close` so unsaved Storyboard drafts are guarded.
- **High #2:** `Storyboard.handleDeletePage` wrapped in `guardNavigation`.
- **High #3:** `<main tabindex="-1">` + focus moved to view `<h2>` on mount (`Shelf`, `NewBookForm`, `Storyboard`, `FlatReader`).
- **High #4:** Unsaved-draft alert focused and scrolled into view when triggered; `Esc` cancels the prompt cleanly.
- **Medium #5:** Strict ID (`[A-Za-z0-9-_]`, max 128) and timestamp (max 64) checks in `publication::validate_metadata` + defensive call inside `db::import_publication`.
- **Medium #6:** Raised `MAX_PACKAGE_BYTES` to `4 MiB` so valid `64 × 32 KiB` books export cleanly.
- **Medium #7:** File dialogs set `.set_parent(&window)` and run inside `spawn_blocking`.
- **Medium #8:** `.shelf-grid` collapses to `1fr` inside `@media (max-width: 40rem)`.
- **Medium #9:** `viewMode` (`spine` / `list`) lifted to `App.svelte` so it persists across reading/editing.
- **Medium #10:** Added `overflow-wrap: anywhere`, reduced-motion active spine outline, and `|dx| > |dy|` check on `FlatReader` swipe.
- **Low #12:** `PRAGMA busy_timeout = 5000;` runs before `PRAGMA journal_mode = WAL;`.

## Still pending Nate's review

- Interactive offline demo on `src-tauri\target\release\pagemaster.exe` (network off).
- Approve push/PR creation and eventual merge into `main` (and superseding draft PR #2).
