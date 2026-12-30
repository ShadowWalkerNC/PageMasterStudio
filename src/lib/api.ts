import { invoke } from "@tauri-apps/api/core";
import type {
  ArtTrayItem,
  Book,
  BookWithPages,
  BundleInspectionReport,
  CreatePrivateEditionInput,
  CreatePrivateEditionResult,
  PrivateEditionSceneReadiness,
  EpubCommitOverrides,
  EpubFidelityReport,
  IllustrationEstimate,
  IllustrationSettings,
  KokoroCacheStats,
  KokoroPrepareResult,
  NewBookInput,
  OfflineVoice,
  OfflinePackReceipt,
  Page,
  PageNarrationStatus,
  PdfPreflightReport,
  PlainManuscriptSplitMode,
  ReaderPageState,
  SaveIllustrationSettingsInput,
  SavePageInput,
  ScenePromptNote,
  SceneReferenceBoard,
  UpdateBookInput,
} from "./types";

/** All persistence is local: these commands hit the bundled SQLite database. */
export async function listBooks(): Promise<Book[]> {
  return invoke<Book[]>("list_books");
}

export async function getBook(id: string): Promise<BookWithPages> {
  return invoke<BookWithPages>("get_book", { id });
}

export async function createBook(input: NewBookInput): Promise<BookWithPages> {
  return invoke<BookWithPages>("create_book", { input });
}

export async function updateBook(input: UpdateBookInput): Promise<Book> {
  return invoke<Book>("update_book", { input });
}

export async function createPrivateEdition(
  input: CreatePrivateEditionInput,
): Promise<CreatePrivateEditionResult> {
  return invoke<CreatePrivateEditionResult>("create_private_edition", { input });
}

/** Initial private edition hold decisions, persisted locally; no personal slot values returned. */
export async function getPrivateEditionReadiness(id:string): Promise<PrivateEditionSceneReadiness[] | null> {
  return invoke<PrivateEditionSceneReadiness[] | null>("get_private_edition_readiness",{id});
}

export async function deleteBook(id: string): Promise<void> {
  return invoke<void>("delete_book", { id });
}

export async function pickCoverImage(id: string): Promise<Book | null> {
  return invoke<Book | null>("pick_cover_image", { id });
}

export async function removeCoverImage(id: string): Promise<Book> {
  return invoke<Book>("remove_cover_image", { id });
}

export async function readCoverImage(id: string): Promise<string | null> {
  return invoke<string | null>("read_cover_image", { id });
}

export async function savePage(input: SavePageInput): Promise<Page> {
  return invoke<Page>("save_page", { input });
}

export async function pickPageImage(id: string, pageId: string): Promise<Page | null> {
  return invoke<Page | null>("pick_page_image", { id, pageId });
}

export async function removePageImage(id: string, pageId: string): Promise<Page> {
  return invoke<Page>("remove_page_image", { id, pageId });
}

export async function readPageImage(id: string, pageId: string): Promise<string | null> {
  return invoke<string | null>("read_page_image", { id, pageId });
}

export async function pickPageAudio(id: string, pageId: string): Promise<Page | null> {
  return invoke<Page | null>("pick_page_audio", { id, pageId });
}

export async function savePageAudioBytes(
  id: string,
  pageId: string,
  audioBase64: string,
): Promise<Page> {
  return invoke<Page>("save_page_audio_bytes", { id, pageId, audioBase64 });
}

export async function removePageAudio(id: string, pageId: string): Promise<Page> {
  return invoke<Page>("remove_page_audio", { id, pageId });
}

export async function readPageAudio(id: string, pageId: string): Promise<string | null> {
  return invoke<string | null>("read_page_audio", { id, pageId });
}

export async function listOfflineVoices(): Promise<OfflineVoice[]> {
  return invoke<OfflineVoice[]>("list_offline_voices");
}

export async function previewOfflineVoice(
  voice: string | null = null,
  rate = 0,
): Promise<string> {
  return invoke<string>("preview_offline_voice", { voice, rate });
}

export async function generatePageTts(
  id: string,
  pageId: string,
  voice: string | null = null,
  rate = 0,
): Promise<Page> {
  return invoke<Page>("generate_page_tts", { id, pageId, voice, rate });
}

export async function prepareNextPageNarration(
  id: string,
  currentPageId: string,
  voice?: string | null,
  rate?: number,
): Promise<KokoroPrepareResult> {
  return invoke<KokoroPrepareResult>("prepare_next_page_narration", {
    id,
    currentPageId,
    voice: voice ?? null,
    rate: rate ?? 0,
  });
}

export async function cancelNarrationPrefetch(): Promise<number> {
  return invoke<number>("cancel_narration_prefetch");
}

export async function getKokoroCacheStats(): Promise<KokoroCacheStats> {
  return invoke<KokoroCacheStats>("get_kokoro_cache_stats");
}

export async function clearKokoroCache(): Promise<number> {
  return invoke<number>("clear_kokoro_cache");
}

export async function getStudioConfig(id: string): Promise<IllustrationSettings> {
  return invoke<IllustrationSettings>("get_studio_config", { id });
}

export async function saveStudioConfig(
  input: SaveIllustrationSettingsInput,
): Promise<IllustrationSettings> {
  return invoke<IllustrationSettings>("save_studio_config", { input });
}

export async function listScenePrompts(id: string): Promise<ScenePromptNote[]> {
  return invoke<ScenePromptNote[]>("list_scene_prompts", { id });
}

export async function saveScenePrompt(
  id: string,
  pageId: string | null,
  promptText: string,
): Promise<ScenePromptNote> {
  return invoke<ScenePromptNote>("save_scene_prompt", { id, pageId, promptText });
}

export async function estimateIllustrationJob(
  id: string,
  targetCount: number,
): Promise<IllustrationEstimate> {
  return invoke<IllustrationEstimate>("estimate_illustration_job", { id, targetCount });
}

export async function listNarrationStatus(id: string): Promise<PageNarrationStatus[]> {
  return invoke<PageNarrationStatus[]>("list_narration_status", { id });
}

export async function reviewSceneReferenceBoard(
  bookId: string,
  pageId: string | null,
): Promise<SceneReferenceBoard> {
  return invoke<SceneReferenceBoard>("review_scene_reference_board", { bookId, pageId });
}

export async function addPage(id: string): Promise<BookWithPages> {
  return invoke<BookWithPages>("add_page", { id });
}

export async function deletePage(id: string, pageId: string): Promise<BookWithPages> {
  return invoke<BookWithPages>("delete_page", { id, pageId });
}

export async function reorderPage(
  id: string,
  pageId: string,
  direction: "up" | "down",
): Promise<BookWithPages> {
  return invoke<BookWithPages>("reorder_page", { id, pageId, direction });
}

export async function movePage(
  id: string,
  pageId: string,
  targetPosition: number,
): Promise<BookWithPages> {
  return invoke<BookWithPages>("move_page", { id, pageId, targetPosition });
}

export async function pickManuscriptText(): Promise<string | null> {
  return invoke<string | null>("pick_manuscript_text");
}

export async function applyManuscriptPages(
  id: string,
  pages: string[],
): Promise<BookWithPages> {
  return invoke<BookWithPages>("apply_manuscript_pages", { id, pages });
}

export async function pickArtBatch(id: string): Promise<ArtTrayItem[]> {
  return invoke<ArtTrayItem[]>("pick_art_batch", { id });
}

export async function assignArtFromTray(
  id: string,
  trayId: string,
  pageId: string | null,
): Promise<BookWithPages> {
  return invoke<BookWithPages>("assign_art_from_tray", { id, trayId, pageId });
}

export async function clearArtTray(id: string): Promise<void> {
  return invoke<void>("clear_art_tray", { id });
}

export async function getReaderState(id: string): Promise<ReaderPageState[]> {
  return invoke<ReaderPageState[]>("get_reader_state", { id });
}

export async function saveReaderState(
  id: string,
  pageKey: string,
  noteText: string,
  inkJson: string,
): Promise<ReaderPageState> {
  return invoke<ReaderPageState>("save_reader_state", { id, pageKey, noteText, inkJson });
}

/** Opens a native Save dialog in Rust; returns the saved filename or null if cancelled. */
export async function exportPublication(id: string): Promise<string | null> {
  return invoke<string | null>("export_publication", { id });
}

/** Export a .pagemaster v3 (v2 compatible) ZIP backup (book, pages, media & private reader notes/ink; excludes studio config, scene references, artwork catalog provenance & narration revision metadata). */
export async function exportBackup(id: string): Promise<string | null> {
  return invoke<string | null>("export_backup", { id });
}

/** Export a real EPUB 3 eBook via native Save dialog. */
export async function exportEpub(id: string): Promise<string | null> {
  return invoke<string | null>("export_epub", { id });
}

/** Check print-ready PDF text overflow, effective DPI, and margins/bleed before exporting. */
export async function preflightPdf(
  id: string,
  includeBleed = false,
): Promise<PdfPreflightReport> {
  return invoke<PdfPreflightReport>("preflight_pdf", { id, includeBleed });
}

/** Export a print-ready PDF book via native Save dialog. */
export async function exportPdf(id: string, includeBleed = false): Promise<string | null> {
  return invoke<string | null>("export_pdf", includeBleed ? { id, includeBleed: true } : { id });
}

/** Opens a native Open dialog in Rust; returns the imported book or null if cancelled. */
export async function importPublication(): Promise<BookWithPages | null> {
  return invoke<BookWithPages | null>("import_publication");
}

/** Opens a native Open dialog for .pagemaster ZIP or legacy .json backups. */
export async function importBackup(): Promise<BookWithPages | null> {
  return invoke<BookWithPages | null>("import_backup");
}
/** Two native pickers, exact descriptor/ZIP identity, explicit local copy only. */
export async function importOfflinePack(): Promise<BookWithPages | null> {
  return invoke<BookWithPages | null>("import_offline_pack");
}
export async function getOfflinePackReceipt(id:string):Promise<OfflinePackReceipt|null>{
  return invoke<OfflinePackReceipt|null>("get_offline_pack_receipt",{id});
}

/** Notify Rust whether unsaved Storyboard edits exist so OS window close can confirm. */
export async function setDirtyState(isDirty: boolean): Promise<void> {
  return invoke<void>("set_dirty_state", { isDirty });
}

/** Clear dirty flag and destroy the window after user confirms discarding changes. */
export async function confirmClose(): Promise<void> {
  return invoke<void>("confirm_close");
}

/** Open native picker to preview a local content bundle (read-only; no DB writes). */
export async function pickAndInspectContentBundle(
  pickMode: "folder" | "file",
  plainSplitMode: PlainManuscriptSplitMode | null,
  pickSeparateMedia: boolean,
): Promise<BundleInspectionReport | null> {
  return invoke<BundleInspectionReport | null>("pick_and_inspect_content_bundle", {
    pickMode,
    plainSplitMode,
    pickSeparateMedia,
  });
}

/** Commit a previously previewed local content bundle after explicit user confirmation. */
export async function commitContentBundle(
  bundleToken: string,
  expectedBundleSha256: string,
  confirmed: boolean,
  allowDuplicate = false,
  retryCommitted = false,
): Promise<BookWithPages> {
  return invoke<BookWithPages>("commit_content_bundle", {
    bundleToken,
    expectedBundleSha256,
    confirmed,
    allowDuplicate,
    retryCommitted,
  });
}

/** Discard a staged local content bundle preview token. */
export async function discardContentBundle(bundleToken: string): Promise<void> {
  return invoke<void>("discard_content_bundle", { bundleToken });
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Open native file picker to inspect a local .epub file (read-only fidelity preview). */
export async function pickAndInspectEpubForImport(): Promise<EpubFidelityReport | null> {
  return invoke<EpubFidelityReport | null>("pick_and_inspect_epub_for_import");
}

/** Inspect a local .epub file by path (read-only fidelity preview). */
export async function inspectEpubForImport(path: string): Promise<EpubFidelityReport | null> {
  return invoke<EpubFidelityReport | null>("inspect_epub_for_import", { path });
}

/** Inspect dropped .epub file bytes (read-only fidelity preview). */
export async function inspectEpubBytesForImport(
  fileName: string,
  bytesOrBase64: string | Uint8Array,
): Promise<EpubFidelityReport | null> {
  const bytesBase64 =
    typeof bytesOrBase64 === "string" ? bytesOrBase64 : uint8ArrayToBase64(bytesOrBase64);
  return invoke<EpubFidelityReport | null>("inspect_epub_bytes_for_import", {
    fileName,
    bytesBase64,
  });
}

/** Commit a previously staged EPUB fidelity preview into local SQLite. */
export async function commitEpubImport(
  importToken: string,
  expectedSha256: string,
  overrides: EpubCommitOverrides = {},
): Promise<BookWithPages> {
  return invoke<BookWithPages>("commit_epub_import", {
    importToken,
    expectedSha256,
    overrides,
  });
}

/** Discard a staged EPUB import preview token without writing to SQLite. */
export async function discardEpubImport(importToken: string): Promise<void> {
  return invoke<void>("discard_epub_import", { importToken });
}

/** Undo an EPUB import by removing the newly created book and its local assets. */
export async function undoEpubImport(bookId: string): Promise<void> {
  return invoke<void>("undo_epub_import", { bookId });
}

/** Check whether the app is running in isolated review mode (defaults to true when unstubbed in unit tests). */
export async function getRuntimeMode(): Promise<boolean> {
  const mode = await invoke<boolean | undefined>("get_runtime_mode");
  return mode === undefined ? true : Boolean(mode);
}
