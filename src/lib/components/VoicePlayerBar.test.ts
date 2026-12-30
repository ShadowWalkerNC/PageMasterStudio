import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);

import VoicePlayerBar from "./VoicePlayerBar.svelte";

const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

type VoicePlayerProps = {
  hasRecordedAudio: boolean;
  audioAttached?: boolean;
  audioLoadState?: "idle" | "loading" | "ready" | "error" | "missing";
  audioErrorMessage?: string | null;
  onRetryAudio?: () => void;
  hasWords: boolean;
  isPlaying: boolean;
  isPausedRecorded: boolean;
  speaking: boolean;
  currentTime: number;
  duration: number;
  playbackSpeed: number;
  followAlong: boolean;
  autoAdvance: boolean;
  timingMode: string | null;
  measuredPhrase?: string | null;
  voiceSourceLabel: string;
  disabled?: boolean;
  onTogglePlay: () => void;
  onStop: () => void;
  onSeek: (seconds: number) => void;
  onToggleDeviceVoice: () => void;
  onSpeedChange: (speed: number) => void;
  onToggleFollowAlong: () => void;
  onToggleAutoAdvance: () => void;
};

function mountPlayer(overrides: Partial<VoicePlayerProps> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const props: VoicePlayerProps = {
    hasRecordedAudio: true,
    hasWords: true,
    isPlaying: false,
    isPausedRecorded: false,
    speaking: false,
    currentTime: 12,
    duration: 45,
    playbackSpeed: 1,
    followAlong: true,
    autoAdvance: false,
    timingMode: "exact",
    voiceSourceLabel: "Kokoro Voice",
    disabled: false,
    onTogglePlay: vi.fn(),
    onStop: vi.fn(),
    onSeek: vi.fn(),
    onToggleDeviceVoice: vi.fn(),
    onSpeedChange: vi.fn(),
    onToggleFollowAlong: vi.fn(),
    onToggleAutoAdvance: vi.fn(),
    ...overrides,
  };
  const app = mount(VoicePlayerBar, {
    target: host,
    props,
  });
  flushSync();
  mounted.push({ app, host });
  return { host, props };
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.app);
    entry.host.remove();
  }
  vi.restoreAllMocks();
});

describe("VoicePlayerBar", () => {
  it("renders a single Play/Pause control with zero native <audio controls> elements", () => {
    const { host, props } = mountPlayer();

    expect(host.querySelectorAll("audio")).toHaveLength(0);
    expect(host.querySelectorAll("audio[controls]")).toHaveLength(0);

    const playButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (b) => {
        const t = b.textContent?.trim();
        return t === "Play" || t === "Pause";
      },
    );
    expect(playButtons).toHaveLength(1);
    expect(playButtons[0].textContent?.trim()).toBe("Play");

    playButtons[0].click();
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
    expect(props.onToggleDeviceVoice).not.toHaveBeenCalled();

    // Playing state renders single Pause button and Stop button
    const { host: playingHost, props: playingProps } = mountPlayer({
      isPlaying: true,
      voiceSourceLabel: "Recorded",
    });
    const pauseButtons = Array.from(
      playingHost.querySelectorAll<HTMLButtonElement>("button"),
    ).filter((b) => {
      const t = b.textContent?.trim();
      return t === "Play" || t === "Pause";
    });
    expect(pauseButtons).toHaveLength(1);
    expect(pauseButtons[0].textContent?.trim()).toBe("Pause");

    const stopBtn = Array.from(playingHost.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Stop",
    );
    expect(stopBtn).toBeTruthy();
    stopBtn!.click();
    expect(playingProps.onStop).toHaveBeenCalledTimes(1);
  });

  it("displays formatted time, source pill, and triggers onSeek when scrubbing", () => {
    const { host, props } = mountPlayer({ currentTime: 12, duration: 45 });

    expect(host.querySelector(".voice-player-time")?.textContent?.trim()).toBe("0:12 / 0:45");
    expect(host.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("Kokoro Voice");

    const scrubber = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(scrubber).not.toBeNull();
    expect(scrubber.max).toBe("45");
    scrubber.value = "27.5";
    scrubber.dispatchEvent(new Event("input", { bubbles: true }));
    expect(props.onSeek).toHaveBeenCalledWith(27.5);
  });

  it("triggers onSpeedChange for speed selector and toggles Follow-along and Auto-turn", () => {
    const { host, props } = mountPlayer({
      playbackSpeed: 1,
      followAlong: true,
      autoAdvance: false,
    });

    const speedSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Playback speed"]')!;
    expect(speedSelect).not.toBeNull();
    expect(Array.from(speedSelect.options).map((o) => o.textContent?.trim())).toEqual([
      "0.85x",
      "1.0x",
      "1.15x",
    ]);

    speedSelect.value = "1.15";
    speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(props.onSpeedChange).toHaveBeenCalledWith(1.15);

    const followBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Follow-along",
    )!;
    expect(followBtn.getAttribute("aria-pressed")).toBe("true");
    followBtn.click();
    expect(props.onToggleFollowAlong).toHaveBeenCalledTimes(1);

    const autoBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Auto-turn",
    )!;
    expect(autoBtn.getAttribute("aria-pressed")).toBe("false");
    autoBtn.click();
    expect(props.onToggleAutoAdvance).toHaveBeenCalledTimes(1);
  });

  it("shows honest No recorded narration pill and Add narration action instead of Device Voice fallback", () => {
    const onOpenNarration = vi.fn();
    const { host, props } = mountPlayer({
      hasRecordedAudio: false,
      hasWords: true,
      speaking: false,
      voiceSourceLabel: "",
      onOpenNarration,
    } as Partial<VoicePlayerProps> & { onOpenNarration: () => void });

    expect(host.querySelector('input[type="range"]')).toBeNull();
    expect(host.querySelector('select[aria-label="Playback speed"]')).toBeNull();
    expect(host.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("No recorded narration");
    expect(host.textContent).not.toContain("Device Voice");

    const playButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
      (b) => {
        const t = b.textContent?.trim();
        return t === "Play" || t === "Pause";
      },
    );
    expect(playButtons).toHaveLength(0);

    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Add narration",
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();
    expect(onOpenNarration).toHaveBeenCalledTimes(1);
    expect(props.onToggleDeviceVoice).not.toHaveBeenCalled();
  });

  it("shows honest Word timing unavailable badge instead of guessing when exact timings are absent", () => {
    const { host } = mountPlayer({ timingMode: null, followAlong: true });
    expect(host.querySelector(".narration-sync-badge")?.textContent?.trim()).toBe(
      "Manual listening: word timing unavailable",
    );

    const { host: exactHost } = mountPlayer({ timingMode: "exact", followAlong: true });
    expect(exactHost.querySelector(".narration-sync-badge")?.textContent?.trim()).toBe(
      "Word sync",
    );
  });

  it("provides bounded manual replay with no guessed word synchronization", () => {
    const { host, props } = mountPlayer({ timingMode: null, followAlong: true, currentTime: 3, duration: 6 });
    const backward = host.querySelector<HTMLButtonElement>('button[aria-label="Rewind 5 seconds"]')!;
    const forward = host.querySelector<HTMLButtonElement>('button[aria-label="Forward 5 seconds"]')!;
    backward.click(); forward.click();
    expect(props.onSeek).toHaveBeenNthCalledWith(1, 0);
    expect(props.onSeek).toHaveBeenNthCalledWith(2, 6);
    const follow = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(b => b.textContent?.trim() === "Follow-along")!;
    expect(follow.disabled).toBe(true);
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    follow.click();
    expect(props.onToggleFollowAlong).not.toHaveBeenCalled();
    const { host: unavailable } = mountPlayer({ timingMode: null, duration: 0 });
    expect(unavailable.querySelector<HTMLButtonElement>('button[aria-label="Rewind 5 seconds"]')!.disabled).toBe(true);
    expect(unavailable.querySelector<HTMLButtonElement>('button[aria-label="Forward 5 seconds"]')!.disabled).toBe(true);
    const { host: exact } = mountPlayer({ timingMode: "exact" });
    expect(exact.querySelector(".voice-manual-seek")).toBeNull();
  });

  it("shows only the measured current phrase, with an honest distinct sync label", () => {
    const {host,props}=mountPlayer({timingMode:"measured-segments",measuredPhrase:"Moon!",followAlong:true,isPlaying:true});
    expect(host.querySelector(".narration-sync-badge")?.textContent?.trim()).toBe("Measured phrase sync");
    expect(host.querySelector(".voice-segment-readalong")?.textContent?.trim()).toBe("Moon!");
    expect(host.querySelector(".voice-segment-slot")).not.toBeNull();
    const {host:idle}=mountPlayer({timingMode:"measured-segments",measuredPhrase:null,followAlong:true,isPlaying:false});
    expect(idle.querySelector(".voice-segment-slot")).not.toBeNull();
    expect(idle.querySelector(".voice-segment-readalong")).toBeNull();
    expect(idle.querySelector<HTMLButtonElement>(".voice-stop-btn")?.disabled).toBe(true);
    const follow=Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(b=>b.textContent?.trim()==="Follow-along")!;
    expect(follow.disabled).toBe(false);
    follow.click(); expect(props.onToggleFollowAlong).toHaveBeenCalledTimes(1);
    const {host:hidden}=mountPlayer({timingMode:"measured-segments",measuredPhrase:"Moon!",followAlong:false});
    expect(hidden.querySelector(".voice-segment-readalong")).toBeNull();
    expect(hidden.querySelector(".voice-segment-slot")).not.toBeNull();
  });

  it("renders nothing when neither recorded audio nor words are present", () => {
    const { host } = mountPlayer({
      hasRecordedAudio: false,
      hasWords: false,
      voiceSourceLabel: "",
    });
    expect(host.querySelector(".voice-player-bar")).toBeNull();
  });

  it("shows truthful loading, load-error + Retry, and missing-file states when audio is attached", () => {
    const { host: loadingHost } = mountPlayer({
      hasRecordedAudio: false,
      audioAttached: true,
      audioLoadState: "loading",
      voiceSourceLabel: "",
    });
    expect(loadingHost.querySelector(".voice-source-loading")?.textContent).toContain("Loading narration");
    expect(loadingHost.textContent).not.toContain("No recorded narration");

    const onRetryAudio = vi.fn();
    const { host: errorHost } = mountPlayer({
      hasRecordedAudio: false,
      audioAttached: true,
      audioLoadState: "error",
      audioErrorMessage: "Disk read error",
      onRetryAudio,
      voiceSourceLabel: "",
    });
    expect(errorHost.querySelector(".voice-source-error")?.textContent).toContain("Narration load failed");
    expect(errorHost.textContent).not.toContain("No recorded narration");
    const retryBtn = errorHost.querySelector<HTMLButtonElement>('button[aria-label="Retry loading narration"]')!;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    expect(onRetryAudio).toHaveBeenCalledTimes(1);

    const { host: missingHost } = mountPlayer({
      hasRecordedAudio: false,
      audioAttached: true,
      audioLoadState: "missing",
      audioErrorMessage: "Missing file",
      voiceSourceLabel: "",
    });
    expect(missingHost.querySelector(".voice-source-missing-file")?.textContent).toContain("Narration file missing");
    expect(missingHost.textContent).not.toContain("No recorded narration");
  });
});
