import { beforeEach, describe, expect, it } from "vitest";
import {
  BOOKMARK_PAGE_KEY,
  clearLocalBookmark,
  extractBookmarkFromReaderState,
  loadLocalBookmark,
  parseBookmark,
  saveLocalBookmark,
} from "./readerBookmark";

describe("readerBookmark", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("parses valid bookmarks and rejects corrupt/legacy payloads", () => {
    const valid = parseBookmark(
      JSON.stringify({
        version: 1,
        pageId: "p4",
        pagePosition: 4,
        wordIndex: 12,
        updatedAt: 1700000000,
      }),
    );
    expect(valid).toEqual({
      version: 1,
      pageId: "p4",
      pagePosition: 4,
      wordIndex: 12,
      updatedAt: 1700000000,
    });

    expect(parseBookmark(null)).toBeNull();
    expect(parseBookmark("not json")).toBeNull();
    expect(parseBookmark(JSON.stringify({ version: 2, pageId: "p1", pagePosition: 1 }))).toBeNull();
    expect(parseBookmark(JSON.stringify({ version: 1, pageId: "", pagePosition: 1 }))).toBeNull();
    expect(parseBookmark(JSON.stringify({ version: 1, pageId: "p1", pagePosition: -3 }))).toBeNull();
  });

  it("persists and clears local bookmarks and extracts pm-bookmark from reader_page_state", () => {
    const bm = {
      version: 1 as const,
      pageId: "p4",
      pagePosition: 4,
      wordIndex: 0,
      updatedAt: 12345,
    };
    saveLocalBookmark("book-1", bm);
    expect(loadLocalBookmark("book-1")).toEqual(bm);

    const fromDb = extractBookmarkFromReaderState([
      { page_key: "p1", note_text: "hello", ink_json: "[]", updated_at: "1" },
      {
        page_key: BOOKMARK_PAGE_KEY,
        note_text: JSON.stringify(bm),
        ink_json: "[]",
        updated_at: "2",
      },
    ]);
    expect(fromDb).toEqual(bm);

    clearLocalBookmark("book-1");
    expect(loadLocalBookmark("book-1")).toBeNull();
  });
});
