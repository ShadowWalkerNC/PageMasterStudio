import { describe, expect, it } from "vitest";
import type { PublicationPage } from "./types";
import {
  buildLayoutCacheKey,
  buildPageRenderBlocks,
  buildReaderSlots,
  computeActiveMeasureWindow,
  computeLeafMetrics,
  computeSpreadPair,
  createLazyPageScheduler,
  extractWordsFromRenderBlocks,
  formatLeafFooterLabel,
  formatReaderPositionLabel,
  readerProgressPercent,
  isAtLastStep,
  nextStepSlot,
  paginatePageByMeasure,
  prevDistinctSpreadStep,
  prevStepSlot,
  preserveExplicitFocusLocator,
  resolveNextAutoAdvanceTarget,
  resolveSlotForLocator,
  sliceRenderBlocks,
} from "./readerPagination";

function makePage(id: string, text: string, hasArt = false): PublicationPage {
  return {
    id,
    text,
    text_align: "left",
    font_size: "md",
    layout: hasArt ? "art-top" : "text-only",
    image_file: hasArt ? `${id}.png` : null,
    image_alt: hasArt ? `Art for ${id}` : "",
    caption: "",
    image_fit: "contain",
    audio_file: null,
  };
}

describe("readerPagination", () => {
  it("avoids an orphan on a facing leaf only when both measured slices fit", () => {
    const words = Array.from({ length: 37 }, (_, i) => String(i + 1));
    words[28] += ".";
    const parsed = buildPageRenderBlocks(words.join(" "));
    const measure = (blocks: ReturnType<typeof sliceRenderBlocks>) =>
      extractWordsFromRenderBlocks(blocks).length * 20;
    const ranges = paginatePageByMeasure(parsed, i => i === 0 ? 720 : 180, measure);
    expect(ranges).toEqual([[0, 29], [29, 37]]);
    expect(ranges.flatMap(([a, b]) =>
      extractWordsFromRenderBlocks(sliceRenderBlocks(parsed.blocks, a, b))
    )).toEqual(words);
    expect(paginatePageByMeasure(parsed, i => i === 0 ? 720 : 48, measure))
      .toEqual([[0, 36], [36, 37]]);
  });

  it("keeps a visible spread stable while later pages acquire more slices", () => {
    const pages = Array.from({ length: 29 }, (_, i) => makePage("p" + i, "First second third"));
    const initial = buildReaderSlots(pages, {}, { p0: [[0, 1], [1, 3]] });
    const measured = buildReaderSlots(pages, {}, Object.fromEntries(
      pages.map((p) => [p.id, [[0, 1], [1, 3]]]),
    ));
    expect(measured.length).toBeGreaterThan(initial.length);
    for (const slots of [initial, measured]) {
      const progress = (i: number) => {
        const last = slots.length - 1;
        const pair = computeSpreadPair(i, last, true);
        return readerProgressPercent(slots[pair.leftSlot].pageIndex, pages.length, isAtLastStep(i, last, true));
      };
      expect(progress(0)).toBe(0);
      expect(progress(1)).toBe(3);
      expect(progress(2)).toBe(3);
      expect(progress(3)).toBe(7);
      expect(progress(slots.length - 1)).toBe(100);
      expect(progress(1)).toBeLessThan(progress(3));
    }
  });

  it("reserves the endpoints for the cover and final step on long books", () => {
    expect(readerProgressPercent(0, 0, true)).toBe(0);
    expect(readerProgressPercent(1, 820, false)).toBe(1);
    expect(readerProgressPercent(820, 820, false)).toBe(99);
    expect(readerProgressPercent(819, 820, true)).toBe(100);
  });

  it("preserves exact text, order, formatting, and original word indices across slices", () => {
    const text = "# Chapter One\nOnce upon a **quiet** evening *two* rabbits walked home along the lane.";
    const parsed = buildPageRenderBlocks(text);
    const allWords = extractWordsFromRenderBlocks(parsed.blocks);
    expect(parsed.wordCount).toBe(allWords.length);

    const sliceA = sliceRenderBlocks(parsed.blocks, 0, 5);
    const sliceB = sliceRenderBlocks(parsed.blocks, 5, parsed.wordCount);
    const combined = [
      ...extractWordsFromRenderBlocks(sliceA),
      ...extractWordsFromRenderBlocks(sliceB),
    ];
    expect(combined).toEqual(allWords);

    // First word of sliceB keeps its original page-level narration index (5)
    const firstWordB = sliceB[0].runs[0].parts.find((p) => p.kind === "word");
    expect(firstWordB && firstWordB.kind === "word" ? firstWordB.index : -1).toBe(5);
  });

  it("sets showArt only on slice 0 and resolves locators across re-slicing", () => {
    const pages = [
      makePage("p1", "one two three four five six seven eight", true),
      makePage("p2", "alpha beta gamma delta epsilon", false),
    ];
    const parsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));
    const slots = buildReaderSlots(pages, parsed, {
      p1: [[0, 4], [4, 8]],
      p2: [[0, 5]],
    });

    expect(slots).toHaveLength(4); // cover + 2 slices of p1 + 1 slice of p2
    expect(slots[1].showArt).toBe(true);
    expect(slots[1].locator).toBe("p1:p1#w0");
    expect(slots[2].showArt).toBe(false);
    expect(slots[2].locator).toBe("p1:p1#w4");
    expect(resolveSlotForLocator(slots, { pageId: "p1", pagePosition: 1, wordIndex: 6 })).toBe(2);

    // Re-slice p1 into 3 slices: word 6 should still land on the slice containing word 6
    const resliced = buildReaderSlots(pages, parsed, {
      p1: [[0, 3], [3, 6], [6, 8]],
      p2: [[0, 5]],
    });
    expect(resolveSlotForLocator(resliced, { pageId: "p1", pagePosition: 1, wordIndex: 6 })).toBe(3);
  });

  it("advances full spreads cleanly in spread mode without getting stuck on the same pair", () => {
    // Cover (0) + 5 content slots (1..5) -> spreads: (1,2), (3,4), (5,null)
    expect(computeSpreadPair(0, 5, true)).toEqual({ kind: "cover", leftSlot: 0, rightSlot: null });
    expect(computeSpreadPair(1, 5, true)).toEqual({ kind: "spread", leftSlot: 1, rightSlot: 2 });
    expect(computeSpreadPair(2, 5, true)).toEqual({ kind: "spread", leftSlot: 1, rightSlot: 2 });
    expect(nextStepSlot(0, 5, true)).toBe(1);
    expect(nextStepSlot(1, 5, true)).toBe(3);
    expect(nextStepSlot(2, 5, true)).toBe(3);
    expect(nextStepSlot(3, 5, true)).toBe(5);
    expect(isAtLastStep(5, 5, true)).toBe(true);
    expect(prevStepSlot(5, true)).toBe(3);
    expect(prevStepSlot(3, true)).toBe(1);
    expect(prevStepSlot(2, true)).toBe(0);
    expect(prevStepSlot(1, true)).toBe(0);

    // Single mode steps 1-by-1
    expect(nextStepSlot(1, 5, false)).toBe(2);
    expect(nextStepSlot(2, 5, false)).toBe(3);
    expect(prevStepSlot(2, false)).toBe(1);
    expect(isAtLastStep(4, 5, false)).toBe(false);
    expect(isAtLastStep(5, 5, false)).toBe(true);
  });

  it("formats clear single and spread labels including multi-slice pages", () => {
    const pages = [
      makePage("p1", "a b c d", true),
      makePage("p2", "e f g h", false),
    ];
    const parsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));
    const slots = buildReaderSlots(pages, parsed, {
      p1: [[0, 2], [2, 4]],
      p2: [[0, 4]],
    });
    expect(formatReaderPositionLabel(slots, 0, 2, true)).toBe("Cover");
    expect(formatReaderPositionLabel(slots, 1, 2, true)).toBe("Pages 1 (1/2)–1 (2/2) of 2");
    expect(formatReaderPositionLabel(slots, 3, 2, true)).toBe("Page 2 of 2");
    expect(formatReaderPositionLabel(slots, 1, 2, false)).toBe("Page 1 (1/2) of 2");
    expect(formatLeafFooterLabel(slots[0])).toBe("");
    expect(formatLeafFooterLabel(slots[1])).toBe("1 (1/2)");
    expect(formatLeafFooterLabel(slots[2])).toBe("1 (2/2)");
    expect(formatLeafFooterLabel(slots[3])).toBe("2");
  });

  it("computes leaf box metrics using live root font size rather than hardcoded 16px", () => {
    const m16 = computeLeafMetrics({
      stageWidth: 1200,
      stageHeight: 590,
      spreadMode: true,
      rootFontPx: 16,
    });
    const m18 = computeLeafMetrics({
      stageWidth: 1200,
      stageHeight: 590,
      spreadMode: true,
      rootFontPx: 18,
    });
    expect(m18.textWidthPx).toBeLessThan(m16.textWidthPx);
    expect(m18.textBudgetPx).toBeLessThan(m16.textBudgetPx);

    const exact = computeLeafMetrics({
      stageWidth: 1200,
      stageHeight: 590,
      spreadMode: true,
      rootFontPx: 18,
      leafPadLeft: 20,
      leafPadRight: 20,
      leafPadTop: 12,
      leafPadBottom: 10,
      footerHeightPx: 26,
      borderPx: 4,
      safetyPx: 6,
    });
    expect(exact.textWidthPx).toBe(558);
    expect(exact.textBudgetPx).toBe(532);
  });

  it("paginates a 14-paragraph page with zero word loss under tight budgets", () => {
    const text = Array.from(
      { length: 14 },
      (_, i) => `Paragraph ${i + 1} tells a gentle **story** about *flowers* in the sunny garden lane.`,
    ).join("\n");
    const parsed = buildPageRenderBlocks(text);
    const allWords = extractWordsFromRenderBlocks(parsed.blocks);

    // Simulated deterministic height measurer: each line costs 24px, each paragraph break costs 12px
    const measure = (blocks: ReturnType<typeof sliceRenderBlocks>) => {
      let h = 0;
      blocks.forEach((b, idx) => {
        const words = extractWordsFromRenderBlocks([b]).length;
        const lines = Math.max(1, Math.ceil(words / 6));
        h += lines * 24 + (idx < blocks.length - 1 ? 12 : 0);
      });
      return h;
    };

    const rangesNormal = paginatePageByMeasure(parsed, () => 220, measure);
    const rangesTight = paginatePageByMeasure(parsed, () => 140, measure);
    expect(rangesNormal.length).toBeGreaterThanOrEqual(2);
    expect(rangesTight.length).toBeGreaterThan(rangesNormal.length);

    for (const ranges of [rangesNormal, rangesTight]) {
      const rebuilt: string[] = [];
      for (const [s, e] of ranges) {
        const sliced = sliceRenderBlocks(parsed.blocks, s, e);
        expect(measure(sliced)).toBeLessThanOrEqual(ranges === rangesNormal ? 220 : 140);
        rebuilt.push(...extractWordsFromRenderBlocks(sliced));
      }
      expect(rebuilt).toEqual(allWords);
    }
  });

  it("bounds active sync window to <= 4 pages on a 200-page book, caches keys, cancels lazy ticks, and preserves locators across prefix expansion", () => {
    const pages = Array.from({ length: 200 }, (_, i) =>
      makePage(`p${i + 1}`, `Page ${i + 1} alpha beta gamma delta epsilon zeta.`),
    );
    const parsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));

    // Active window checks: start, middle, end all <= 4 pages
    for (const activeIdx of [0, 1, 50, 198, 199]) {
      const win = computeActiveMeasureWindow(activeIdx, pages.length);
      expect(win.start).toBeGreaterThanOrEqual(0);
      expect(win.end).toBeLessThan(pages.length);
      expect(win.end - win.start + 1).toBeLessThanOrEqual(4);
      expect(activeIdx).toBeGreaterThanOrEqual(win.start);
      expect(activeIdx).toBeLessThanOrEqual(win.end);
    }
    expect(computeActiveMeasureWindow(50, 200)).toEqual({ start: 49, end: 52 });
    expect(computeActiveMeasureWindow(0, 0)).toEqual({ start: 0, end: -1 });

    // Cache key identity
    const baseKey = buildLayoutCacheKey({
      bookId: "b200",
      probeWidthPx: 480,
      probeBudgetPx: 540,
      scale: 1,
      kids: false,
      wrap: false,
    });
    expect(
      buildLayoutCacheKey({
        bookId: "b200",
        probeWidthPx: 480,
        probeBudgetPx: 540,
        scale: 1,
        kids: false,
        wrap: false,
      }),
    ).toBe(baseKey);
    expect(
      buildLayoutCacheKey({
        bookId: "b200",
        probeWidthPx: 481,
        probeBudgetPx: 540,
        scale: 1,
        kids: false,
        wrap: false,
      }),
    ).not.toBe(baseKey);
    expect(
      buildLayoutCacheKey({
        bookId: "b200",
        probeWidthPx: 480,
        probeBudgetPx: 540,
        scale: 1.1,
        kids: false,
        wrap: false,
      }),
    ).not.toBe(baseKey);

    // Scheduler: <= 2 pages per tick, skips cached pages, cancels cleanly
    const cached = new Set<string>(["p50", "p51", "p52", "p53"]);
    const batches: string[][] = [];
    const pendingRuns: Array<() => void> = [];
    let cancelledTicks = 0;
    const scheduler = createLazyPageScheduler({
      pageIds: pages.map((p) => p.id),
      alreadyMeasured: (id) => cached.has(id),
      priorityCenterIdx: 50,
      batchSize: 2,
      measureBatch: (batch) => {
        batches.push(batch);
        for (const id of batch) cached.add(id);
      },
      scheduleTick: (run) => {
        pendingRuns.push(run);
        return () => {
          cancelledTicks += 1;
        };
      },
    });
    scheduler.start();
    expect(pendingRuns).toHaveLength(1);
    pendingRuns.shift()!();
    pendingRuns.shift()!();
    expect(batches).toHaveLength(2);
    expect(batches.every((b) => b.length <= 2)).toBe(true);
    expect(batches.flat().every((id) => !["p50", "p51", "p52", "p53"].includes(id))).toBe(true);

    // Cache reuse: creating a scheduler when all pages are cached skips re-measure
    const cachedReuseCalls: string[][] = [];
    const allDone = createLazyPageScheduler({
      pageIds: ["p50", "p51"],
      alreadyMeasured: (id) => cached.has(id),
      measureBatch: (b) => cachedReuseCalls.push(b),
    });
    allDone.start();
    expect(cachedReuseCalls).toHaveLength(0);
    expect(allDone.pendingCount()).toBe(0);

    // Cancel stops further scheduled ticks immediately
    scheduler.cancel();
    expect(scheduler.isCancelled()).toBe(true);
    expect(cancelledTicks).toBe(1);
    const countBefore = batches.length;
    while (pendingRuns.length > 0) pendingRuns.shift()!();
    expect(batches).toHaveLength(countBefore);

    // Locator survives lazy prefix expansion: page 1 expands from 1 slot -> 3 slices while viewing page 5
    const beforeLazy = buildReaderSlots(pages.slice(0, 6), parsed, {
      p5: [[0, 4], [4, 8]],
    });
    const activeBefore = beforeLazy.find((s) => s.pageId === "p5" && s.startWordIndex === 4)!;
    const afterLazy = buildReaderSlots(pages.slice(0, 6), parsed, {
      p1: [[0, 2], [2, 5], [5, 8]],
      p5: [[0, 4], [4, 8]],
    });
    const resolvedIdx = resolveSlotForLocator(afterLazy, {
      pageId: activeBefore.pageId,
      pagePosition: activeBefore.pageIndex,
      wordIndex: activeBefore.startWordIndex,
    });
    expect(resolvedIdx).toBe(activeBefore.slotIndex + 2);
    expect(afterLazy[resolvedIdx].pageId).toBe("p5");
    expect(afterLazy[resolvedIdx].startWordIndex).toBe(4);
  });

  it("advances auto-play across distinct source pages in spreads without replaying split slices", () => {
    const pages = [
      makePage("p1", "one two three four"),
      makePage("p2", "five six seven eight"),
      makePage("p3", "alpha beta gamma delta epsilon zeta"),
      makePage("p4", "end page words here"),
    ];
    const parsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));
    // Slots: 0=cover, 1=p1, 2=p2, 3=p3(slice 0), 4=p3(slice 1), 5=p4
    const slots = buildReaderSlots(pages, parsed, {
      p1: [[0, 4]],
      p2: [[0, 4]],
      p3: [[0, 3], [3, 6]],
      p4: [[0, 4]],
    });

    // Spread (p1, p2): finishing left shifts focus to right (p2) without turning the spread
    expect(resolveNextAutoAdvanceTarget(slots, 1, true)).toEqual({
      targetSlotIndex: 2,
      targetPageId: "p2",
    });
    // Spread (p1, p2): finishing right advances to next spread (p3)
    expect(resolveNextAutoAdvanceTarget(slots, 2, true)).toEqual({
      targetSlotIndex: 3,
      targetPageId: "p3",
    });
    // Spread (p3 slice 0, p3 slice 1): finishing p3 skips duplicate slice 1 and jumps to p4!
    expect(resolveNextAutoAdvanceTarget(slots, 3, true)).toEqual({
      targetSlotIndex: 5,
      targetPageId: "p4",
    });
    // Single mode also skips duplicate slice of p3
    expect(resolveNextAutoAdvanceTarget(slots, 3, false)).toEqual({
      targetSlotIndex: 5,
      targetPageId: "p4",
    });
    // Last distinct source page returns null
    expect(resolveNextAutoAdvanceTarget(slots, 5, true)).toBeNull();
    expect(resolveNextAutoAdvanceTarget(slots, 5, false)).toBeNull();
  });
});

describe("ShadowAlly Bugfix Regressions: spread step + focus anchor", () => {
  const pages = Array.from({ length: 8 }, (_, i) =>
    makePage(`p${i + 1}`, "one two three four five six seven eight nine ten", i % 2 === 0),
  );
  const parsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));
  // p3 and p6 are split across two leaves: slots 3/4 and 7/8 respectively.
  const slots = buildReaderSlots(pages, parsed, {
    p3: [[0, 5], [5, 10]],
    p6: [[0, 6], [6, 10]],
  });

  it("walks backward spread by spread without ever repeating a spread, from either leaf", () => {
    const maxSlot = slots.length - 1;
    for (let start = 1; start <= maxSlot; start += 1) {
      let cur = start;
      const seenLeftLeaves = new Set<number>();
      for (let guard = 0; guard < slots.length && cur > 0; guard += 1) {
        const before = computeSpreadPair(cur, maxSlot, true);
        const next = prevDistinctSpreadStep(slots, cur, true);
        expect(next).toBeLessThan(before.leftSlot);
        const after = computeSpreadPair(next, maxSlot, true);
        expect(after.leftSlot).not.toBe(before.leftSlot);
        expect(seenLeftLeaves.has(after.leftSlot)).toBe(false);
        seenLeftLeaves.add(after.leftSlot);
        cur = next;
      }
      expect(cur).toBe(0);
    }
  });

  it("lands on the left leaf of the previous spread when pages are split across leaves", () => {
    // slots: 0 cover, 1 p1, 2 p2, 3 p3(1/2), 4 p3(2/2), 5 p4, 6 p5, 7 p6(1/2), 8 p6(2/2), 9 p7, 10 p8
    expect(slots.map((s) => `${s.pageId}:${s.sliceIndex}`)).toEqual([
      "cover:0", "p1:0", "p2:0", "p3:0", "p3:1", "p4:0", "p5:0", "p6:0", "p6:1", "p7:0", "p8:0",
    ]);
    // Active p7 (left leaf of 9/10) -> spread 7/8 whose left leaf is p6 (1/2).
    expect(prevDistinctSpreadStep(slots, 9, true)).toBe(7);
    // Focus on the right leaf p8 behaves identically.
    expect(prevDistinctSpreadStep(slots, 10, true)).toBe(7);
    // From p6 (2/2) on the right leaf of 7/8 -> spread 5/6, left leaf p4.
    expect(prevDistinctSpreadStep(slots, 8, true)).toBe(5);
    expect(slots[prevDistinctSpreadStep(slots, 8, true)].pageId).toBe("p4");
    // From p4 (left of 5/6) -> spread 3/4 (p3 both slices), never stuck on p4.
    expect(prevDistinctSpreadStep(slots, 5, true)).toBe(3);
    expect(prevDistinctSpreadStep(slots, 6, true)).toBe(3);
    // From the second spread back to the first spread, then the cover.
    expect(prevDistinctSpreadStep(slots, 3, true)).toBe(1);
    expect(prevDistinctSpreadStep(slots, 1, true)).toBe(0);
    expect(prevDistinctSpreadStep(slots, 2, true)).toBe(0);
    expect(prevDistinctSpreadStep(slots, 0, true)).toBe(0);
  });

  it("steps one slot in single mode and clamps stale or out-of-range indices", () => {
    expect(prevDistinctSpreadStep(slots, 4, false)).toBe(3);
    expect(prevDistinctSpreadStep(slots, 1, false)).toBe(0);
    expect(prevDistinctSpreadStep(slots, 999, true)).toBe(7);
    expect(prevDistinctSpreadStep(slots, -5, true)).toBe(0);
    expect(prevDistinctSpreadStep([], 3, true)).toBe(0);
  });

  it("agrees with prevStepSlot on unsplit books", () => {
    const plainParsed = Object.fromEntries(pages.map((p) => [p.id, buildPageRenderBlocks(p.text)]));
    const plain = buildReaderSlots(pages, plainParsed);
    for (let i = 0; i < plain.length; i += 1) {
      expect(prevDistinctSpreadStep(plain, i, true)).toBe(prevStepSlot(i, true));
      expect(prevDistinctSpreadStep(plain, i, false)).toBe(prevStepSlot(i, false));
    }
  });

  it("preserveExplicitFocusLocator keeps exact page and word slice after repagination", () => {
    const anchor = { pageId: "p4", pagePosition: 4, wordIndex: 0 };
    expect(slots[preserveExplicitFocusLocator(slots, anchor)].pageId).toBe("p4");
    // Re-slice earlier pages so p4 shifts later: it must still resolve to p4, never p5.
    const reslicedSlots = buildReaderSlots(pages, parsed, {
      p3: [[0, 3], [3, 7], [7, 10]],
      p6: [[0, 6], [6, 10]],
    });
    const idx = preserveExplicitFocusLocator(reslicedSlots, anchor);
    expect(reslicedSlots[idx].pageId).toBe("p4");
    expect(reslicedSlots[idx].sliceIndex).toBe(0);
    expect(idx).toBe(6);
    // A word anchor inside the second slice of p6 resolves to that exact slice.
    const p6second = preserveExplicitFocusLocator(slots, { pageId: "p6", pagePosition: 6, wordIndex: 7 });
    expect(slots[p6second].pageId).toBe("p6");
    expect(slots[p6second].sliceIndex).toBe(1);
    // Words past the end land on the last slice, not on a neighbouring page.
    const pastEnd = preserveExplicitFocusLocator(slots, { pageId: "p6", pagePosition: 6, wordIndex: 99 });
    expect(slots[pastEnd].pageId).toBe("p6");
    expect(slots[pastEnd].sliceIndex).toBe(1);
  });

  it("preserveExplicitFocusLocator falls back to pagePosition, then cover, only when needed", () => {
    expect(preserveExplicitFocusLocator(slots, null)).toBe(0);
    expect(preserveExplicitFocusLocator(slots, { pageId: "cover", pagePosition: 0, wordIndex: 0 })).toBe(0);
    expect(preserveExplicitFocusLocator([], { pageId: "p1", pagePosition: 1, wordIndex: 0 })).toBe(0);
    const byPosition = preserveExplicitFocusLocator(slots, { pageId: "deleted", pagePosition: 5, wordIndex: 0 });
    expect(slots[byPosition].pageId).toBe("p5");
    const gone = preserveExplicitFocusLocator(slots, { pageId: "deleted", pagePosition: 99, wordIndex: 0 });
    expect(gone).toBe(0);
  });
});
