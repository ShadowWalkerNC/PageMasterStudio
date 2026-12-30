import { describe, expect, it } from "vitest";
import {
  READER_AUDIO_CACHE_MAX,
  READER_IMAGE_CACHE_MAX,
  createBoundedUriCache,
  createLatestRequestGuard,
  readerAudioCacheKey,
  readerImageCacheKey,
} from "./readerAssetCache";

describe("createBoundedUriCache", () => {
  it("stores, reads, checks, deletes and clears entries", () => {
    const cache = createBoundedUriCache(3);
    expect(cache.size).toBe(0);
    expect(cache.get("a")).toBeUndefined();
    cache.set("a", "uri-a");
    cache.set("b", "uri-b");
    expect(cache.size).toBe(2);
    expect(cache.has("a")).toBe(true);
    expect(cache.get("b")).toBe("uri-b");
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.has("a")).toBe(false);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.has("b")).toBe(false);
  });

  it("evicts the least recently used entry beyond maxEntries", () => {
    const cache = createBoundedUriCache(2);
    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("c", "3");
    expect(cache.size).toBe(2);
    expect(cache.has("a")).toBe(false);
    expect(cache.has("b")).toBe(true);
    expect(cache.has("c")).toBe(true);
  });

  it("get() refreshes recency but has() does not", () => {
    const cache = createBoundedUriCache(2);
    cache.set("a", "1");
    cache.set("b", "2");
    expect(cache.has("a")).toBe(true);
    cache.set("c", "3");
    expect(cache.has("a")).toBe(false);

    const cache2 = createBoundedUriCache(2);
    cache2.set("a", "1");
    cache2.set("b", "2");
    expect(cache2.get("a")).toBe("1");
    cache2.set("c", "3");
    expect(cache2.has("a")).toBe(true);
    expect(cache2.has("b")).toBe(false);
  });

  it("re-setting a key replaces its value without growing the cache", () => {
    const cache = createBoundedUriCache(2);
    cache.set("a", "1");
    cache.set("a", "2");
    expect(cache.size).toBe(1);
    expect(cache.get("a")).toBe("2");
  });

  it("clamps degenerate sizes to at least one entry", () => {
    const cache = createBoundedUriCache(0);
    cache.set("a", "1");
    cache.set("b", "2");
    expect(cache.size).toBe(1);
    expect(cache.has("b")).toBe(true);
  });

  it("exposes the release limits and distinct stable keys", () => {
    expect(READER_IMAGE_CACHE_MAX).toBe(16);
    expect(READER_AUDIO_CACHE_MAX).toBe(8);
    expect(readerImageCacheKey("b", "p1", "p1.png")).not.toBe(readerImageCacheKey("b", "p2", "p1.png"));
    expect(readerAudioCacheKey("b", "p1", "a.wav")).not.toBe(readerAudioCacheKey("b", "p1", "b.wav"));
    expect(readerAudioCacheKey("b", "p1", null)).toBe(readerAudioCacheKey("b", "p1", undefined));
  });
});

describe("createLatestRequestGuard", () => {
  it("only the newest token is current", () => {
    const guard = createLatestRequestGuard();
    const first = guard.next();
    expect(guard.isCurrent(first)).toBe(true);
    const second = guard.next();
    expect(second).toBeGreaterThan(first);
    expect(guard.isCurrent(first)).toBe(false);
    expect(guard.isCurrent(second)).toBe(true);
  });

  it("invalidate() makes outstanding tokens stale and tokens stay monotonic", () => {
    const guard = createLatestRequestGuard();
    const first = guard.next();
    guard.invalidate();
    expect(guard.isCurrent(first)).toBe(false);
    const after = guard.next();
    expect(after).toBeGreaterThan(first);
    expect(guard.isCurrent(after)).toBe(true);
  });
});
