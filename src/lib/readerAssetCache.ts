/**
 * Pure, DOM-free helpers that keep the reader from re-fetching multi-MB base64
 * page art / narration on every page turn and from rendering stale async results.
 */

export const READER_IMAGE_CACHE_MAX = 16;
export const READER_AUDIO_CACHE_MAX = 8;

export interface BoundedUriCache {
  /** Returns the cached URI and marks it most-recently-used. */
  get(key: string): string | undefined;
  /** Stores a URI (most-recently-used); evicts the least-recently-used entry when full. */
  set(key: string, uri: string): void;
  /** Membership check that does not change recency. */
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  readonly size: number;
}

/** Bounded least-recently-used cache for already-loaded data URIs. */
export function createBoundedUriCache(maxEntries: number): BoundedUriCache {
  const limit = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 1;
  const entries = new Map<string, string>();
  return {
    get(key) {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, uri) {
      entries.delete(key);
      entries.set(key, uri);
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    has(key) {
      return entries.has(key);
    },
    delete(key) {
      return entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

export interface LatestRequestGuard {
  /** Starts a new request and returns its token; every earlier token becomes stale. */
  next(): number;
  isCurrent(token: number): boolean;
  /** Makes every outstanding token stale without starting a new request. */
  invalidate(): void;
}

/** Monotonic token guard so only the most recent async request may apply its result. */
export function createLatestRequestGuard(): LatestRequestGuard {
  let latest = 0;
  return {
    next() {
      latest += 1;
      return latest;
    },
    isCurrent(token) {
      return token === latest;
    },
    invalidate() {
      latest += 1;
    },
  };
}

export function readerImageCacheKey(bookId: string, pageId: string, imageFile: string): string {
  return `${bookId}|${pageId}|${imageFile}`;
}

export function readerAudioCacheKey(
  bookId: string,
  pageId: string,
  audioFile: string | null | undefined,
): string {
  return `${bookId}|${pageId}|${audioFile ?? ""}`;
}
