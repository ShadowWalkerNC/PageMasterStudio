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

/**
 * Slot-array aware backward step. In spread mode it always lands on the left leaf of the
 * strictly previous spread (cover when already on the first spread), regardless of which
 * leaf holds focus and however many slices a source page was split into. In single mode it
 * steps exactly one slot back. The result is always clamped to the real `slots` bounds, so
 * a transient re-slice can never leave a backward turn on the spread it started from.
 */
export function prevDistinctSpreadStep(
  slots: ReaderSlot[],
  currentSlotIndex: number,
  spreadMode: boolean,
): number {
  if (slots.length === 0) return 0;
  const maxSlot = slots.length - 1;
  const raw = Number.isFinite(currentSlotIndex) ? Math.floor(currentSlotIndex) : 0;
  const cur = Math.min(Math.max(0, raw), maxSlot);
  if (cur === 0) return 0;
  if (!spreadMode) return cur - 1;
  const leftSlot = cur % 2 === 1 ? cur : cur - 1;
  if (leftSlot <= 1) return 0;
  return Math.min(maxSlot, Math.max(1, leftSlot - 2));
}

export interface ExplicitFocusAnchor {
  pageId: string;
  pagePosition: number;
  wordIndex: number;
}

/**
 * Resolve an explicit user focus anchor back to a slot after any repagination or reflow.
 * Exact `pageId` + `wordIndex` slice wins; only when the page id no longer exists does it
 * fall back to `pagePosition`, and only when that is gone too does it return the cover (0).
 * A `null` anchor or the cover anchor resolves to 0.
 */
export function preserveExplicitFocusLocator(
  slots: ReaderSlot[],
  anchor: ExplicitFocusAnchor | null | undefined,
): number {
  if (!anchor || slots.length === 0) return 0;
  const pageId = anchor.pageId?.trim() ?? "";
  if (pageId === "cover") return 0;
  const wordIndex =
    typeof anchor.wordIndex === "number" && Number.isFinite(anchor.wordIndex) && anchor.wordIndex >= 0
      ? anchor.wordIndex
      : 0;
  const pageSlices = slots.filter((s) => s.kind === "page-slice");
  let candidates = pageId ? pageSlices.filter((s) => s.pageId === pageId) : [];
  if (candidates.length === 0 && typeof anchor.pagePosition === "number" && anchor.pagePosition >= 1) {
    candidates = pageSlices.filter((s) => s.pageIndex === anchor.pagePosition);
  }
  if (candidates.length === 0) return 0;
  const containing = candidates.find(
    (s) =>
      wordIndex >= s.startWordIndex &&
      (wordIndex < s.endWordIndex || s.sliceIndex === s.sliceCount - 1),
  );
  return (containing ?? candidates[0]).slotIndex;
}

/** Non-PII timing record for one real reader page turn (no ids, titles, or text). */
export interface ReaderTurnMetric {
  direction: "forward" | "backward";
  fromSlot: number;
  toSlot: number;
  /** Source page position (0 = cover). */
  fromPage: number;
  toPage: number;
  /** Milliseconds from the turn request until the synchronous state update finished. */
  ackMs: number;
  /** Milliseconds from the turn request until the next painted frame. */
  visibleMs: number;
  /** Pages probed synchronously in the DOM by pagination for this turn (0 when warm). */
  syncProbePages: number;
  imageCacheHit: boolean;
  audioCacheHit: boolean;
}

export function isAtLastStep(
  slotIndex: number,
  totalSlots: number,
  spreadMode: boolean,
): boolean {
  return nextStepSlot(slotIndex, totalSlots, spreadMode) === Math.min(Math.max(0, slotIndex), Math.max(0, totalSlots));
}

// Measuring later pages can change the total number of display slices.
// Use the first visible source page so a spread keeps its place during reflow.
export function readerProgressPercent(firstPage: number, pageCount: number, lastStep: boolean): number {
  if (firstPage <= 0 || pageCount <= 0) return 0;
  if (lastStep) return 100;
  return Math.max(1, Math.min(99, Math.round((firstPage / pageCount) * 100)));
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

export interface LeafBoxMetrics {
  textWidthPx: number;
  textBudgetPx: number;
  artTextBudgetPx: number;
  fullBleedTextBudgetPx: number;
}

/**
 * Compute leaf prose width and vertical height budgets from live root font size
 * (never hardcoding 16px when the app uses 18px root font) and actual paddings/footer.
 */
export function computeLeafMetrics(input: {
  stageWidth: number;
  stageHeight: number;
  spreadMode: boolean;
  rootFontPx: number;
  leafPadLeft?: number;
  leafPadRight?: number;
  leafPadTop?: number;
  leafPadBottom?: number;
  footerHeightPx?: number;
  borderPx?: number;
  safetyPx?: number;
}): LeafBoxMetrics {
  const rem = Number.isFinite(input.rootFontPx) && input.rootFontPx > 0 ? input.rootFontPx : 18;
  const leafW = input.spreadMode ? Math.floor(input.stageWidth / 2) : input.stageWidth;
  const isShort = input.stageHeight <= 760;
  const padL = input.leafPadLeft ?? (input.spreadMode ? Math.round(1.0 * rem) : Math.round(0.9 * rem));
  const padR = input.leafPadRight ?? (input.spreadMode ? Math.round(1.0 * rem) : Math.round(0.9 * rem));
  const padT = input.leafPadTop ?? (isShort ? Math.round(0.65 * rem) : Math.round(1.0 * rem));
  const padB = input.leafPadBottom ?? (isShort ? Math.round(0.45 * rem) : Math.round(0.7 * rem));
  const footerH = input.footerHeightPx ?? Math.round(1.65 * rem);
  const border = input.borderPx ?? (input.spreadMode ? 4 : 0);
  const safety = input.safetyPx ?? 14;

  const textWidthPx = Math.max(120, Math.floor(leafW - padL - padR - (input.spreadMode ? 2 : 0)));
  const innerH = Math.max(110, Math.floor(input.stageHeight - padT - padB - footerH - border - safety));
  return {
    textWidthPx,
    textBudgetPx: innerH,
    artTextBudgetPx: Math.max(88, Math.floor(innerH * 0.4)),
    fullBleedTextBudgetPx: Math.max(88, Math.floor(innerH * 0.42)),
  };
}

/**
 * Partition a page's parsed blocks into contiguous `[startWord, endWord)` slices
 * using an exact caller-supplied block height measurer and canonical `sliceRenderBlocks`.
 */
export function paginatePageByMeasure(
  parsed: { blocks: RenderBlock[]; wordCount: number },
  budgetForSlice: (sliceIdx: number) => number,
  measureBlocksHeight: (blocks: RenderBlock[]) => number,
  maxSlices = 64,
): Array<[number, number]> {
  const totalWords = parsed.wordCount;
  if (totalWords <= 0) return [[0, 0]];

  const ranges: Array<[number, number]> = [];
  let start = 0;
  let safety = 0;
  while (start < totalWords && safety < maxSlices) {
    safety += 1;
    const budget = Math.max(48, budgetForSlice(ranges.length));
    const remainingSlice = sliceRenderBlocks(parsed.blocks, start, totalWords);
    if (measureBlocksHeight(remainingSlice) <= budget) {
      ranges.push([start, totalWords]);
      break;
    }

    let lo = 1;
    let hi = totalWords - start;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = sliceRenderBlocks(parsed.blocks, start, start + mid);
      if (measureBlocksHeight(candidate) <= budget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // A greedy fit can strand a word on the facing leaf. Only move a break
    // when both resulting slices fit their own measured budgets.
    const tail = totalWords - start - best;
    if (tail > 0 && tail < 4 && best >= 7 && ranges.length + 1 < maxSlices) {
      const words = extractWordsFromRenderBlocks(remainingSlice);
      const nextBudget = Math.max(48, budgetForSlice(ranges.length + 1));
      const firstBreak = Math.max(4, words.length - 12);
      const breaks: number[] = [];
      for (let i = words.length - 4; i >= firstBreak; i--) {
        if (/[.!?…]["'’”)]*$/u.test(words[i - 1])) breaks.push(i);
      }
      // Prefer a sentence boundary, then a short phrase if the last sentence is long.
      breaks.push(Math.max(4, words.length - 6), words.length - 4);
      for (const split of new Set(breaks)) {
        const mid = start + split;
        if (
          measureBlocksHeight(sliceRenderBlocks(parsed.blocks, mid, totalWords)) <= nextBudget &&
          measureBlocksHeight(sliceRenderBlocks(parsed.blocks, start, mid)) <= budget
        ) {
          best = split;
          break;
        }
      }
    }
    ranges.push([start, start + best]);
    start += best;
  }
  return ranges.length > 0 ? ranges : [[0, totalWords]];
}

/**
 * Leaf footer label showing slice progress for multi-slice pages so facing slices
 * of the same source page are clearly distinguishable (e.g. "1 (1/4)", "1 (2/4)").
 */
export function formatLeafFooterLabel(slot: ReaderSlot | null | undefined): string {
  if (!slot || slot.kind !== "page-slice") return "";
  return formatSliceTag(slot);
}

export interface ActiveMeasureWindow {
  /** Inclusive 0-based source page index. */
  start: number;
  /** Inclusive 0-based source page index (-1 when pageCount <= 0). */
  end: number;
}

/**
 * Compute the bounded synchronous pagination window around the active source page:
 * `[activePageIdx - 1 .. activePageIdx + 2]` (current + previous + next spread, <= 4 pages).
 */
export function computeActiveMeasureWindow(
  activePageIdx: number,
  pageCount: number,
  radiusBefore = 1,
  radiusAfter = 2,
): ActiveMeasureWindow {
  if (pageCount <= 0) return { start: 0, end: -1 };
  const clampedCenter = Math.max(0, Math.min(pageCount - 1, Math.floor(activePageIdx)));
  const start = Math.max(0, clampedCenter - Math.max(0, Math.floor(radiusBefore)));
  const end = Math.min(pageCount - 1, clampedCenter + Math.max(0, Math.floor(radiusAfter)));
  return { start, end };
}

export function buildLayoutCacheKey(input: {
  bookId: string;
  probeWidthPx: number;
  probeBudgetPx: number;
  scale: number;
  kids: boolean;
  wrap: boolean;
}): string {
  return `${input.bookId}|w:${Math.round(input.probeWidthPx)}|h:${Math.round(input.probeBudgetPx)}|s:${input.scale}|k:${input.kids ? 1 : 0}|r:${input.wrap ? 1 : 0}`;
}

export interface LazyPageSchedulerOptions {
  pageIds: string[];
  alreadyMeasured?: (pageId: string) => boolean;
  priorityCenterIdx?: number;
  /** Max pages measured per idle/timer tick (clamped to 1..2). */
  batchSize?: number;
  measureBatch: (batchPageIds: string[]) => void;
  onComplete?: () => void;
  /** Injectable scheduler returning a cancel function; defaults to requestIdleCallback / setTimeout. */
  scheduleTick?: (run: () => void) => () => void;
}

export interface LazyPageScheduler {
  start: () => void;
  cancel: () => void;
  isCancelled: () => boolean;
  pendingCount: () => number;
}

function defaultScheduleTick(run: () => void): () => void {
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof g.requestIdleCallback === "function") {
    const id = g.requestIdleCallback(run, { timeout: 60 });
    return () => {
      if (typeof g.cancelIdleCallback === "function") {
        g.cancelIdleCallback(id);
      }
    };
  }
  const id = setTimeout(run, 16);
  return () => clearTimeout(id);
}

/**
 * Cancellable incremental background pagination scheduler.
 * Measures at most 2 unmeasured pages per idle/timer tick and immediately stops on cancel().
 */
export function createLazyPageScheduler(options: LazyPageSchedulerOptions): LazyPageScheduler {
  const maxPerTick = Math.max(1, Math.min(2, Math.floor(options.batchSize ?? 2)));
  const alreadyMeasured = options.alreadyMeasured ?? (() => false);
  const scheduleTick = options.scheduleTick ?? defaultScheduleTick;

  const orderedIndices: number[] = [];
  const total = options.pageIds.length;
  if (typeof options.priorityCenterIdx === "number" && total > 0) {
    const center = Math.max(0, Math.min(total - 1, Math.floor(options.priorityCenterIdx)));
    orderedIndices.push(center);
    for (let offset = 1; orderedIndices.length < total; offset += 1) {
      if (center + offset < total) orderedIndices.push(center + offset);
      if (center - offset >= 0) orderedIndices.push(center - offset);
    }
  } else {
    for (let i = 0; i < total; i += 1) orderedIndices.push(i);
  }

  const queue: string[] = [];
  const seen = new Set<string>();
  for (const idx of orderedIndices) {
    const id = options.pageIds[idx];
    if (!id || seen.has(id) || alreadyMeasured(id)) continue;
    seen.add(id);
    queue.push(id);
  }

  let cancelled = false;
  let started = false;
  let cancelPendingTick: (() => void) | null = null;

  function scheduleNext() {
    if (cancelled || queue.length === 0) return;
    cancelPendingTick = scheduleTick(() => {
      cancelPendingTick = null;
      if (cancelled) return;
      const batch: string[] = [];
      while (batch.length < maxPerTick && queue.length > 0) {
        const nextId = queue.shift()!;
        if (!alreadyMeasured(nextId)) {
          batch.push(nextId);
        }
      }
      if (batch.length > 0) {
        options.measureBatch(batch);
      }
      if (cancelled) return;
      if (queue.length > 0) {
        scheduleNext();
      } else {
        options.onComplete?.();
      }
    });
  }

  return {
    start() {
      if (cancelled || started) return;
      started = true;
      if (queue.length === 0) {
        options.onComplete?.();
        return;
      }
      scheduleNext();
    },
    cancel() {
      cancelled = true;
      if (cancelPendingTick) {
        const fn = cancelPendingTick;
        cancelPendingTick = null;
        fn();
      }
    },
    isCancelled() {
      return cancelled;
    },
    pendingCount() {
      return queue.length;
    },
  };
}

export interface AutoAdvanceTarget {
  targetSlotIndex: number;
  targetPageId: string;
}

/**
 * Resolve the next distinct source page to auto-play after the currently active
 * source page finishes. In spread mode, if the left leaf finishes and the right
 * leaf holds a distinct source page, shift focus to the right leaf without turning
 * the spread yet. Never replays another visual slice of the same source page.
 */
export function resolveNextAutoAdvanceTarget(
  slots: ReaderSlot[],
  currentSlotIndex: number,
  spreadMode: boolean,
): AutoAdvanceTarget | null {
  const maxSlot = Math.max(0, slots.length - 1);
  const clamped = Math.min(Math.max(0, currentSlotIndex), maxSlot);
  const active = slots[clamped];
  if (!active || active.kind !== "page-slice") return null;

  if (spreadMode) {
    const pair = computeSpreadPair(clamped, maxSlot, true);
    if (pair.kind === "spread" && pair.rightSlot !== null) {
      const right = slots[pair.rightSlot];
      if (
        clamped === pair.leftSlot &&
        right &&
        right.kind === "page-slice" &&
        right.pageId !== active.pageId
      ) {
        return { targetSlotIndex: right.slotIndex, targetPageId: right.pageId };
      }
    }
  }

  for (let i = clamped + 1; i <= maxSlot; i += 1) {
    const candidate = slots[i];
    if (candidate && candidate.kind === "page-slice" && candidate.pageId !== active.pageId) {
      return { targetSlotIndex: candidate.slotIndex, targetPageId: candidate.pageId };
    }
  }
  return null;
}
