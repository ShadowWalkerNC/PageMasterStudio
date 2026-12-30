export interface DemandRenderLoopOptions {
  /** Render one frame. Return true to keep stepping (active tween), false when settled. */
  onFrame: (nowMs: number) => boolean;
  /** Returns true when rendering should pause (e.g. document.hidden). */
  isHidden?: () => boolean;
  /** Injectable requestAnimationFrame implementation. */
  requestFrame?: (callback: FrameRequestCallback) => number;
  /** Injectable cancelAnimationFrame implementation. */
  cancelFrame?: (handle: number) => void;
}

export interface DemandRenderLoop {
  /** Request a frame on demand. Coalesces repeated calls while one frame is queued. */
  requestRender: () => void;
  /** Handle visibility changes: pauses queued rAF while hidden and resumes when visible if dirty. */
  onVisibilityChange: () => void;
  /** Cancel any queued frame and permanently stop scheduling. */
  dispose: () => void;
  /** Whether a frame callback is currently queued. */
  isScheduled: () => boolean;
  /** Whether a frame is pending (for example, requested while hidden). */
  isDirty: () => boolean;
}

function defaultIsHidden(): boolean {
  return typeof document !== "undefined" ? document.hidden : false;
}

function defaultRequestFrame(callback: FrameRequestCallback): number {
  const host = typeof window !== "undefined" ? window : globalThis;
  return host.requestAnimationFrame(callback);
}

function defaultCancelFrame(handle: number): void {
  const host = typeof window !== "undefined" ? window : globalThis;
  host.cancelAnimationFrame(handle);
}

/**
 * Demand-driven rAF controller for WebGL views.
 * Keeps 0 queued frames when idle or hidden, coalesces duplicate requests,
 * steps continuously only while onFrame returns true, and resumes cleanly
 * when visibility returns with a dirty frame pending.
 */
export function createDemandRenderLoop(options: DemandRenderLoopOptions): DemandRenderLoop {
  const {
    onFrame,
    isHidden = defaultIsHidden,
    requestFrame = defaultRequestFrame,
    cancelFrame = defaultCancelFrame,
  } = options;

  let rafId: number | null = null;
  let dirty = false;
  let disposed = false;

  function scheduleIfReady(): void {
    if (disposed || !dirty || rafId !== null || isHidden()) return;
    rafId = requestFrame(tick);
  }

  function tick(nowMs: number): void {
    rafId = null;
    if (disposed) return;
    if (isHidden()) {
      dirty = true;
      return;
    }

    dirty = false;
    const keepStepping = onFrame(nowMs);
    if (disposed) return;

    if (keepStepping || dirty) {
      dirty = true;
      scheduleIfReady();
    }
  }

  function requestRender(): void {
    if (disposed) return;
    dirty = true;
    scheduleIfReady();
  }

  function onVisibilityChange(): void {
    if (disposed) return;
    if (isHidden()) {
      if (rafId !== null) {
        const pending = rafId;
        rafId = null;
        dirty = true;
        cancelFrame(pending);
      }
      return;
    }
    scheduleIfReady();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    dirty = false;
    if (rafId !== null) {
      const pending = rafId;
      rafId = null;
      cancelFrame(pending);
    }
  }

  return {
    requestRender,
    onVisibilityChange,
    dispose,
    isScheduled: () => rafId !== null,
    isDirty: () => dirty,
  };
}
