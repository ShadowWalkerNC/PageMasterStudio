import type { ReaderPageState } from "./types";

export const BOOKMARK_PAGE_KEY = "pm-bookmark";

export interface BookmarkData {
  version: 1;
  pageId: string;
  pagePosition: number;
  wordIndex: number;
  updatedAt: number;
}

export function bookmarkStorageKey(bookId: string): string {
  return `pagemaster.bookmark.v1.${bookId}`;
}

export function parseBookmark(raw: string | null | undefined): BookmarkData | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.version !== 1) return null;
    const pageId = typeof parsed.pageId === "string" ? parsed.pageId.trim() : "";
    const pagePosition = Number(parsed.pagePosition);
    const wordIndex = Number(parsed.wordIndex ?? 0);
    const updatedAt = Number(parsed.updatedAt ?? 0);
    if (!pageId || !Number.isFinite(pagePosition) || pagePosition < 0) return null;
    return {
      version: 1,
      pageId,
      pagePosition: Math.floor(pagePosition),
      wordIndex: Number.isFinite(wordIndex) && wordIndex >= 0 ? Math.floor(wordIndex) : 0,
      updatedAt: Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function loadLocalBookmark(bookId: string): BookmarkData | null {
  try {
    return parseBookmark(localStorage.getItem(bookmarkStorageKey(bookId)));
  } catch {
    return null;
  }
}

export function saveLocalBookmark(bookId: string, data: BookmarkData): void {
  try {
    localStorage.setItem(bookmarkStorageKey(bookId), JSON.stringify(data));
  } catch {
    // Private/restricted storage falls back to SQLite reader_page_state.
  }
}

export function clearLocalBookmark(bookId: string): void {
  try {
    localStorage.removeItem(bookmarkStorageKey(bookId));
  } catch {
    // Ignore storage failures.
  }
}

export function extractBookmarkFromReaderState(
  rows: ReaderPageState[] | null | undefined,
): BookmarkData | null {
  if (!Array.isArray(rows)) return null;
  const row = rows.find((r) => r.page_key === BOOKMARK_PAGE_KEY);
  return parseBookmark(row?.note_text);
}
