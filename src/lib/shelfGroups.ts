import { isKidsAgeBand } from "./readerSettings";
import type { Book } from "./types";

export type ShelfGroupId =
  | "faith-family"
  | "picture"
  | "middle"
  | "older"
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
    older: [],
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
    } else if (band === "14-18" || band === "Adult" || band === "College") {
      buckets.older.push(book);
    } else {
      buckets.other.push(book);
    }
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
      label: "Picture Books (Ages 0–9)",
      isSampleShelf: false,
      books: buckets.picture,
    },
    {
      id: "middle",
      label: "Middle Grade & Classics (Ages 8–13)",
      isSampleShelf: false,
      books: buckets.middle,
    },
    {
      id: "older",
      label: "Teen & Adult",
      isSampleShelf: false,
      books: buckets.older,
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
