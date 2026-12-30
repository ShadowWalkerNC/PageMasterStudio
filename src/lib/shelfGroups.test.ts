import { describe, expect, it } from "vitest";
import { groupBooksIntoShelves, isFaithFamilyBook } from "./shelfGroups";
import type { Book } from "./types";

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: "book-1",
    title: "Test Book",
    author: "Author Name",
    age_band: "4-7",
    page_count: 8,
    written_pages: 4,
    trim: "square-8x8",
    cover_color: "#334b76",
    cover_image: null,
    cover_alt: "",
    dedication: "",
    credits: "",
    is_sample: false,
    created_at: "100",
    updated_at: "200",
    ...overrides,
  };
}

describe("shelfGroups unified R5.5 age sections", () => {
  it("groups Faith & Family, picture (incl. Maya 4-6 and 7-9), middle, young-adult, adult/college, other, and sample in canonical order", () => {
    const books: Book[] = [
      makeBook({ id: "sample-1", title: "Sample Bunny", age_band: "4-7", is_sample: true }),
      makeBook({ id: "other-1", title: "Unmapped Volume", age_band: "All Ages" }),
      makeBook({ id: "college-1", title: "College Reader", age_band: "College" }),
      makeBook({ id: "adult-1", title: "Adult Classic", age_band: "Adult" }),
      makeBook({ id: "ya-1", title: "Young Adult Novel", age_band: "14-18" }),
      makeBook({ id: "mid-2", title: "Middle Classic", age_band: "10-13" }),
      makeBook({ id: "mid-1", title: "Middle Story", age_band: "8-12" }),
      makeBook({ id: "pic-79", title: "Chapter Starter", age_band: "7\u20139" }),
      makeBook({ id: "pic-47", title: "Bedtime Tale", age_band: "4-7" }),
      makeBook({ id: "maya-46", title: "Maya and the Lost Backpack", age_band: "4-6" }),
      makeBook({ id: "pic-03", title: "Board Book", age_band: "0-3" }),
      makeBook({ id: "cow-01", title: "Evening Lantern", age_band: "4-6" }),
      makeBook({
        id: "faith-meta",
        title: "Quiet Walk",
        age_band: "Adult",
        credits: "Scripture reflection on Romans 12",
      }),
    ];

    const groups = groupBooksIntoShelves(books);

    expect(groups.map((g) => ({ id: g.id, label: g.label }))).toEqual([
      { id: "faith-family", label: "Faith & Family" },
      { id: "picture", label: "Picture Books" },
      { id: "middle", label: "Middle Grade & Classics" },
      { id: "young-adult", label: "Young Adult (Ages 14–18)" },
      { id: "adult", label: "Adult & College" },
      { id: "other", label: "More Books" },
      { id: "sample", label: "Optional Sample Shelf" },
    ]);

    const byId = new Map(groups.map((g) => [g.id, g]));
    expect(byId.get("faith-family")?.books.map((b) => b.id)).toEqual(["cow-01", "faith-meta"]);
    expect(byId.get("picture")?.books.map((b) => b.id)).toEqual([
      "pic-79",
      "pic-47",
      "maya-46",
      "pic-03",
    ]);
    expect(byId.get("middle")?.books.map((b) => b.id)).toEqual(["mid-2", "mid-1"]);
    expect(byId.get("young-adult")?.books.map((b) => b.id)).toEqual(["ya-1"]);
    expect(byId.get("adult")?.books.map((b) => b.id)).toEqual(["college-1", "adult-1"]);
    expect(byId.get("other")?.books.map((b) => b.id)).toEqual(["other-1"]);
    expect(byId.get("sample")?.books.map((b) => b.id)).toEqual(["sample-1"]);
    expect(byId.get("sample")?.isSampleShelf).toBe(true);
  });

  it("uses the exact age label for a single native picture-book band", () => {
    const groups = groupBooksIntoShelves([makeBook({ age_band: "4-6" })]);
    expect(groups[0].label).toBe("Picture Books (Ages 4-6)");
  });

  it("never places sample books in Faith & Family even if id or text matches", () => {
    const sampleFaith = makeBook({
      id: "cow-sample",
      title: "Psalm Parable Preview",
      is_sample: true,
    });
    expect(isFaithFamilyBook(sampleFaith)).toBe(false);
    const groups = groupBooksIntoShelves([sampleFaith]);
    expect(groups.map((g) => g.id)).toEqual(["sample"]);
  });

  it("matches Faith & Family keywords in title, dedication, or credits and omits empty groups", () => {
    const books: Book[] = [
      makeBook({ id: "f1", title: "A Family Table", age_band: "7-9" }),
      makeBook({ id: "f2", title: "Morning Steps", dedication: "With faith and hope.", age_band: "Adult" }),
      makeBook({ id: "f3", title: "Short Notes", credits: "Gospel harmony notes", age_band: "College" }),
    ];
    expect(books.every((b) => isFaithFamilyBook(b))).toBe(true);
    const groups = groupBooksIntoShelves(books);
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe("faith-family");
    expect(groups[0].label).toBe("Faith & Family");
  });
});
