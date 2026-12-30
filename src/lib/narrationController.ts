/**
 * Pure, testable playback & error-recovery controller for PageMaster narration.
 * Enforces:
 * - Honest states: not-yet-generated, missing-audio, load-failed, playback-failed, speech-unavailable.
 * - Mutual exclusion between recorded `<audio>` playback and device-voice `speechSynthesis`.
 * - Monotonic generation guards so stale async audio loads or late cancelled-utterance callbacks
 *   never clobber the active page or active word highlight.
 * - Preserves `PageNarrationStatus.freshness` (`current | stale | unverified | none`) verbatim.
 */
import {
  buildSpokenWindow,
  resolveWordIndexAtCharOffset,
  resolveWordIndexAtTimeMs,
  type NarrationTimingMode,
  type NarrationTimings,
  type SpokenWindow,
} from "./wordNarration";

export type NativeAudioFormat = "wav" | "mp3" | "ogg" | "m4a" | "webm";
export type NarrationFreshness = "none" | "current" | "stale" | "unverified";
export type AudioLoadState = "idle" | "loading" | "ready" | "error" | "missing";

export type NarrationStatus =
  | "idle-not-generated"
  | "loading"
  | "ready"
  | "playing-recorded"
  | "paused-recorded"
  | "speaking-device-voice"
  | "missing-audio"
  | "error-load-failed"
  | "error-playback-failed"
  | "error-speech-unavailable";

export interface AudioPort {
  src: string | null;
  currentTime: number;
  paused: boolean;
  load(): void;
  play(): Promise<void>;
  pause(): void;
  setOnEnded(cb: () => void): void;
}

export interface SpeechUtteranceHandle {
  text: string;
  onBoundary?: (charIndex: number) => void;
  onEnd?: () => void;
  onError?: () => void;
}

export interface SpeechPort {
  speak(handle: SpeechUtteranceHandle): void;
  cancel(): void;
}

export interface LoadNarrationPageInput {
  pageId: string;
  words: string[];
  audioFile: string | null;
  freshness: NarrationFreshness;
  timings?: NarrationTimings | null;
}

export interface NarrationSnapshot {
  status: NarrationStatus;
  pageId: string | null;
  audioFile: string | null;
  audioFormat: NativeAudioFormat | null;
  audioUri: string | null;
  freshness: NarrationFreshness;
  freshnessNotice: string | null;
  activeWordIndex: number | null;
  timingMode: NarrationTimingMode | null;
  errorMessage: string | null;
}

export interface NarrationControllerDeps {
  audio: AudioPort;
  speech: SpeechPort | null;
  loadAudio: (pageId: string) => Promise<string | null>;
  onChange?: (snapshot: NarrationSnapshot) => void;
}

const SUPPORTED_AUDIO_FORMATS = new Set<string>(["wav", "mp3", "ogg", "m4a", "webm"]);

export function detectAudioFormat(filename: string | null): NativeAudioFormat | null {
  if (!filename) return null;
  const dot = filename.lastIndexOf(".");
  if (dot < 0 || dot === filename.length - 1) return null;
  const ext = filename.slice(dot + 1).toLowerCase();
  return SUPPORTED_AUDIO_FORMATS.has(ext) ? (ext as NativeAudioFormat) : null;
}

/**
 * Derive truthful UI audio load state distinguishing attached audio from loaded audio URI.
 */
export function deriveAudioLoadState(
  status: NarrationStatus,
  audioFile: string | null | undefined,
  audioUri: string | null | undefined,
): AudioLoadState {
  const attached = Boolean(audioFile);
  const loaded = Boolean(audioUri);
  if (status === "loading") return "loading";
  if (status === "missing-audio") return "missing";
  if (status === "error-load-failed") return "error";
  if (loaded) return "ready";
  if (attached) return "loading";
  return "idle";
}

/**
 * Key audio loading strictly on source book + page + attached filename (never slice slotIndex).
 */
export function buildAudioIdentityKey(
  bookId: string,
  pageId: string | null | undefined,
  audioFile: string | null | undefined,
): string {
  return `${bookId}::${pageId ?? ""}::${audioFile ?? ""}`;
}

function freshnessNoticeFor(freshness: NarrationFreshness): string | null {
  if (freshness === "stale") {
    return "Narration may be out of date (page text changed since this audio was attached).";
  }
  if (freshness === "unverified") {
    return "Narration status is unverified (missing or mismatched narration metadata).";
  }
  return null;
}

export function createNarrationController(deps: NarrationControllerDeps) {
  let pageGeneration = 0;
  let utteranceGeneration = 0;
  let currentWords: string[] = [];
  let activeWindow: SpokenWindow | null = null;
  let storedTimings: NarrationTimings | null = null;

  let snapshot: NarrationSnapshot = {
    status: "idle-not-generated",
    pageId: null,
    audioFile: null,
    audioFormat: null,
    audioUri: null,
    freshness: "none",
    freshnessNotice: null,
    activeWordIndex: null,
    timingMode: null,
    errorMessage: null,
  };

  function emit(patch: Partial<NarrationSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    deps.onChange?.(snapshot);
  }

  function stopSpeechInternal() {
    const wasActive = activeWindow !== null || snapshot.status === "speaking-device-voice";
    utteranceGeneration += 1;
    activeWindow = null;
    if (wasActive && deps.speech) {
      try {
        deps.speech.cancel();
      } catch {
        // Optional speech teardown must never throw.
      }
    }
  }

  function stopRecordedInternal() {
    deps.audio.pause();
    deps.audio.currentTime = 0;
  }

  deps.audio.setOnEnded(() => {
    if (snapshot.status === "playing-recorded") {
      emit({ status: "ready", activeWordIndex: null });
    }
  });

  async function loadPage(input: LoadNarrationPageInput): Promise<void> {
    const myGen = ++pageGeneration;
    stopSpeechInternal();
    stopRecordedInternal();
    currentWords = [...input.words];
    storedTimings =
      input.freshness === "current" && input.timings?.mode === "exact"
        ? input.timings
        : null;

    const audioFormat = detectAudioFormat(input.audioFile);
    const freshnessNotice = freshnessNoticeFor(input.freshness);

    if (!input.audioFile) {
      deps.audio.src = null;
      emit({
        status: "idle-not-generated",
        pageId: input.pageId,
        audioFile: null,
        audioFormat: null,
        audioUri: null,
        freshness: input.freshness,
        freshnessNotice,
        activeWordIndex: null,
        timingMode: null,
        errorMessage: null,
      });
      return;
    }

    emit({
      status: "loading",
      pageId: input.pageId,
      audioFile: input.audioFile,
      audioFormat,
      audioUri: null,
      freshness: input.freshness,
      freshnessNotice,
      activeWordIndex: null,
      timingMode: storedTimings ? storedTimings.mode : null,
      errorMessage: null,
    });

    try {
      const uri = await deps.loadAudio(input.pageId);
      if (myGen !== pageGeneration) return;
      if (!uri) {
        deps.audio.src = null;
        emit({
          status: "missing-audio",
          audioUri: null,
          errorMessage: `Recorded audio file (${input.audioFile}) is missing from local storage.`,
        });
        return;
      }
      deps.audio.src = uri;
      deps.audio.load();
      emit({
        status: "ready",
        audioUri: uri,
        errorMessage: null,
      });
    } catch (e: unknown) {
      if (myGen !== pageGeneration) return;
      const msg = e instanceof Error ? e.message : String(e);
      deps.audio.src = null;
      emit({
        status: "error-load-failed",
        audioUri: null,
        errorMessage: `Could not load narration audio: ${msg}`,
      });
    }
  }

  async function playRecorded(): Promise<void> {
    stopSpeechInternal();
    if (!snapshot.audioUri) {
      if (snapshot.status === "loading") {
        return;
      }
      emit({
        status: snapshot.audioFile ? "missing-audio" : "idle-not-generated",
        activeWordIndex: null,
        errorMessage: snapshot.audioFile
          ? "Recorded audio is unavailable for this page."
          : "No narration has been recorded or generated for this page yet.",
      });
      return;
    }
    const myGen = pageGeneration;
    try {
      await deps.audio.play();
      if (myGen !== pageGeneration) return;
      emit({
        status: "playing-recorded",
        activeWordIndex: null,
        errorMessage: null,
      });
    } catch (e: unknown) {
      if (myGen !== pageGeneration) return;
      const msg = e instanceof Error ? e.message : String(e);
      emit({
        status: "error-playback-failed",
        activeWordIndex: null,
        errorMessage: `Could not play recorded narration: ${msg}`,
      });
    }
  }

  function pauseRecorded(): void {
    if (snapshot.status !== "playing-recorded") return;
    deps.audio.pause();
    emit({ status: "paused-recorded" });
  }

  function speakFromWord(fromIndex: number): void {
    deps.audio.pause();
    stopSpeechInternal();
    if (!deps.speech) {
      emit({
        status: "error-speech-unavailable",
        activeWordIndex: null,
        errorMessage: "Device voice narration is unavailable in this environment.",
      });
      return;
    }
    const win = buildSpokenWindow(currentWords, fromIndex);
    if (!win.text) {
      emit({ activeWordIndex: null });
      return;
    }
    activeWindow = win;
    const myPageGen = pageGeneration;
    const myUtterGen = utteranceGeneration;
    const initialWord = win.spans[0]?.wordIndex ?? null;

    const handle: SpeechUtteranceHandle = {
      text: win.text,
      onBoundary(charIndex: number) {
        if (myPageGen !== pageGeneration || myUtterGen !== utteranceGeneration || !activeWindow) {
          return;
        }
        const resolved = resolveWordIndexAtCharOffset(activeWindow, charIndex);
        if (resolved !== null) {
          emit({ activeWordIndex: resolved });
        }
      },
      onEnd() {
        if (myPageGen !== pageGeneration || myUtterGen !== utteranceGeneration) return;
        activeWindow = null;
        emit({
          status: snapshot.audioUri ? "ready" : "idle-not-generated",
          activeWordIndex: null,
        });
      },
      onError() {
        if (myPageGen !== pageGeneration || myUtterGen !== utteranceGeneration) return;
        activeWindow = null;
        emit({
          status: "error-speech-unavailable",
          activeWordIndex: null,
          errorMessage: "Device voice narration failed while speaking.",
        });
      },
    };

    emit({
      status: "speaking-device-voice",
      activeWordIndex: initialWord,
      errorMessage: null,
    });
    try {
      deps.speech.speak(handle);
    } catch (e: unknown) {
      if (myPageGen !== pageGeneration || myUtterGen !== utteranceGeneration) return;
      activeWindow = null;
      const msg = e instanceof Error ? e.message : String(e);
      emit({
        status: "error-speech-unavailable",
        activeWordIndex: null,
        errorMessage: `Device voice narration could not start: ${msg}`,
      });
    }
  }

  function stopAll(): void {
    stopSpeechInternal();
    stopRecordedInternal();
    emit({
      status: snapshot.audioUri
        ? "ready"
        : snapshot.audioFile
          ? snapshot.status
          : "idle-not-generated",
      activeWordIndex: null,
    });
  }

  function resolveActiveTimings(_durationSec: number): NarrationTimings | null {
    if (snapshot.freshness !== "current") return null;
    if (!storedTimings || storedTimings.mode !== "exact") return null;
    return storedTimings;
  }

  function syncRecordedPlaybackTime(currentTimeSec: number, durationSec: number): void {
    if (snapshot.status !== "playing-recorded") return;
    if (!Number.isFinite(currentTimeSec) || currentTimeSec < 0) return;
    const timings = resolveActiveTimings(durationSec);
    if (!timings) {
      if (snapshot.activeWordIndex !== null || snapshot.timingMode !== null) {
        emit({ activeWordIndex: null, timingMode: null });
      }
      return;
    }
    const resolved = resolveWordIndexAtTimeMs(timings.cues, currentTimeSec * 1000);
    if (resolved !== snapshot.activeWordIndex || timings.mode !== snapshot.timingMode) {
      emit({ activeWordIndex: resolved, timingMode: timings.mode });
    }
  }

  async function seekToWord(wordIndex: number, durationSec: number): Promise<void> {
    if (!snapshot.audioUri) {
      speakFromWord(wordIndex);
      return;
    }
    const timings = resolveActiveTimings(durationSec);
    if (!timings) {
      // Exact word timings unavailable: never invent offsets or talk over recorded audio.
      return;
    }
    const cue = timings.cues.find((c) => c.i === wordIndex) ?? timings.cues[0];
    if (!cue) return;
    stopSpeechInternal();
    deps.audio.currentTime = Math.max(0, cue.s / 1000);
    await playRecorded();
    if (snapshot.status === "playing-recorded") {
      emit({ activeWordIndex: cue.i, timingMode: timings.mode });
    }
  }

  function getSnapshot(): NarrationSnapshot {
    return snapshot;
  }

  return {
    loadPage,
    playRecorded,
    pauseRecorded,
    speakFromWord,
    syncRecordedPlaybackTime,
    seekToWord,
    stopAll,
    getSnapshot,
  };
}
