import type { Book, BookWithPages, Page } from "./types";
import { containsMarkup } from "./validation";
import { composeArtDirectionSheet, presetById, type StyleBoardId } from "./illustrationStyleBoard";

export interface PersonalizedArtProfile {
  stylePresetId: StyleBoardId;
  visualName: string;
  appearance: string;
  wardrobe: string;
  theme: string;
}

/** Local art-direction notes only. A visual name is not a manuscript substitution. */
export function buildPersonalizedArtProfile(profile: PersonalizedArtProfile): string {
  if (!presetById(profile.stylePresetId)) throw new Error("Select an existing art style.");
  const clean = (raw: string, max: number, label: string) => {
    const value = raw.replace(/\s+/g, " ").trim();
    if (containsMarkup(value) || value.length > max) {
      throw new Error(`${label} must be plain text (${max} characters or fewer).`);
    }
    return value;
  };
  const visualName = clean(profile.visualName, 60, "Visual name");
  const appearance = clean(profile.appearance, 100, "Appearance");
  const wardrobe = clean(profile.wardrobe, 80, "Wardrobe");
  const theme = clean(profile.theme, 100, "Visual theme");
  const characters = [
    visualName && `Visual name: ${visualName}`,
    appearance && `Appearance: ${appearance}`,
    wardrobe && `Wardrobe: ${wardrobe}`,
  ].filter(Boolean).join(" | ");
  return composeArtDirectionSheet({
    stylePresetId: profile.stylePresetId,
    characters,
    scenery: theme,
  });
}

export interface PersonalizationPlan {
  title: string;
  author: string;
  age_band: Book["age_band"];
  trim: Book["trim"];
  cover_color: string;
  cover_alt: string;
  dedication: string;
  credits: string;
  pages: Array<{
    sourcePageId: string;
    position: number;
    text: string;
    text_align: Page["text_align"];
    font_size: Page["font_size"];
    layout: Page["layout"];
    image_alt: string;
    caption: string;
    image_fit: Page["image_fit"];
  }>;
  replacedCount: number;
  slotsUsed: string[];
}

const SLOT_REGEX = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,39})\s*\}\}/g;

/**
 * Normalize a placeholder token key to uppercase snake form (e.g. "child_name" -> "CHILD_NAME").
 */
export function normalizeSlotKey(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Find unique explicit `{{SLOT_NAME}}` placeholders across book metadata and pages.
 * Always includes `CHILD_NAME` as an optional default slot if none are present so
 * parents/authors can personalize the dedication even on un-templated stories.
 */
export function extractTemplateSlots(
  book: Pick<Book, "title" | "dedication" | "credits"> & { cover_alt?: string },
  pages: Array<Pick<Page, "text" | "caption"> & { image_alt?: string }>,
): string[] {
  const found = new Set<string>();
  const scan = (s: string | null | undefined) => {
    if (!s) return;
    SLOT_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SLOT_REGEX.exec(s)) !== null) {
      found.add(normalizeSlotKey(m[1]));
    }
  };
  scan(book.title);
  scan(book.cover_alt);
  scan(book.dedication);
  scan(book.credits);
  for (const p of pages) {
    scan(p.text);
    scan(p.image_alt);
    scan(p.caption);
  }
  if (found.size === 0) {
    return ["CHILD_NAME"];
  }
  return Array.from(found);
}

/**
 * Strictly replace explicit `{{SLOT_NAME}}` placeholders using user-provided values.
 * Every other author word, line break, and punctuation mark is preserved verbatim.
 */
export function applyPersonalization(
  text: string,
  values: Record<string, string>,
): { text: string; replacements: number } {
  const normalizedMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    const trimmed = String(v ?? "").trim();
    if (trimmed) normalizedMap[normalizeSlotKey(k)] = trimmed;
  }
  let replacements = 0;
  const out = text.replace(SLOT_REGEX, (fullMatch, rawKey: string) => {
    const key = normalizeSlotKey(rawKey);
    if (Object.prototype.hasOwnProperty.call(normalizedMap, key)) {
      replacements += 1;
      return normalizedMap[key];
    }
    return fullMatch;
  });
  return { text: out, replacements };
}

/**
 * Build a pure creation plan for a SEPARATE private local personalized gift copy.
 * Never mutates the source master template book or pages.
 */
export function buildPersonalizedEditionPlan(
  source: BookWithPages,
  input: {
    editionTitle: string;
    slotValues: Record<string, string>;
    dedicationNote?: string;
  },
): PersonalizationPlan {
  let replacedCount = 0;
  const apply = (s: string) => {
    const r = applyPersonalization(s, input.slotValues);
    replacedCount += r.replacements;
    return r.text;
  };

  const slotsUsed = Object.entries(input.slotValues)
    .filter(([, v]) => String(v ?? "").trim().length > 0)
    .map(([k]) => normalizeSlotKey(k));

  const titleApplied = input.editionTitle.trim()
    ? apply(input.editionTitle.trim())
    : apply(source.book.title);

  const customDedication = (input.dedicationNote ?? "").trim();
  const dedication = customDedication
    ? apply(customDedication)
    : source.book.dedication.trim()
      ? apply(source.book.dedication)
      : slotsUsed.includes("CHILD_NAME") && input.slotValues.CHILD_NAME?.trim()
        ? `A private gift edition made for ${input.slotValues.CHILD_NAME.trim()}.`
        : "";

  const baseCredits = apply(source.book.credits || "");
  const editionTag = "Private local personalized edition (kept on this computer; master template unchanged).";
  const credits = baseCredits.trim()
    ? `${baseCredits.trim()}\n${editionTag}`
    : editionTag;

  const pages = [...source.pages]
    .sort((a, b) => a.position - b.position)
    .map((p) => ({
      sourcePageId: p.id,
      position: p.position,
      text: apply(p.text),
      text_align: p.text_align,
      font_size: p.font_size,
      layout: p.layout,
      image_alt: apply(p.image_alt),
      caption: apply(p.caption),
      image_fit: p.image_fit,
    }));

  return {
    title: titleApplied.slice(0, 120),
    author: source.book.author,
    age_band: source.book.age_band,
    trim: source.book.trim,
    cover_color: source.book.cover_color,
    cover_alt: apply(source.book.cover_alt),
    dedication,
    credits,
    pages,
    replacedCount,
    slotsUsed,
  };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Pure FIPS 180-4 SHA-256 over UTF-8 bytes (zero external dependencies). */
export function sha256HexUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(totalLen - 8, hi, false);
  view.setUint32(totalLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let hh = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + hh) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Canonical SHA-256 revision digest matching Rust `db::compute_master_revision` byte-for-byte.
 */
export function computeMasterRevision(source: BookWithPages): string {
  const enc = new TextEncoder();
  const parts: string[] = [];
  const push = (val: string) => {
    parts.push(`${enc.encode(val).length}:${val}\n`);
  };
  const { book } = source;
  push("pagemaster-master-rev-v1");
  push(book.id);
  push(book.title);
  push(book.author);
  push(book.age_band);
  push(String(book.page_count));
  push(book.trim);
  push(book.cover_color);
  push(book.cover_image ?? "");
  push(book.cover_alt);
  push(book.dedication);
  push(book.credits);
  push(book.is_sample ? "1" : "0");
  push(book.updated_at);
  const sorted = [...source.pages].sort((a, b) => a.position - b.position);
  push(String(sorted.length));
  for (const p of sorted) {
    push(p.id);
    push(String(p.position));
    push(p.text);
    push(p.text_align);
    push(p.font_size);
    push(p.layout);
    push(p.image_file ?? "");
    push(p.image_alt);
    push(p.caption);
    push(p.image_fit);
    push(p.audio_file ?? "");
  }
  return sha256HexUtf8(parts.join(""));
}
