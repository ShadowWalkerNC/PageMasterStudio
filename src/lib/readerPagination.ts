import { parseStoryBlocks } from "./richtext";
import type { PublicationPage } from "./types";
import { splitRunPreservingSpaces, type RunPart } from "./wordNarration";

export interface RenderRun {
  kind: "plain" | "bold" | "italic";
  parts: RunPart[];
}

export interface RenderBlock {
  type: "heading" | "paragraph";
  runs: RenderRun[];
}

export interface ReaderSlot {
  slotIndex: number;
  kind: "cover" | "page-slice";
  /** 0 for cover, 1..N for source page position */
  pageIndex: number;
  pageId: string;
  page: PublicationPage | null;
  sliceIndex: number;
  sliceCount: number;
  startWordIndex: number;
  endWordIndex: number;
  showArt: boolean;
  locator: string;
  blocks: RenderBlock[];
}

export interface SpreadPair {
  kind: "cover" | "single" | "spread";
  leftSlot: number;
  rightSlot: number | null;
}

export interface BookmarkLocator {
  pageId?: string | null;
  pagePosition?: number | null;
  wordIndex?: number | null;
}

/**
 * Parse a page's raw story text into formatted blocks where every word carries
 * its exact page-level narration `index` matching `collectPageWords`.
 */
export function buildPageRenderBlocks(text: string): {
  blocks: RenderBlock[];
  wordCount: number;
} {
  let next = 0;
  const blocks: RenderBlock[] = parseStoryBlocks(text).map((b) => ({
    type: b.type,
    runs: b.runs.map((r) => {
      const parts = splitRunPreservingSpaces(r.text, next);
      for (const p of parts) {
        if (p.kind === "word") next += 1;
      }
      return { kind: r.kind, parts };
    }),
  }));
  return { blocks, wordCount: next };
}

/**
 * Slice formatted blocks to include strictly words in `[startWord, endWord)` while
 * preserving exact wording, order, formatting runs, and original word indices.
 */
export function sliceRenderBlocks(
  blocks: RenderBlock[],
  startWord: number,
  endWord: number,
): RenderBlock[] {
  if (endWord <= startWord) return [];
  const out: RenderBlock[] = [];
  for (const block of blocks) {
    const runs: RenderRun[] = [];
    for (const run of block.runs) {
      let seenInRange = false;
      const parts: RunPart[] = [];
      for (let i = 0; i < run.parts.length; i += 1) {
        const part = run.parts[i];
        if (part.kind === "word") {
          if (part.index >= startWord && part.index < endWord) {
            parts.push(part);
            seenInRange = true;
          }
        } else if (seenInRange) {
          // Keep whitespace/punctuation only if another in-range word follows in this block.
          const hasNextWord = hasWordInRangeAfter(block.runs, run, i + 1, startWord, endWord);
          if (hasNextWord) {
            parts.push(part);
          }
        }
      }
      if (parts.length > 0) {
        runs.push({ kind: run.kind, parts });
      }
    }
    if (runs.length > 0) {
      // Trim leading whitespace before first word of a sliced block
      const firstRun = runs[0];
      while (firstRun.parts.length > 0 && firstRun.parts[0].kind !== "word") {
        firstRun.parts.shift();
      }
      // Also strip trailing whitespace after the last word of a sliced block
      const lastRun = runs[runs.length - 1];
      while (lastRun.parts.length > 0 && lastRun.parts[lastRun.parts.length - 1].kind !== "word") {
        lastRun.parts.pop();
      }
      const cleaned = runs.filter((r) => r.parts.length > 0);
      if (cleaned.length > 0) {
        out.push({ type: block.type, runs: cleaned });
      }
    }
  }
  return out;
}

function hasWordInRangeAfter(
  allRuns: RenderRun[],
  currentRun: RenderRun,
  partStartIdx: number,
  startWord: number,
  endWord: number,
): boolean {
  let pastCurrent = false;
  for (const r of allRuns) {
    if (r === currentRun) {
      pastCurrent = true;
      for (let j = partStartIdx; j < r.parts.length; j += 1) {
        const p = r.parts[j];
        if (p.kind === "word" && p.index >= startWord && p.index < endWord) return true;
      }
    } else if (pastCurrent) {
      for (const p of r.parts) {
        if (p.kind === "word" && p.index >= startWord && p.index < endWord) return true;
      }
    }
  }
  return false;
}

/**
 * Flatten source pages into viewport-fitted slices. When `sliceRangesByPage` is
 * omitted or does not contain a page id, the page stays a single slice (used in
 * headless/test environments without DOM layout measurement).
 */
export function buildReaderSlots(
  pages: PublicationPage[],
  renderBlocksByPage: Record<string, { blocks: RenderBlock[]; wordCount: number }>,
  sliceRangesByPage?: Record<string, Array<[number, number]>>,
): ReaderSlot[] {
  const slots: ReaderSlot[] = [
    {
      slotIndex: 0,
      kind: "cover",
      pageIndex: 0,
      pageId: "cover",
      page: null,
      sliceIndex: 0,
      sliceCount: 1,
      startWordIndex: 0,
      endWordIndex: 0,
      showArt: false,
      locator: "p0:cover#w0",
      blocks: [],
    },
  ];

  let nextSlotIndex = 1;
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    const pageIndex = i + 1;
    const parsed = renderBlocksByPage[page.id] ?? buildPageRenderBlocks(page.text);
    const totalWords = parsed.wordCount;
    const measuredRanges = sliceRangesByPage?.[page.id];
    const ranges: Array<[number, number]> =
      measuredRanges && measuredRanges.length > 0
        ? measuredRanges
        : [[0, totalWords]];
    const sliceCount = ranges.length;

    for (let s = 0; s < sliceCount; s += 1) {
      const [startW, endW] = ranges[s];
      const blocks =
        sliceCount === 1
          ? parsed.blocks
          : sliceRenderBlocks(parsed.blocks, startW, endW);
      slots.push({
        slotIndex: nextSlotIndex,
        kind: "page-slice",
        pageIndex,
        pageId: page.id,
        page,
        sliceIndex: s,
        sliceCount,
        startWordIndex: startW,
        endWordIndex: endW,
        showArt: s === 0,
        locator: `p${pageIndex}:${page.id}#w${startW}`,
        blocks,
      });
      nextSlotIndex += 1;
    }
  }
  return slots;
}

/**
 * Resolve a saved bookmark locator back to the exact slotIndex even after resize
 * or font-size changes re-slice the book.
 */
export function resolveSlotForLocator(
  slots: ReaderSlot[],
  locator: BookmarkLocator | null | undefined,
): number {
  if (!locator || slots.length === 0) return 0;
  const pageId = locator.pageId?.trim() || "";
  const pagePosition = typeof locator.pagePosition === "number" ? locator.pagePosition : 0;
  const wordIndex = typeof locator.wordIndex === "number" && locator.wordIndex >= 0
    ? locator.wordIndex
    : 0;

  if (pageId === "cover" || (pagePosition <= 0 && !pageId)) return 0;

  const byId = pageId
    ? slots.filter((s) => s.kind === "page-slice" && s.pageId === pageId)
    : [];
  const candidates =
    byId.length > 0
      ? byId
      : pagePosition >= 1
        ? slots.filter((s) => s.kind === "page-slice" && s.pageIndex === pagePosition)
        : [];
  if (candidates.length === 0) return 0;

  const containing = candidates.find(
    (s) =>
      wordIndex >= s.startWordIndex &&
      (wordIndex < s.endWordIndex || s.sliceIndex === s.sliceCount - 1),
  );
  return (containing ?? candidates[0]).slotIndex;
}

export function computeSpreadPair(
  slotIndex: number,
  totalSlots: number,
  spreadMode: boolean,
): SpreadPair {
  const maxSlot = Math.max(0, totalSlots);
  const clamped = Math.min(Math.max(0, slotIndex), maxSlot);
  if (clamped === 0 || maxSlot === 0) {
    return { kind: "cover", leftSlot: 0, rightSlot: null };
  }
  if (!spreadMode) {
    return { kind: "single", leftSlot: clamped, rightSlot: null };
  }
  const leftSlot = clamped % 2 === 1 ? clamped : clamped - 1;
  const rightSlot = leftSlot + 1 <= maxSlot ? leftSlot + 1 : null;
  return { kind: "spread", leftSlot, rightSlot };
}

export function nextStepSlot(
  slotIndex: number,
  totalSlots: number,
  spreadMode: boolean,
): number {
  const maxSlot = Math.max(0, totalSlots);
  const clamped = Math.min(Math.max(0, slotIndex), maxSlot);
  if (maxSlot === 0) return 0;
  if (!spreadMode) {
    return Math.min(maxSlot, clamped + 1);
  }
  if (clamped === 0) return Math.min(maxSlot, 1);
  const leftSlot = clamped % 2 === 1 ? clamped : clamped - 1;
  if (leftSlot + 2 <= maxSlot) {
    return leftSlot + 2;
  }
  return clamped;
}

export function prevStepSlot(slotIndex: number, spreadMode: boolean): number {
  const clamped = Math.max(0, slotIndex);
  if (clamped === 0) return 0;
  if (!spreadMode) {
    return clamped - 1;
  }
  if (clamped <= 2) return 0;
  const leftSlot = clamped % 2 === 1 ? clamped : clamped - 1;
  return Math.max(1, leftSlot - 2);
}

export function isAtLastStep(
  slotIndex: number,
  totalSlots: number,
  spreadMode: boolean,
): boolean {
  return nextStepSlot(slotIndex, totalSlots, spreadMode) === Math.min(Math.max(0, slotIndex), Math.max(0, totalSlots));
}

function formatSliceTag(slot: ReaderSlot): string {
  if (slot.sliceCount <= 1) return `${slot.pageIndex}`;
  return `${slot.pageIndex} (${slot.sliceIndex + 1}/${slot.sliceCount})`;
}

export function formatReaderPositionLabel(
  slots: ReaderSlot[],
  slotIndex: number,
  pageCount: number,
  spreadMode: boolean,
): string {
  const maxSlot = Math.max(0, slots.length - 1);
  const clamped = Math.min(Math.max(0, slotIndex), maxSlot);
  const pair = computeSpreadPair(clamped, maxSlot, spreadMode);
  if (pair.kind === "cover") return "Cover";
  const left = slots[pair.leftSlot];
  if (!left) return "Cover";
  if (pair.kind === "single" || pair.rightSlot === null) {
    return `Page ${formatSliceTag(left)} of ${pageCount}`;
  }
  const right = slots[pair.rightSlot];
  if (!right) {
    return `Page ${formatSliceTag(left)} of ${pageCount}`;
  }
  return `Pages ${formatSliceTag(left)}–${formatSliceTag(right)} of ${pageCount}`;
}

/**
 * Extract plain words in order from rendered blocks (used by tests and word checks).
 */
export function extractWordsFromRenderBlocks(blocks: RenderBlock[]): string[] {
  const words: string[] = [];
  for (const b of blocks) {
    for (const r of b.runs) {
      for (const p of r.parts) {
        if (p.kind === "word") words.push(p.word);
      }
    }
  }
  return words;
}
