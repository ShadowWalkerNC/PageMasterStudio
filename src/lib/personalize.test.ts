import { describe, expect, it } from "vitest";
import type { BookWithPages } from "./types";
import {
  applyPersonalization,
  buildPersonalizedEditionPlan,
  buildPersonalizedArtProfile,
  computeMasterRevision,
  extractTemplateSlots,
} from "./personalize";

function makeSource(): BookWithPages {
  return {
    book: {
      id: "master-1",
      title: "The Lantern for {{CHILD_NAME}}",
      author: "Author Name",
      age_band: "4-7",
      trim: "square-8x8",
      cover_color: "#2a5c4f",
      cover_image: null,
      cover_alt: "Lantern cover for {{CHILD_NAME}}",
      dedication: "For {{CHILD_NAME}}, with love from {{GIFT_FROM}}.",
      credits: "Original story by Author Name.",
      is_sample: false,
      page_count: 2,
      written_pages: 2,
      created_at: "100",
      updated_at: "200",
    },
    pages: [
      {
        id: "p1",
        position: 1,
        text: "Goodnight, {{CHILD_NAME}}.\nKeep this sentence verbatim.",
        text_align: "left",
        font_size: "md",
        layout: "text-only",
        image_file: null,
        image_alt: "",
        caption: "Gift from {{GIFT_FROM}}",
        image_fit: "contain",
        audio_file: null,
      },
      {
        id: "p2",
        position: 2,
        text: "The lantern glowed softly by the gate.",
        text_align: "center",
        font_size: "md",
        layout: "text-only",
        image_file: null,
        image_alt: "",
        caption: "",
        image_fit: "contain",
        audio_file: null,
      },
    ],
  };
}

describe("personalize", () => {
  it("extracts explicit {{SLOT}} placeholders and defaults to CHILD_NAME when none exist", () => {
    const src = makeSource();
    expect(extractTemplateSlots(src.book, src.pages)).toEqual(["CHILD_NAME", "GIFT_FROM"]);
    expect(
      extractTemplateSlots(
        { title: "Plain Book", dedication: "", credits: "" },
        [{ text: "No slots here.", caption: "" }],
      ),
    ).toEqual(["CHILD_NAME"]);
  });

  it("replaces only explicit placeholders and leaves unknown slots and author prose verbatim", () => {
    const res = applyPersonalization("Hello {{child_name}} and {{OTHER}}. Line 2 stays exact.", {
      CHILD_NAME: "Sam",
    });
    expect(res.text).toBe("Hello Sam and {{OTHER}}. Line 2 stays exact.");
    expect(res.replacements).toBe(1);
  });

  it("builds a separate local gift edition without mutating the master template book", () => {
    const src = makeSource();
    const originalTitle = src.book.title;
    const originalP1 = src.pages[0].text;
    const plan = buildPersonalizedEditionPlan(src, {
      editionTitle: "The Lantern for Sam (Gift Copy)",
      slotValues: { CHILD_NAME: "Sam", GIFT_FROM: "Grandma" },
    });

    expect(plan.title).toBe("The Lantern for Sam (Gift Copy)");
    expect(plan.dedication).toBe("For Sam, with love from Grandma.");
    expect(plan.pages[0].text).toBe("Goodnight, Sam.\nKeep this sentence verbatim.");
    expect(plan.pages[0].caption).toBe("Gift from Grandma");
    expect(plan.pages[1].text).toBe("The lantern glowed softly by the gate.");
    expect(plan.credits).toContain("Private local personalized edition");
    expect(plan.replacedCount).toBe(5);

    // Master source book untouched
    expect(src.book.title).toBe(originalTitle);
    expect(src.pages[0].text).toBe(originalP1);
  });
});

describe("private personalized character profile", () => {
  it("builds only bounded local art direction, not prose or a provider request", () => {
    const src = makeSource();
    const before = JSON.stringify(src);
    const profile = buildPersonalizedArtProfile({
      stylePresetId: "7-9",
      visualName: "Avery",
      appearance: "Curly hair, round glasses",
      wardrobe: "Green jacket",
      theme: "Woodland",
    });
    expect(profile).toContain("Style: [7-9]");
    expect(profile).toContain("Visual name: Avery");
    expect(profile).toContain("Appearance: Curly hair, round glasses");
    expect(profile).toContain("Wardrobe: Green jacket");
    expect(profile).toContain("Scenery: Woodland");
    expect(JSON.stringify(src)).toBe(before);
    expect(() => buildPersonalizedArtProfile({
      stylePresetId: "7-9", visualName: "<img>", appearance: "", wardrobe: "", theme: ""
    })).toThrow("plain text");
  });

  it("computes the canonical cross-language master revision digest matching Rust", () => {
    const src = makeSource();
    const before = JSON.stringify(src);
    expect(computeMasterRevision(src)).toBe(
      "edfdf0865ca8c4331e97d37f3f8a3144b3689f5f12519678574f15d6d4080ee3",
    );
    const reordered = { ...src, pages: [src.pages[1], src.pages[0]] };
    expect(computeMasterRevision(reordered)).toBe(
      "edfdf0865ca8c4331e97d37f3f8a3144b3689f5f12519678574f15d6d4080ee3",
    );
    const modified = {
      ...src,
      pages: [{ ...src.pages[0], image_file: "new.png" }, src.pages[1]],
    };
    expect(computeMasterRevision(modified)).not.toBe(
      "edfdf0865ca8c4331e97d37f3f8a3144b3689f5f12519678574f15d6d4080ee3",
    );
    expect(JSON.stringify(src)).toBe(before);
  });
});
