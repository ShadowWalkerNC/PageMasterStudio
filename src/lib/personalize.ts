import type { Book, BookWithPages, Page } from "./types";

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
export function extractTemplateSlots(book: Pick<Book, "title" | "dedication" | "credits">, pages: Array<Pick<Page, "text" | "caption">>): string[] {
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
  scan(book.dedication);
  scan(book.credits);
  for (const p of pages) {
    scan(p.text);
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
