// Shared contract between the Svelte frontend and the Rust backend.
// Field names are snake_case to match the serde JSON from Tauri commands.

export type TextAlign = "left" | "center" | "right";
export type FontSize = "sm" | "md" | "lg";

export const PAGE_LAYOUTS = [
  "art-top",
  "side-by-side",
  "full-bleed",
  "text-only",
] as const;
export type PageLayout = (typeof PAGE_LAYOUTS)[number];

export const IMAGE_FITS = ["contain", "cover"] as const;
export type ImageFit = (typeof IMAGE_FITS)[number];

export const TRIM_OPTIONS = [
  { id: "square-8x8", label: "Square 8\u00d78 in" },
  { id: "portrait-8.5x11", label: "Portrait 8.5\u00d711 in" },
  { id: "trade-6x9", label: "Trade 6\u00d79 in" },
] as const;
export type TrimId = (typeof TRIM_OPTIONS)[number]["id"];
export const TRIM_IDS: readonly TrimId[] = TRIM_OPTIONS.map((t) => t.id);

export function trimLabel(trim: string): string {
  return TRIM_OPTIONS.find((t) => t.id === trim)?.label ?? trim;
}

export const DEFAULT_COVER_COLOR = "#8c3f1d";
export const COVER_COLORS = [
  "#8c3f1d",
  "#2a5c4f",
  "#334b76",
  "#7a3647",
  "#6b5825",
  "#4e3f6b",
] as const;
export const COVER_ALT_MAX_CHARS = 240;
export const DEDICATION_MAX_CHARS = 400;
export const CREDITS_MAX_CHARS = 600;
export const CAPTION_MAX_CHARS = 240;

export interface ReaderPageState {
  page_key: string;
  note_text: string;
  ink_json: string;
  updated_at: string;
}

export interface PdfPreflightIssue {
  section: string;
  page_position: number | null;
  code: string;
  message: string;
}

export interface PdfImageDpiInfo {
  section: string;
  page_position: number | null;
  source_width_px: number;
  source_height_px: number;
  placed_width_px: number;
  placed_height_px: number;
  placed_width_in: number;
  placed_height_in: number;
  effective_dpi: number;
}

export interface PdfPreflightReport {
  ok_to_export: boolean;
  trim: string;
  trim_width_in: number;
  trim_height_in: number;
  include_bleed: boolean;
  bleed_in: number;
  safe_margin_in: number;
  overflow_errors: PdfPreflightIssue[];
  warnings: PdfPreflightIssue[];
  images: PdfImageDpiInfo[];
}

export interface IllustrationSettings {
  enabled: boolean;
  provider: "disabled" | "local-deterministic-preview" | "user-byok-fenced" | string;
  model: string;
  character_sheet: string;
  default_rights: string;
  content_notice: string;
  updated_at: string;
}

export interface SaveIllustrationSettingsInput {
  id: string;
  enabled: boolean;
  provider: string;
  model: string;
  character_sheet: string;
  default_rights: string;
  content_notice: string;
}

export interface ScenePromptNote {
  target_key: string;
  prompt_text: string;
  updated_at: string;
}

export interface IllustrationEstimate {
  provider: string;
  model: string;
  target_count: number;
  requires_network: boolean;
  estimated_cost_usd_cents: number;
  price_verified?: boolean;
  summary: string;
  consent_label: string;
}

export interface PageNarrationStatus {
  page_id: string;
  position: number;
  has_audio: boolean;
  source_kind: string;
  voice_name: string;
  speech_rate: number;
  is_stale: boolean;
  freshness: "none" | "current" | "stale" | "unverified";
  timings_json?: string;
}

export interface SceneReference {
  asset_id: string;
  sha256: string;
  role: string;
  label: string;
  source_note: string;
  provenance: string;
}

export interface SceneReferenceBoard {
  target: {
    book_id: string;
    page_id: string | null;
    revision: string;
    current_image: string | null;
  };
  revision: string;
  slots: SceneReference[];
}

export interface Book {
  id: string;
  title: string;
  author: string;
  age_band: string;
  page_count: number;
  written_pages: number;
  trim: string;
  cover_color: string;
  cover_image: string | null;
  cover_alt: string;
  dedication: string;
  credits: string;
  is_sample: boolean;
  created_at: string;
  updated_at: string;
}

export interface Page {
  id: string;
  position: number;
  text: string;
  text_align: TextAlign;
  font_size: FontSize;
  layout: PageLayout;
  image_file: string | null;
  image_alt: string;
  caption: string;
  image_fit: ImageFit;
  audio_file: string | null;
}

export interface OfflineVoice {
  name: string;
  culture: string;
  gender: string;
  engine?: string;
  label?: string;
}

export interface ArtTrayItem {
  tray_id: string;
  name: string;
  preview_data_uri: string;
}

export interface BookWithPages {
  book: Book;
  pages: Page[];
}

export interface NewBookInput {
  title: string;
  author: string;
  age_band: string;
  page_count: number;
  trim: string;
}

export interface UpdateBookInput {
  id: string;
  title: string;
  author: string;
  age_band: string;
  trim: string;
  cover_color: string;
  cover_alt: string;
  dedication?: string;
  credits?: string;
}

export interface PrivateEditionArtProfileInput {
  style_preset_id: string;
  visual_name: string;
  appearance: string;
  wardrobe: string;
  theme: string;
}

export interface CreatePrivateEditionInput {
  master_book_id: string;
  expected_master_revision: string;
  edition_title: string;
  slot_values: Record<string, string>;
  dedication_note: string | null;
  art_profile: PrivateEditionArtProfileInput | null;
  affected_scene_targets: string[];
}

export interface OfflinePackReceipt {
  source_edition_id: string;
  archive_sha256: string;
  archive_bytes: number;
  claimed_access: "owner-private" | "rights-cleared";
}

export interface PrivateEditionSceneReadiness {
  target_key: string;
  master_target_key: string;
  position: number | null;
  art_status: "preserved" | "held_needs_art" | "no_media";
  audio_status: "preserved" | "held_text_changed" | "no_media";
  had_master_art: boolean;
  had_master_audio: boolean;
}

export interface CreatePrivateEditionResult {
  edition: BookWithPages;
  master_book_id: string;
  master_revision: string;
  replaced_count: number;
  slots_used: string[];
  preserved_art_count: number;
  held_art_count: number;
  preserved_audio_count: number;
  held_audio_count: number;
  provider: string;
  default_rights: string;
  publication_allowed: boolean;
  scene_readiness: PrivateEditionSceneReadiness[];
}

export interface SavePageInput {
  id: string;
  page_id: string;
  original_text: string;
  text: string;
  text_align: TextAlign;
  font_size: FontSize;
  layout: PageLayout;
  image_alt: string;
  caption?: string;
  image_fit: ImageFit;
}

/** Format v1 portable book package consumed by the reader. */
export interface PublicationPage {
  id: string;
  text: string;
  text_align: TextAlign;
  font_size: FontSize;
  layout: PageLayout;
  image_file: string | null;
  image_alt: string;
  caption: string;
  image_fit: ImageFit;
  audio_file: string | null;
}

export interface Publication {
  format: "pagemaster-publication";
  version: 1;
  id: string;
  title: string;
  author: string;
  age_band: string;
  trim: string;
  cover_color: string;
  cover_image: string | null;
  cover_alt: string;
  dedication: string;
  credits: string;
  created_at: string;
  updated_at: string;
  pages: PublicationPage[];
  assets: never[];
}

export const AGE_BANDS = [
  "0-3",
  "4-6",
  "4-7",
  "7-9",
  "8-12",
  "10-13",
  "14-18",
  "Adult",
  "College",
] as const;
export type AgeBand = (typeof AGE_BANDS)[number];
export const DEFAULT_AGE_BAND: AgeBand = "4-7";

export interface AgeBandPreset {
  kindLabel: string;
  trim: TrimId;
  pageCount: number;
  defaultLayout: PageLayout;
  defaultFontSize: FontSize;
}

export const AGE_BAND_PRESETS: Record<AgeBand, AgeBandPreset> = {
  "0-3": { kindLabel: "Picture-Led", trim: "square-8x8", pageCount: 12, defaultLayout: "art-top", defaultFontSize: "lg" },
  "4-6": { kindLabel: "Picture-Led", trim: "square-8x8", pageCount: 12, defaultLayout: "art-top", defaultFontSize: "md" },
  "4-7": { kindLabel: "Picture-Led", trim: "square-8x8", pageCount: 12, defaultLayout: "art-top", defaultFontSize: "md" },
  "7-9": { kindLabel: "Middle-Grade", trim: "trade-6x9", pageCount: 16, defaultLayout: "side-by-side", defaultFontSize: "md" },
  "8-12": { kindLabel: "Middle-Grade", trim: "trade-6x9", pageCount: 16, defaultLayout: "side-by-side", defaultFontSize: "md" },
  "10-13": { kindLabel: "Middle-Grade", trim: "trade-6x9", pageCount: 16, defaultLayout: "side-by-side", defaultFontSize: "md" },
  "14-18": { kindLabel: "Chapter Book", trim: "trade-6x9", pageCount: 20, defaultLayout: "text-only", defaultFontSize: "md" },
  "Adult": { kindLabel: "Chapter Book", trim: "trade-6x9", pageCount: 20, defaultLayout: "text-only", defaultFontSize: "md" },
  "College": { kindLabel: "Chapter Book", trim: "trade-6x9", pageCount: 20, defaultLayout: "text-only", defaultFontSize: "md" },
};

export function ageBandPreset(ageBand: string): AgeBandPreset {
  return (AGE_BAND_PRESETS as Record<string, AgeBandPreset>)[ageBand] ?? AGE_BAND_PRESETS[DEFAULT_AGE_BAND];
}

export function ageBandLabel(ageBand: string): string {
  return /^[0-9]/.test(ageBand) ? `Ages ${ageBand}` : ageBand;
}

export function trimAspectRatio(trim: string): string {
  switch (trim) {
    case "portrait-8.5x11":
      return "8.5 / 11";
    case "trade-6x9":
      return "6 / 9";
    default:
      return "1 / 1";
  }
}

/** Default trim size. Multi-trim supports square, portrait, and trade sizes. */
export const FIXED_TRIM_ID: TrimId = "square-8x8";
export const FIXED_TRIM_LABEL = "Square 8\u00d78 in";

export const PAGE_COUNT_MIN = 4;
export const PAGE_COUNT_MAX = 64;
export const PAGE_COUNT_DEFAULT = 8;
export const TITLE_MAX_CHARS = 120;
export const AUTHOR_MAX_CHARS = 120;
export const IMAGE_ALT_MAX_CHARS = 240;

export type PlainManuscriptSplitMode = "blank-lines" | "divider";

export interface BundlePageSummary {
  position: number;
  text_bytes: number;
  text_preview: string;
  has_art_note: boolean;
  image_filename: string | null;
  image_sha256: string | null;
  image_thumbnail_data_uri: string | null;
  image_dimensions: [number, number] | null;
  audio_filename: string | null;
  audio_sha256: string | null;
}

export interface BundleInspectionReport {
  /** Explicit source text only; absent for older review builds. */
  credits?: string;
  dedication?: string;
  cover_alt?: string;
  bundle_token: string;
  bundle_sha256: string;
  source_label: string;
  title: string;
  author: string;
  raw_audience: string;
  resolved_age_band: string;
  trim: string;
  content_notice: string;
  rights_status: string;
  rights_warning: string;
  is_publication_cleared: boolean;
  duplicate_of_existing_book: boolean;
  existing_duplicate_book_ids: string[];
  page_count: number;
  cover_present: boolean;
  cover_filename: string | null;
  cover_sha256: string | null;
  cover_thumbnail_data_uri: string | null;
  cover_dimensions: [number, number] | null;
  matched_image_pages: number[];
  missing_image_pages: number[];
  matched_audio_pages: number[];
  missing_audio_pages: number[];
  duplicate_image_errors: string[];
  validation_errors: string[];
  manuscript_split_notice: string | null;
  is_complete_illustrated_book: boolean;
  can_commit: boolean;
  pages: BundlePageSummary[];
}

export interface EpubFidelityChecklist {
  has_cover: boolean;
  toc_entries: number;
  chapters: number;
  headings: number;
  bold_runs: number;
  italic_runs: number;
  inline_images: number;
  captions: number;
  footnotes: number;
  page_breaks: number;
  fixed_layout: boolean;
}

export interface EpubPreviewPage {
  position: number;
  chapter_title: string | null;
  original_excerpt: string;
  pagemaster_text: string;
  layout: string;
  wrap_hint: boolean;
  caption: string;
  image_alt: string;
  image_thumbnail_data_uri: string | null;
  has_footnotes: boolean;
}

export interface EpubFidelityReport {
  import_token: string;
  archive_sha256: string;
  title: string;
  author: string;
  language: string | null;
  rights_statement: string | null;
  trim: string;
  age_band: string;
  is_fixed_layout: boolean;
  checklist: EpubFidelityChecklist;
  warnings: string[];
  pages: EpubPreviewPage[];
  can_commit: boolean;
}

export interface EpubCommitOverrides {
  title?: string | null;
  author?: string | null;
  age_band?: string | null;
  trim?: string | null;
}

export type KokoroPrepareStatus = "hit" | "ready" | "cancelled" | "skipped";

export interface KokoroPrepareResult {
  status: KokoroPrepareStatus;
  book_id: string;
  page_id: string | null;
  cache_key: string | null;
  elapsed_ms: number;
  timing_mode: string | null;
  cache_hit: boolean;
  reason: string | null;
}

export interface KokoroCacheStats {
  entries: number;
  total_bytes: number;
  max_bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  cache_dir: string;
}
