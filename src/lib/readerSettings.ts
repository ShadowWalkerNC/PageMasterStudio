/**
 * Persisted quiet reader display settings: type scale, desk theme, art wrap,
 * and audience mode (auto / kids / advanced).
 * Stored in one localStorage record with validation on load.
 */

export type DeskTheme = "paper" | "cream" | "dark";
export type AudienceMode = "auto" | "kids" | "advanced";

export interface ReaderSettings {
  typeScale: number;
  deskTheme: DeskTheme;
  wrapArt: boolean;
  audienceMode: AudienceMode;
}

export const READER_SETTINGS_KEY = "pagemaster.readerSettings.v1";
export const TYPE_SCALE_MIN = 0.9;
export const TYPE_SCALE_MAX = 1.4;
export const TYPE_SCALE_STEP = 0.1;
export const DEFAULT_SETTINGS: ReaderSettings = {
  typeScale: 1,
  deskTheme: "paper",
  wrapArt: false,
  audienceMode: "auto",
};

export const DESK_THEMES: Array<{ id: DeskTheme; label: string }> = [
  { id: "paper", label: "Light" },
  { id: "cream", label: "Sepia" },
  { id: "dark", label: "Dark" },
];

export function isKidsAgeBand(ageBand: string): boolean {
  const band = ageBand.replace(/[–—]/g, "-");
  return band === "0-3" || band === "4-6" || band === "4-7" || band === "7-9";
}

export function kidsBaseScale(ageBand: string): number {
  const band = ageBand.replace(/[–—]/g, "-");
  if (band === "0-3") return 1.22;
  if (band === "4-6" || band === "4-7") return 1.15;
  if (band === "7-9") return 1.08;
  return 1.0;
}

export function isDeskTheme(value: unknown): value is DeskTheme {
  return value === "paper" || value === "cream" || value === "dark";
}

export function isAudienceMode(value: unknown): value is AudienceMode {
  return value === "auto" || value === "kids" || value === "advanced";
}

export function resolveKidsMode(ageBand: string, mode: AudienceMode): boolean {
  if (mode === "kids") return true;
  if (mode === "advanced") return false;
  return isKidsAgeBand(ageBand);
}

export function clampTypeScale(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SETTINGS.typeScale;
  const rounded = Math.round(value * 10) / 10;
  return Math.min(TYPE_SCALE_MAX, Math.max(TYPE_SCALE_MIN, rounded));
}

export function parseSettings(raw: string | null | undefined): ReaderSettings {
  if (typeof raw !== "string" || raw.trim() === "") return { ...DEFAULT_SETTINGS };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  if (!data || typeof data !== "object") return { ...DEFAULT_SETTINGS };
  const { typeScale, deskTheme, wrapArt, audienceMode } = data as {
    typeScale?: unknown;
    deskTheme?: unknown;
    wrapArt?: unknown;
    audienceMode?: unknown;
  };
  return {
    typeScale: typeof typeScale === "number" ? clampTypeScale(typeScale) : DEFAULT_SETTINGS.typeScale,
    deskTheme: isDeskTheme(deskTheme) ? deskTheme : DEFAULT_SETTINGS.deskTheme,
    wrapArt: typeof wrapArt === "boolean" ? wrapArt : DEFAULT_SETTINGS.wrapArt,
    audienceMode: isAudienceMode(audienceMode) ? audienceMode : DEFAULT_SETTINGS.audienceMode,
  };
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function loadSettings(): ReaderSettings {
  const store = storage();
  if (!store) return { ...DEFAULT_SETTINGS };
  try {
    return parseSettings(store.getItem(READER_SETTINGS_KEY));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: ReaderSettings): void {
  const store = storage();
  if (!store) return;
  const clean: ReaderSettings = {
    typeScale: clampTypeScale(settings.typeScale),
    deskTheme: isDeskTheme(settings.deskTheme) ? settings.deskTheme : DEFAULT_SETTINGS.deskTheme,
    wrapArt: typeof settings.wrapArt === "boolean" ? settings.wrapArt : DEFAULT_SETTINGS.wrapArt,
    audienceMode: isAudienceMode(settings.audienceMode)
      ? settings.audienceMode
      : DEFAULT_SETTINGS.audienceMode,
  };
  try {
    store.setItem(READER_SETTINGS_KEY, JSON.stringify(clean));
  } catch {
    // Private mode: settings apply for this session only.
  }
}
