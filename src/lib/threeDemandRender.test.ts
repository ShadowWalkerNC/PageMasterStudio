// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createDemandRenderLoop } from "./threeDemandRender";

function createFakeRaf() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let requestCount = 0;

  return {
    get queuedCount() {
      return queued.size;
    },
    get requestCount() {
      return requestCount;
    },
    cancelled,
    requestFrame(cb: FrameRequestCallback): number {
      requestCount += 1;
      const id = nextId++;
      queued.set(id, cb);
      return id;
    },
    cancelFrame(id: number): void {
      cancelled.push(id);
      queued.delete(id);
    },
    flushNext(nowMs: number): boolean {
      const first = queued.entries().next();
      if (first.done) return false;
      const [id, cb] = first.value;
      queued.delete(id);
      cb(nowMs);
      return true;
    },
  };
}

describe("createDemandRenderLoop", () => {
  it("keeps zero queued frames when idle before any requestRender", () => {
    const raf = createFakeRaf();
    let frames = 0;
    const loop = createDemandRenderLoop({
      onFrame: () => {
        frames += 1;
        return false;
      },
      isHidden: () => false,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    expect(frames).toBe(0);
    expect(raf.queuedCount).toBe(0);
    expect(raf.requestCount).toBe(0);
    expect(loop.isScheduled()).toBe(false);
    expect(loop.isDirty()).toBe(false);
  });

  it("coalesces repeated requestRender calls into one queued frame", () => {
    const raf = createFakeRaf();
    const seenTimes: number[] = [];
    const loop = createDemandRenderLoop({
      onFrame: (now) => {
        seenTimes.push(now);
        return false;
      },
      isHidden: () => false,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    loop.requestRender();
    loop.requestRender();
    loop.requestRender();

    expect(raf.queuedCount).toBe(1);
    expect(raf.requestCount).toBe(1);
    expect(loop.isScheduled()).toBe(true);

    expect(raf.flushNext(16.7)).toBe(true);
    expect(seenTimes).toEqual([16.7]);
    expect(raf.queuedCount).toBe(0);
    expect(loop.isScheduled()).toBe(false);
    expect(loop.isDirty()).toBe(false);
  });

  it("keeps stepping only while onFrame returns true and stops when settled", () => {
    const raf = createFakeRaf();
    let remaining = 2;
    const timestamps: number[] = [];
    const loop = createDemandRenderLoop({
      onFrame: (now) => {
        timestamps.push(now);
        if (remaining > 0) {
          remaining -= 1;
          return true;
        }
        return false;
      },
      isHidden: () => false,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    loop.requestRender();
    expect(raf.queuedCount).toBe(1);

    raf.flushNext(100);
    expect(raf.queuedCount).toBe(1);
    raf.flushNext(116);
    expect(raf.queuedCount).toBe(1);
    raf.flushNext(132);
    expect(raf.queuedCount).toBe(0);
    expect(timestamps).toEqual([100, 116, 132]);
    expect(loop.isScheduled()).toBe(false);
    expect(loop.isDirty()).toBe(false);
  });

  it("re-schedules if requestRender is called re-entrantly inside onFrame", () => {
    const raf = createFakeRaf();
    let count = 0;
    const loop = createDemandRenderLoop({
      onFrame: () => {
        count += 1;
        if (count === 1) loop.requestRender();
        return false;
      },
      isHidden: () => false,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    loop.requestRender();
    raf.flushNext(10);
    expect(count).toBe(1);
    expect(raf.queuedCount).toBe(1);

    raf.flushNext(26);
    expect(count).toBe(2);
    expect(raf.queuedCount).toBe(0);
  });

  it("pauses when hidden and resumes dirty work when visible again", () => {
    const raf = createFakeRaf();
    let hidden = true;
    let frames = 0;
    const loop = createDemandRenderLoop({
      onFrame: () => {
        frames += 1;
        return false;
      },
      isHidden: () => hidden,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    // Request while hidden queues 0 frames and preserves dirty state.
    loop.requestRender();
    expect(raf.queuedCount).toBe(0);
    expect(loop.isDirty()).toBe(true);
    expect(loop.isScheduled()).toBe(false);

    // Becoming visible resumes rendering immediately.
    hidden = false;
    loop.onVisibilityChange();
    expect(raf.queuedCount).toBe(1);
    raf.flushNext(50);
    expect(frames).toBe(1);
    expect(raf.queuedCount).toBe(0);
    expect(loop.isDirty()).toBe(false);

    // Hiding while a frame is queued cancels rAF and preserves dirty state.
    loop.requestRender();
    expect(raf.queuedCount).toBe(1);
    hidden = true;
    loop.onVisibilityChange();
    expect(raf.queuedCount).toBe(0);
    expect(raf.cancelled).toHaveLength(1);
    expect(loop.isDirty()).toBe(true);

    // Becoming visible resumes the preserved dirty frame.
    hidden = false;
    loop.onVisibilityChange();
    expect(raf.queuedCount).toBe(1);
    raf.flushNext(80);
    expect(frames).toBe(2);
    expect(raf.queuedCount).toBe(0);
  });

  it("cancels pending rAF and ignores future requests when disposed", () => {
    const raf = createFakeRaf();
    let frames = 0;
    const loop = createDemandRenderLoop({
      onFrame: () => {
        frames += 1;
        return true;
      },
      isHidden: () => false,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    loop.requestRender();
    expect(raf.queuedCount).toBe(1);

    loop.dispose();
    expect(raf.queuedCount).toBe(0);
    expect(raf.cancelled).toHaveLength(1);
    expect(loop.isScheduled()).toBe(false);
    expect(loop.isDirty()).toBe(false);

    loop.requestRender();
    loop.onVisibilityChange();
    expect(raf.queuedCount).toBe(0);
    expect(frames).toBe(0);
  });
});
