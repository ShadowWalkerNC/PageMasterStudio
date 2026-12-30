import { isKidsAgeBand } from "./readerSettings";
import { ageBandLabel, type Book } from "./types";

export type ShelfGroupId =
  | "faith-family"
  | "picture"
  | "middle"
  | "young-adult"
  | "adult"
  | "other"
  | "sample";

export interface ShelfGroup {
  id: ShelfGroupId;
  label: string;
  subtitle?: string;
  isSampleShelf: boolean;
  books: Book[];
}

const FAITH_FAMILY_RE =
  /\b(scripture|romans|psalm|bible|faith|family|christian|gospel|parable)\b/i;

export function isFaithFamilyBook(book: Book): boolean {
  if (book.is_sample) return false;
  if (book.id.toLowerCase().startsWith("cow-")) return true;
  return FAITH_FAMILY_RE.test(`${book.title} ${book.dedication} ${book.credits}`);
}

export function groupBooksIntoShelves(books: Book[]): ShelfGroup[] {
  const buckets: Record<ShelfGroupId, Book[]> = {
    "faith-family": [],
    picture: [],
    middle: [],
    "young-adult": [],
    adult: [],
    other: [],
    sample: [],
  };

  for (const book of books) {
    if (book.is_sample) {
      buckets.sample.push(book);
      continue;
    }
    if (isFaithFamilyBook(book)) {
      buckets["faith-family"].push(book);
      continue;
    }
    const band = book.age_band.replace(/[–—]/g, "-");
    if (isKidsAgeBand(band)) {
      buckets.picture.push(book);
    } else if (band === "8-12" || band === "10-13") {
      buckets.middle.push(book);
    } else if (band === "14-18") {
      buckets["young-adult"].push(book);
    } else if (band === "Adult" || band === "College") {
      buckets.adult.push(book);
    } else {
      buckets.other.push(book);
    }
  }

  function exactAudienceLabel(label: string, group: Book[]): string {
    const exact = [...new Set(group.map(book => ageBandLabel(book.age_band)))];
    return exact.length === 1 ? `${label} (${exact[0]})` : label;
  }

  const ordered: ShelfGroup[] = [
    {
      id: "faith-family",
      label: "Faith & Family",
      isSampleShelf: false,
      books: buckets["faith-family"],
    },
    {
      id: "picture",
      label: exactAudienceLabel("Picture Books", buckets.picture),
      isSampleShelf: false,
      books: buckets.picture,
    },
    {
      id: "middle",
      label: exactAudienceLabel("Middle Grade & Classics", buckets.middle),
      isSampleShelf: false,
      books: buckets.middle,
    },
    {
      id: "young-adult",
      label: "Young Adult (Ages 14–18)",
      isSampleShelf: false,
      books: buckets["young-adult"],
    },
    {
      id: "adult",
      label: "Adult & College",
      isSampleShelf: false,
      books: buckets.adult,
    },
    {
      id: "other",
      label: "More Books",
      isSampleShelf: false,
      books: buckets.other,
    },
    {
      id: "sample",
      label: "Optional Sample Shelf",
      subtitle: "Built-in preview · Read-only · Not counted in your books",
      isSampleShelf: true,
      books: buckets.sample,
    },
  ];

  return ordered.filter((group) => group.books.length > 0);
}
