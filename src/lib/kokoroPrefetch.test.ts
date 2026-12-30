import { describe, expect, it, vi } from "vitest";
import {
  MAX_PREFETCH_AHEAD,
  KokoroPrefetchController,
  findNextPrefetchCandidate,
  formatPrefetchBadgeLabel,
  hasCurrentOrSavedNarration,
  type KokoroPrepareRequest,
  type KokoroPrepareResponse,
  type PrefetchNarrationStatus,
  type PrefetchPageRef,
} from "./kokoroPrefetch";

function makePages(): PrefetchPageRef[] {
  return [
    { id: "p1", position: 1, text: "Opening line.", audio_file: null },
    { id: "p2", position: 2, text: "Second page story text.", audio_file: null },
    { id: "p3", position: 3, text: "Third page story text.", audio_file: null },
  ];
}

function makeReadyResponse(overrides: Partial<KokoroPrepareResponse> = {}): KokoroPrepareResponse {
  return {
    status: "ready",
    book_id: "book-1",
    page_id: "p2",
    cache_key: "abc123",
    elapsed_ms: 420,
    timing_mode: "measured-segments",
    cache_hit: false,
    reason: null,
    ...overrides,
  };
}

describe("kokoroPrefetch bounded opt-in controller", () => {
  it("enforces MAX_PREFETCH_AHEAD = 1 and never autoplays", async () => {
    expect(MAX_PREFETCH_AHEAD).toBe(1);
    const prepare = vi.fn<(req: KokoroPrepareRequest) => Promise<KokoroPrepareResponse>>(
      async () => makeReadyResponse(),
    );
    const cancelRemote = vi.fn(async () => 0);
    const ctrl = new KokoroPrefetchController({ prepare, cancelRemote });

    // Non-user-initiated calls are strictly ignored.
    const ignored = await ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p1",
      userInitiated: false,
    });
    expect(ignored.phase).toBe("idle");
    expect(ignored.autoplay).toBe(false);
    expect(prepare).not.toHaveBeenCalled();

    // Explicit opt-in prepares strictly the single next page (p2).
    const done = await ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p1",
      voice: "kokoro:af_heart",
      rate: 0,
      userInitiated: true,
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith({
      id: "book-1",
      currentPageId: "p1",
      voice: "kokoro:af_heart",
      rate: 0,
    });
    expect(done.phase).toBe("ready");
    expect(done.targetPageId).toBe("p2");
    expect(done.cacheHit).toBe(false);
    expect(done.timingMode).toBe("measured-segments");
    expect(done.maxAhead).toBe(1);
    expect(done.autoplay).toBe(false);
    expect(formatPrefetchBadgeLabel(done.phase)).toBe("Prepared");
  });

  it("distinguishes cache hit from cold generation", async () => {
    const prepare = vi.fn(async () =>
      makeReadyResponse({ status: "hit", cache_hit: true, elapsed_ms: 2 }),
    );
    const ctrl = new KokoroPrefetchController({ prepare, cancelRemote: async () => 0 });
    const res = await ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p1",
      userInitiated: true,
    });
    expect(res.phase).toBe("hit");
    expect(res.cacheHit).toBe(true);
    expect(res.elapsedMs).toBe(2);
    expect(formatPrefetchBadgeLabel(res.phase)).toBe("Cached hit");
  });

  it("skips pages that already have current saved or Maya narration", async () => {
    const pages = makePages();
    pages[1] = { ...pages[1], audio_file: "maya-p2.wav" };
    const statuses: PrefetchNarrationStatus[] = [
      {
        page_id: "p2",
        has_audio: true,
        freshness: "current",
        source_kind: "maya-recorded",
      },
    ];
    expect(hasCurrentOrSavedNarration(pages[1], statuses[0])).toBe(true);
    const candidate = findNextPrefetchCandidate(pages, "p1", statuses);
    expect(candidate.candidate).toBeNull();
    expect(candidate.reason).toBe("saved-or-maya-narration");

    // Even when status reports stale, recorded/Maya narration stays protected.
    const staleMaya: PrefetchNarrationStatus[] = [
      {
        page_id: "p2",
        has_audio: true,
        freshness: "stale",
        is_stale: true,
        source_kind: "maya-recorded",
      },
    ];
    expect(hasCurrentOrSavedNarration(pages[1], staleMaya[0])).toBe(true);

    // Non-protected stale TTS audio may be freshly prepared.
    const staleTts: PrefetchNarrationStatus[] = [
      {
        page_id: "p2",
        has_audio: true,
        freshness: "stale",
        is_stale: true,
        source_kind: "kokoro-tts",
      },
    ];
    expect(hasCurrentOrSavedNarration(pages[1], staleTts[0])).toBe(false);

    const prepare = vi.fn(async () => makeReadyResponse());
    const ctrl = new KokoroPrefetchController({ prepare, cancelRemote: async () => 0 });
    const skipped = await ctrl.prepareNext({
      bookId: "book-1",
      pages,
      currentPageId: "p1",
      statuses,
      userInitiated: true,
    });
    expect(skipped.phase).toBe("skipped");
    expect(skipped.reason).toBe("saved-or-maya-narration");
    expect(prepare).not.toHaveBeenCalled();
    expect(formatPrefetchBadgeLabel(skipped.phase)).toBe("Skipped");
  });

  it("cancels on explicit cancel, page switch, book switch, and ignores stale responses", async () => {
    let resolveFirst!: (value: KokoroPrepareResponse) => void;
    const prepare = vi.fn(
      () =>
        new Promise<KokoroPrepareResponse>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const cancelRemote = vi.fn(async () => 1);
    const ctrl = new KokoroPrefetchController({ prepare, cancelRemote });

    const pending = ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p1",
      userInitiated: true,
    });
    expect(ctrl.getState().phase).toBe("preparing");

    // Switching page cancels in-flight request and ignores its late resolution.
    ctrl.syncContext("book-1", "p2");
    expect(cancelRemote).toHaveBeenCalledTimes(1);
    expect(ctrl.getState().phase).toBe("idle");

    resolveFirst(makeReadyResponse({ status: "ready", page_id: "p2" }));
    await pending;
    expect(ctrl.getState().phase).toBe("idle");
    expect(ctrl.getState().cacheKey).toBeNull();

    // Explicit cancel transitions preparing -> cancelled.
    let resolveSecond!: (value: KokoroPrepareResponse) => void;
    prepare.mockImplementationOnce(
      () =>
        new Promise<KokoroPrepareResponse>((resolve) => {
          resolveSecond = resolve;
        }),
    );
    const second = ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p2",
      userInitiated: true,
    });
    expect(ctrl.getState().phase).toBe("preparing");
    const cancelledCount = await ctrl.cancel("user-cancelled");
    expect(cancelledCount).toBe(1);
    expect(ctrl.getState().phase).toBe("cancelled");
    expect(formatPrefetchBadgeLabel("cancelled")).toBe("Cancelled");

    resolveSecond(makeReadyResponse({ status: "ready", page_id: "p3" }));
    await second;
    expect(ctrl.getState().phase).toBe("cancelled");

    // Dispose cancels any active request silently.
    let resolveThird!: (value: KokoroPrepareResponse) => void;
    prepare.mockImplementationOnce(
      () =>
        new Promise<KokoroPrepareResponse>((resolve) => {
          resolveThird = resolve;
        }),
    );
    const third = ctrl.prepareNext({
      bookId: "book-1",
      pages: makePages(),
      currentPageId: "p1",
      userInitiated: true,
    });
    ctrl.dispose();
    expect(cancelRemote).toHaveBeenCalledTimes(3);
    resolveThird(makeReadyResponse({ status: "ready", page_id: "p2" }));
    await third;
    expect(ctrl.getState().phase).toBe("preparing");
  });

  it("skips when on the last page or when next page text is empty", async () => {
    const pages = makePages();
    pages[1] = { ...pages[1], text: "   " };
    const prepare = vi.fn(async () => makeReadyResponse());
    const ctrl = new KokoroPrefetchController({ prepare, cancelRemote: async () => 0 });

    const emptyNext = await ctrl.prepareNext({
      bookId: "book-1",
      pages,
      currentPageId: "p1",
      userInitiated: true,
    });
    expect(emptyNext.phase).toBe("skipped");
    expect(emptyNext.reason).toBe("next-page-empty");

    const lastPage = await ctrl.prepareNext({
      bookId: "book-1",
      pages,
      currentPageId: "p3",
      userInitiated: true,
    });
    expect(lastPage.phase).toBe("skipped");
    expect(lastPage.reason).toBe("no-next-page");
    expect(prepare).not.toHaveBeenCalled();
  });
});
