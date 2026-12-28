/**
 * Five-age original Illustration Studio style board presets and structured
 * Character / Scenery / Emotional Color Script serializer.
 *
 * Stores cleanly inside the existing 1,000-character `character_sheet` and
 * per-page `prompt_text` fields — zero SQLite schema migration required,
 * zero external network calls, and zero AI story authoring.
 */

export type StyleBoardId = "4-6" | "7-9" | "10-13" | "14-18" | "Adult";

export interface AgeStyleBoardPreset {
  id: StyleBoardId;
  ageLabel: string;
  title: string;
  summary: string;
  direction: string;
  palette: string;
  composition: string;
  swatches: readonly [string, string, string, string];
}

export const CHARACTER_SHEET_MAX_CHARS = 1000;
export const SCENE_PROMPT_MAX_CHARS = 1000;

export const AGE_STYLE_BOARD_PRESETS: readonly AgeStyleBoardPreset[] = [
  {
    id: "4-6",
    ageLabel: "Ages 4–6",
    title: "Warm Clear Bold Silhouettes",
    summary: "Friendly shapes, warm daylight, and instant silhouette readability.",
    direction:
      "Warm, clear, bold silhouettes with soft rounded edges and uncluttered focal points.",
    palette: "Honey gold, sage green, soft sky blue, warm cream.",
    composition: "Open negative space for large readable story text; one clear action per spread.",
    swatches: ["#f2c16b", "#7ca37a", "#89b7d6", "#faf2e1"],
  },
  {
    id: "7-9",
    ageLabel: "Ages 7–9",
    title: "Earth-Tone Emotion",
    summary: "Expressive faces and grounded storybook warmth with rich earth tones.",
    direction:
      "Earth-tone emotion with hand-inked texture, expressive posture, and gentle directional light.",
    palette: "Terracotta, moss, warm ochre, deep walnut.",
    composition: "Clear foreground/midground depth with calm sky or margin zones for dialogue.",
    swatches: ["#b85d3b", "#5c7a52", "#d4a14c", "#4b382a"],
  },
  {
    id: "10-13",
    ageLabel: "Ages 10–13",
    title: "Layered Depth",
    summary: "Atmospheric adventure scenes with layered foreground, midground, and distance.",
    direction:
      "Layered depth with rich atmospheric perspective, dramatic light beams, and textured environments.",
    palette: "Slate teal, weathered bronze, pine shadow, lantern amber.",
    composition: "Multi-plane framing leading the eye across the full spread; balanced quiet corners.",
    swatches: ["#376470", "#9c7444", "#2c463d", "#e0a14d"],
  },
  {
    id: "14-18",
    ageLabel: "YA (14–18)",
    title: "Subtle Tension",
    summary: "Restrained lighting, tonal contrast, and quiet emotional stakes.",
    direction:
      "Subtle tension using restrained contrast, rim lighting, muted natural textures, and thoughtful framing.",
    palette: "Charcoal blue, dusty ember, stone mist, muted copper.",
    composition: "Cinematic asymmetric framing with negative space that supports reflective mood.",
    swatches: ["#364454", "#8a4f42", "#9aa3a8", "#a47451"],
  },
  {
    id: "Adult",
    ageLabel: "Adult",
    title: "Natural Adult Realism",
    summary: "Authentic light, natural proportions, and understated documentary realism.",
    direction:
      "Natural adult realism with faithful proportions, authentic daylight, and understated brushwork.",
    palette: "Raw linen, olive stone, warm umber, overcast slate.",
    composition: "Balanced editorial framing with generous breathing room and timeless restraint.",
    swatches: ["#d8ccb8", "#6f705b", "#6e513e", "#69737b"],
  },
];

export const EMOTIONAL_COLOR_BEATS = [
  "Warm & Safe (amber daylight)",
  "Curious & Bright (clear teal/gold)",
  "Quiet Wonder (soft twilight blue)",
  "Gentle Tension (cool slate + rim light)",
  "Joyful Resolution (open sunlit cream)",
] as const;

export function presetById(id: string | null | undefined): AgeStyleBoardPreset | undefined {
  return AGE_STYLE_BOARD_PRESETS.find((p) => p.id === id);
}

/** Match canonical and legacy age bands to the closest style board preset. */
export function presetForAgeBand(ageBand: string | null | undefined): AgeStyleBoardPreset {
  const norm = String(ageBand ?? "")
    .trim()
    .replace(/[\u2013\u2014]/g, "-")
    .toLowerCase();
  if (!norm || norm === "0-3" || norm === "4-6" || norm === "4-7") {
    return AGE_STYLE_BOARD_PRESETS[0];
  }
  if (norm === "7-9" || norm === "8-12") {
    return AGE_STYLE_BOARD_PRESETS[1];
  }
  if (norm === "10-12" || norm === "10-13") {
    return AGE_STYLE_BOARD_PRESETS[2];
  }
  if (norm === "14-18" || norm === "ya" || norm.includes("teen")) {
    return AGE_STYLE_BOARD_PRESETS[3];
  }
  if (norm === "adult" || norm === "college") {
    return AGE_STYLE_BOARD_PRESETS[4];
  }
  return AGE_STYLE_BOARD_PRESETS[0];
}

export interface ArtDirectionParts {
  stylePresetId: StyleBoardId | null;
  styleLine: string;
  characters: string;
  scenery: string;
  colorScript: string;
  freeform: string;
}

const STYLE_PREFIX = "Style:";
const CHAR_PREFIX = "Characters:";
const SCENERY_PREFIX = "Scenery:";
const COLOR_PREFIX = "Color Script:";

function cleanLine(val: string): string {
  return val.replace(/\s+/g, " ").trim();
}

export function composeArtDirectionSheet(input: {
  stylePresetId?: StyleBoardId | null;
  characters?: string;
  scenery?: string;
  colorScript?: string;
  extraNotes?: string;
}): string {
  const lines: string[] = [];
  const preset = input.stylePresetId ? presetById(input.stylePresetId) : undefined;
  if (preset) {
    lines.push(
      `${STYLE_PREFIX} [${preset.id}] ${preset.title} — ${preset.direction} Palette: ${preset.palette}`,
    );
  }
  const chars = cleanLine(input.characters ?? "");
  if (chars) lines.push(`${CHAR_PREFIX} ${chars}`);
  const scenery = cleanLine(input.scenery ?? "");
  if (scenery) lines.push(`${SCENERY_PREFIX} ${scenery}`);
  const color = cleanLine(input.colorScript ?? "");
  if (color) lines.push(`${COLOR_PREFIX} ${color}`);
  const extra = cleanLine(input.extraNotes ?? "");
  if (extra) lines.push(extra);

  const joined = lines.join("\n");
  if (joined.length <= CHARACTER_SHEET_MAX_CHARS) return joined;
  return joined.slice(0, CHARACTER_SHEET_MAX_CHARS).trimEnd();
}

export function parseArtDirectionSheet(raw: string | null | undefined): ArtDirectionParts {
  const parts: ArtDirectionParts = {
    stylePresetId: null,
    styleLine: "",
    characters: "",
    scenery: "",
    colorScript: "",
    freeform: "",
  };
  const extra: string[] = [];
  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(STYLE_PREFIX)) {
      parts.styleLine = line.slice(STYLE_PREFIX.length).trim();
      const m = parts.styleLine.match(/^\[([^\]]+)\]/);
      const matched = m ? presetById(m[1]) : undefined;
      if (matched) parts.stylePresetId = matched.id;
    } else if (line.startsWith(CHAR_PREFIX)) {
      parts.characters = line.slice(CHAR_PREFIX.length).trim();
    } else if (line.startsWith(SCENERY_PREFIX)) {
      parts.scenery = line.slice(SCENERY_PREFIX.length).trim();
    } else if (line.startsWith(COLOR_PREFIX)) {
      parts.colorScript = line.slice(COLOR_PREFIX.length).trim();
    } else {
      extra.push(line);
    }
  }
  parts.freeform = extra.join("\n");
  return parts;
}

export function appendSceneColorBeat(existingPrompt: string, moodBeat: string): string {
  const mood = cleanLine(moodBeat);
  if (!mood) return String(existingPrompt ?? "").slice(0, SCENE_PROMPT_MAX_CHARS);
  const tag = `Mood/Color: ${mood}`;
  const keptLines = String(existingPrompt ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("Mood/Color:"));
  const combined = [...keptLines, tag].join("\n");
  if (combined.length <= SCENE_PROMPT_MAX_CHARS) return combined;
  const budget = Math.max(0, SCENE_PROMPT_MAX_CHARS - tag.length - 1);
  if (budget === 0) return tag.slice(0, SCENE_PROMPT_MAX_CHARS);
  return `${keptLines.join("\n").slice(0, budget).trimEnd()}\n${tag}`;
}
