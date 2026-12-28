import { describe, expect, it } from "vitest";
import type { PublicationPage } from "./types";
import {
  buildPageRenderBlocks,
  buildReaderSlots,
  computeLeafMetrics,
  computeSpreadPair,
  extractWordsFromRenderBlocks,
  formatLeafFooterLabel,
  formatReaderPositionLabel,
  isAtLastStep,
  nextStepSlot,
  paginatePageByMeasure,
  prevStepSlot,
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
});
