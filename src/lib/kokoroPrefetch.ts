// Pure bounded next-page narration prefetch controller (local Kokoro cache only).
// - Explicit user opt-in only (zero autoplay, zero background polling).
// - Bounded to at most MAX_PREFETCH_AHEAD (1) page ahead.
// - Monotonic generation token invalidates stale responses on page switch,
//   book switch, cancel, or component unmount.
// - Skips pages that already have current saved or Maya/recorded narration.

export const MAX_PREFETCH_AHEAD = 1 as const;

export type KokoroPrefetchPhase =
  | "idle"
  | "preparing"
  | "hit"
  | "ready"
  | "cancelled"
  | "skipped"
  | "error";

export interface PrefetchPageRef {
  id: string;
  position: number;
  text: string;
  audio_file: string | null;
}

export interface PrefetchNarrationStatus {
  page_id: string;
  has_audio: boolean;
  freshness: "none" | "current" | "stale" | "unverified";
  is_stale?: boolean;
  source_kind?: string;
}

export interface KokoroPrepareRequest {
  id: string;
  currentPageId: string;
  voice: string | null;
  rate: number;
}

export interface KokoroPrepareResponse {
  status: "hit" | "ready" | "cancelled" | "skipped";
  book_id: string;
  page_id: string | null;
  cache_key: string | null;
  elapsed_ms: number;
  timing_mode: string | null;
  cache_hit: boolean;
  reason: string | null;
}

export interface KokoroPrefetchSnapshot {
  phase: KokoroPrefetchPhase;
  bookId: string | null;
  currentPageId: string | null;
  targetPageId: string | null;
  targetPosition: number | null;
  cacheKey: string | null;
  elapsedMs: number | null;
  timingMode: string | null;
  cacheHit: boolean;
  reason: string | null;
  error: string | null;
  generation: number;
  maxAhead: typeof MAX_PREFETCH_AHEAD;
  autoplay: false;
}

export interface NextPrefetchCandidate {
  candidate: PrefetchPageRef | null;
  skippedPageId: string | null;
  skippedPosition: number | null;
  reason: string | null;
}

export interface KokoroPrefetchOptions {
  prepare: (request: KokoroPrepareRequest) => Promise<KokoroPrepareResponse>;
  cancelRemote: () => Promise<number>;
  onChange?: (snapshot: KokoroPrefetchSnapshot) => void;
}

export interface PrepareNextArgs {
  bookId: string;
  pages: readonly PrefetchPageRef[];
  currentPageId: string;
  statuses?: readonly PrefetchNarrationStatus[];
  voice?: string | null;
  rate?: number;
  userInitiated: boolean;
}

export function createInitialPrefetchSnapshot(): KokoroPrefetchSnapshot {
  return {
    phase: "idle",
    bookId: null,
    currentPageId: null,
    targetPageId: null,
    targetPosition: null,
    cacheKey: null,
    elapsedMs: null,
    timingMode: null,
    cacheHit: false,
    reason: null,
    error: null,
    generation: 0,
    maxAhead: MAX_PREFETCH_AHEAD,
    autoplay: false,
  };
}

function isProtectedSourceKind(sourceKind: string | undefined): boolean {
  if (!sourceKind) return false;
  const norm = sourceKind.toLowerCase();
  return norm.includes("maya") || norm.includes("record") || norm.includes("human") || norm.includes("import");
}

export function hasCurrentOrSavedNarration(
  page: PrefetchPageRef,
  status?: PrefetchNarrationStatus | null,
): boolean {
  const hasFile = Boolean(page.audio_file && page.audio_file.trim().length > 0);
  const hasAudio = hasFile || Boolean(status?.has_audio);
  if (!hasAudio) return false;

  if (isProtectedSourceKind(status?.source_kind)) {
    return true;
  }

  // If no freshness row exists yet or audio is current/unverified, treat as saved and skip.
  if (!status) return true;
  if (status.freshness === "stale" || status.is_stale === true) {
    return false;
  }
  return status.freshness === "current" || status.freshness === "unverified" || hasFile;
}

export function findNextPrefetchCandidate(
  pages: readonly PrefetchPageRef[],
  currentPageId: string,
  statuses?: readonly PrefetchNarrationStatus[],
): NextPrefetchCandidate {
  const ordered = [...pages].sort((a, b) => a.position - b.position);
  const currentIdx = ordered.findIndex((p) => p.id === currentPageId);
  if (currentIdx < 0) {
    return {
      candidate: null,
      skippedPageId: null,
      skippedPosition: null,
      reason: "current-page-not-found",
    };
  }

  const nextIdx = currentIdx + MAX_PREFETCH_AHEAD;
  if (nextIdx >= ordered.length) {
    return {
      candidate: null,
      skippedPageId: null,
      skippedPosition: null,
      reason: "no-next-page",
    };
  }

  const nextPage = ordered[nextIdx];
  if (!nextPage.text.trim()) {
    return {
      candidate: null,
      skippedPageId: nextPage.id,
      skippedPosition: nextPage.position,
      reason: "next-page-empty",
    };
  }

  const status = statuses?.find((s) => s.page_id === nextPage.id) ?? null;
  if (hasCurrentOrSavedNarration(nextPage, status)) {
    const reason = isProtectedSourceKind(status?.source_kind)
      ? "saved-or-maya-narration"
      : "already-has-current-narration";
    return {
      candidate: null,
      skippedPageId: nextPage.id,
      skippedPosition: nextPage.position,
      reason,
    };
  }

  return {
    candidate: nextPage,
    skippedPageId: null,
    skippedPosition: null,
    reason: null,
  };
}

export function formatPrefetchBadgeLabel(phase: KokoroPrefetchPhase): string {
  switch (phase) {
    case "preparing":
      return "Preparing…";
    case "hit":
      return "Cached hit";
    case "ready":
      return "Prepared";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    case "error":
      return "Prepare failed";
    default:
      return "";
  }
}

export class KokoroPrefetchController {
  private readonly prepareFn: KokoroPrefetchOptions["prepare"];
  private readonly cancelRemoteFn: KokoroPrefetchOptions["cancelRemote"];
  private onChange: KokoroPrefetchOptions["onChange"];
  private state: KokoroPrefetchSnapshot = createInitialPrefetchSnapshot();
  private generation = 0;
  private inFlight = false;
  private disposed = false;

  constructor(options: KokoroPrefetchOptions) {
    this.prepareFn = options.prepare;
    this.cancelRemoteFn = options.cancelRemote;
    this.onChange = options.onChange;
  }

  getState(): KokoroPrefetchSnapshot {
    return { ...this.state };
  }

  isPreparing(): boolean {
    return this.inFlight && this.state.phase === "preparing";
  }

  private emit(next: KokoroPrefetchSnapshot): KokoroPrefetchSnapshot {
    this.state = next;
    if (!this.disposed && this.onChange) {
      this.onChange({ ...next });
    }
    return { ...next };
  }

  async prepareNext(args: PrepareNextArgs): Promise<KokoroPrefetchSnapshot> {
    if (this.disposed || !args.userInitiated) {
      return this.getState();
    }

    const hadInFlight = this.inFlight;
    const token = ++this.generation;
    if (hadInFlight) {
      this.inFlight = false;
      void this.cancelRemoteFn().catch(() => {});
    }

    const check = findNextPrefetchCandidate(args.pages, args.currentPageId, args.statuses);
    if (!check.candidate) {
      return this.emit({
        phase: "skipped",
        bookId: args.bookId,
        currentPageId: args.currentPageId,
        targetPageId: check.skippedPageId,
        targetPosition: check.skippedPosition,
        cacheKey: null,
        elapsedMs: 0,
        timingMode: null,
        cacheHit: false,
        reason: check.reason,
        error: null,
        generation: token,
        maxAhead: MAX_PREFETCH_AHEAD,
        autoplay: false,
      });
    }

    const target = check.candidate;
    this.inFlight = true;
    this.emit({
      phase: "preparing",
      bookId: args.bookId,
      currentPageId: args.currentPageId,
      targetPageId: target.id,
      targetPosition: target.position,
      cacheKey: null,
      elapsedMs: null,
      timingMode: null,
      cacheHit: false,
      reason: null,
      error: null,
      generation: token,
      maxAhead: MAX_PREFETCH_AHEAD,
      autoplay: false,
    });

    try {
      const response = await this.prepareFn({
        id: args.bookId,
        currentPageId: args.currentPageId,
        voice: args.voice ?? null,
        rate: args.rate ?? 0,
      });

      if (this.disposed || token !== this.generation) {
        return this.getState();
      }

      this.inFlight = false;
      const phase: KokoroPrefetchPhase = response.status;
      return this.emit({
        phase,
        bookId: args.bookId,
        currentPageId: args.currentPageId,
        targetPageId: response.page_id ?? target.id,
        targetPosition: target.position,
        cacheKey: response.cache_key,
        elapsedMs: response.elapsed_ms,
        timingMode: response.timing_mode,
        cacheHit: response.cache_hit,
        reason: response.reason,
        error: null,
        generation: token,
        maxAhead: MAX_PREFETCH_AHEAD,
        autoplay: false,
      });
    } catch (err: unknown) {
      if (this.disposed || token !== this.generation) {
        return this.getState();
      }
      this.inFlight = false;
      return this.emit({
        phase: "error",
        bookId: args.bookId,
        currentPageId: args.currentPageId,
        targetPageId: target.id,
        targetPosition: target.position,
        cacheKey: null,
        elapsedMs: null,
        timingMode: null,
        cacheHit: false,
        reason: null,
        error: err instanceof Error ? err.message : String(err),
        generation: token,
        maxAhead: MAX_PREFETCH_AHEAD,
        autoplay: false,
      });
    }
  }

  async cancel(reason = "cancelled"): Promise<number> {
    const wasActive = this.inFlight || this.state.phase === "preparing";
    const token = ++this.generation;
    this.inFlight = false;

    if (wasActive && !this.disposed) {
      this.emit({
        ...this.state,
        phase: "cancelled",
        reason,
        error: null,
        generation: token,
        autoplay: false,
      });
    }

    if (!wasActive) {
      return 0;
    }
    try {
      return await this.cancelRemoteFn();
    } catch {
      return 0;
    }
  }

  syncContext(bookId: string | null, currentPageId: string | null): void {
    const changed =
      this.state.bookId !== null &&
      (this.state.bookId !== bookId || this.state.currentPageId !== currentPageId);
    if (!changed) return;

    const wasActive = this.inFlight || this.state.phase === "preparing";
    const token = ++this.generation;
    this.inFlight = false;
    if (wasActive) {
      void this.cancelRemoteFn().catch(() => {});
    }
    if (!this.disposed) {
      this.emit({
        ...createInitialPrefetchSnapshot(),
        bookId,
        currentPageId,
        generation: token,
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    const wasActive = this.inFlight || this.state.phase === "preparing";
    this.disposed = true;
    this.generation += 1;
    this.inFlight = false;
    this.onChange = undefined;
    if (wasActive) {
      void this.cancelRemoteFn().catch(() => {});
    }
  }
}
