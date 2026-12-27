<script lang="ts">
  import { tick, untrack } from "svelte";
  import * as api from "../api";
  import {
    getReaderState,
    listNarrationStatus,
    readCoverImage,
    readPageAudio,
    readPageImage,
    saveReaderState,
  } from "../api";
  import {
    clearInk,
    COVER_PAGE_ID,
    INK_ALPHA,
    INK_COLOR,
    INK_WIDTH,
    loadInk,
    normalizePoint,
    parse as parseInk,
    saveInk,
    serialize as serializeInk,
    type InkPoint,
    type InkStrokes,
  } from "../ink";
  import {
    clampTypeScale,
    DESK_THEMES,
    kidsBaseScale,
    loadSettings,
    resolveKidsMode,
    saveSettings,
    TYPE_SCALE_STEP,
    type AudienceMode,
    type DeskTheme,
  } from "../readerSettings";
  import { parseStoryBlocks } from "../richtext";
  import { inkCanvasBackingSize } from "../readerCanvasLayout";
  import {
    createNarrationController,
    type AudioPort,
    type NarrationFreshness,
    type NarrationSnapshot,
    type SpeechPort,
    type SpeechUtteranceHandle,
  } from "../narrationController";
  import {
    ageBandLabel,
    trimAspectRatio,
    type PageNarrationStatus,
    type Publication,
  } from "../types";
  import {
    collectPageWords,
    countSentences,
    countWords,
    parseNarrationTimings,
    splitRunPreservingSpaces,
    type RunPart,
  } from "../wordNarration";
  import StudyNotesPanel from "./StudyNotesPanel.svelte";
  import VoicePlayerBar from "./VoicePlayerBar.svelte";

  function trimAspectNumber(trim: string): number {
    switch (trim) {
      case "portrait-8.5x11":
        return 8.5 / 11;
      case "trade-6x9":
        return 6 / 9;
      default:
        return 1;
    }
  }

  interface Props {
    publication: Publication;
    onBack: () => void;
    onEdit?: (pageId?: string | null) => void;
    readerMode?: "flat" | "3d";
    onModeChange?: (mode: "flat" | "3d") => void;
    /** Page to open on (cover = 0); lets the parent preserve position across reader modes. */
    initialIndex?: number;
    onIndexChange?: (index: number) => void;
  }

  let {
    publication,
    onBack,
    onEdit,
    readerMode = "flat",
    onModeChange,
    initialIndex = 0,
    onIndexChange,
  }: Props = $props();

  function clampIndex(i: number): number {
    return Math.min(Math.max(0, i), publication.pages.length);
  }

  let flow = $state<HTMLDivElement | null>(null);
  let viewWidth = $state(0);
  let artHeight = $state(96);

  function measureFlow() {
    if (!flow) return;
    const w = flow.clientWidth;
    if (w <= 0) return;
    viewWidth = w;
    const caption = flow.querySelector("figcaption");
    const reserve = Math.min(
      Math.ceil(flow.clientHeight * 0.3),
      caption?.getBoundingClientRect().height ?? 0,
    );
    if (flow.clientHeight > 0) {
      artHeight = Math.max(1, Math.floor(flow.clientHeight - reserve - 42));
    }
  }

  $effect(() => {
    const el = flow;
    void index;
    void imageUri;
    void readerSettings.typeScale;
    void annotating;
    void readerSettings.wrapArt;
    if (!el) return;
    const obs = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measureFlow);
    obs?.observe(el);
    if (el.firstElementChild) obs?.observe(el.firstElementChild);
    const mutation = typeof MutationObserver === "undefined" ? null : new MutationObserver(measureFlow);
    mutation?.observe(el, { childList: true, subtree: true });
    el.addEventListener("load", measureFlow, true);
    void tick().then(measureFlow);
    return () => {
      obs?.disconnect();
      mutation?.disconnect();
      el.removeEventListener("load", measureFlow, true);
    };
  });

  let headingEl = $state<HTMLHeadingElement | null>(null);
  let sheetEl = $state<HTMLDivElement | null>(null);
  let storyRenderEl = $state<HTMLDivElement | null>(null);
  // initialIndex is intentionally initial-only: later turns report via onIndexChange.
  let index = $state(untrack(() => clampIndex(initialIndex)));
  let readerSettings = $state(untrack(() => loadSettings()));
  let wrapArt = $derived(readerSettings.wrapArt);
  let isKidsMode = $derived(
    resolveKidsMode(publication.age_band, readerSettings.audienceMode),
  );
  let canShowNotes = $derived(!isKidsMode);
  let baseAudienceScale = $derived.by(() => {
    if (!isKidsMode) return 1.0;
    const bandScale = kidsBaseScale(publication.age_band);
    return bandScale > 1 ? bandScale : 1.15;
  });
  let effectiveScale = $derived(
    Math.round(readerSettings.typeScale * baseAudienceScale * 100) / 100,
  );

  let annotating = $state(false);
  let inkStrokes = $state<InkStrokes>([]);
  let notesOpen = $state(false);
  let notesVisible = $derived(canShowNotes && notesOpen);
  let menuOpen = $state(false);
  let markersOpen = $state(false);
  let controlsHidden = $state(false);
  let notesText = $state("");
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let pageStateMap = $state<Record<string, { note_text: string; ink_json: string }>>({});
  let noteSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let dirtyNoteTarget: { pageKey: string; note: string; ink: string } | null = null;

  function flushPendingReaderState() {
    if (noteSaveTimer) {
      clearTimeout(noteSaveTimer);
      noteSaveTimer = null;
    }
    if (!dirtyNoteTarget) return;
    const pending = dirtyNoteTarget;
    dirtyNoteTarget = null;
    persistReaderState(pending.pageKey, pending.note, pending.ink);
  }

  function persistReaderState(targetKey: string, note: string, inkJson: string) {
    pageStateMap = {
      ...pageStateMap,
      [targetKey]: { note_text: note, ink_json: inkJson },
    };
    void saveReaderState(publication.id, targetKey, note, inkJson).catch(() => {
      // Keep localStorage fallback if backend storage is unavailable (e.g., jsdom tests).
    });
  }

  function setIndex(nextIdx: number, preservePendingAutoPlay = false) {
    const clamped = clampIndex(nextIdx);
    if (clamped === index) return;
    flushPendingReaderState();
    if (!preservePendingAutoPlay) {
      pendingAutoPlay = false;
    }
    narrationCtrl.stopAll();
    audioCurrentTime = 0;
    audioDuration = 0;
    index = clamped;
    onIndexChange?.(clamped);
    void tick().then(() => {
      if (flow) {
        flow.scrollLeft = 0;
        flow.scrollTop = 0;
      }
      measureFlow();
    });
  }

  let coverUri = $state<string | null>(null);
  let imageUri = $state<string | null>(null);
  let companionImageUri = $state<string | null>(null);
  let audioEl = $state<HTMLAudioElement | null>(null);
  let audioCurrentTime = $state(0);
  let audioDuration = $state(0);
  let autoAdvance = $state(false);
  let followAlong = $state(true);
  let playbackSpeed = $state(1.0);
  let pendingAutoPlay = false;
  let audioSrcShadow: string | null = null;
  let onAudioEndedHook: (() => void) | null = null;

  function readRuntimeModeFn(): (() => Promise<boolean>) | null {
    try {
      const fn = (api as unknown as { getRuntimeMode?: () => Promise<boolean> }).getRuntimeMode;
      return typeof fn === "function" ? fn : null;
    } catch {
      return null;
    }
  }

  let invokingAudioPlay = false;
  let invokingAudioPause = false;
  let narrationStatusMap = $state<Record<string, PageNarrationStatus>>({});
  let narration = $state<NarrationSnapshot>({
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
  });

  function resolveBrowserSpeechPort(): SpeechPort | null {
    if (
      typeof window === "undefined" ||
      !window.speechSynthesis ||
      typeof SpeechSynthesisUtterance !== "function"
    ) {
      return null;
    }
    return {
      speak(handle: SpeechUtteranceHandle) {
        const synth = window.speechSynthesis;
        if (!synth || typeof SpeechSynthesisUtterance !== "function") {
          throw new Error("Device voice narration is unavailable in this environment.");
        }
        const utter = new SpeechSynthesisUtterance(handle.text);
        utter.onboundary = (event: SpeechSynthesisEvent) => {
          if (typeof event?.charIndex === "number") {
            handle.onBoundary?.(event.charIndex);
          }
        };
        utter.onend = () => handle.onEnd?.();
        utter.onerror = () => handle.onError?.();
        synth.speak(utter);
      },
      cancel() {
        window.speechSynthesis?.cancel();
      },
    };
  }

  const audioPort: AudioPort = {
    get src() {
      return audioSrcShadow;
    },
    set src(value: string | null) {
      audioSrcShadow = value;
      if (!value && audioEl) {
        audioEl.removeAttribute("src");
      }
    },
    get currentTime() {
      return audioEl ? audioEl.currentTime : 0;
    },
    set currentTime(value: number) {
      if (audioEl) {
        try {
          audioEl.currentTime = value;
        } catch {
          // Unloaded media elements may reject seeking.
        }
      }
      audioCurrentTime = value;
    },
    get paused() {
      return audioEl ? audioEl.paused : true;
    },
    load() {
      if (audioEl && typeof audioEl.load === "function") {
        try {
          audioEl.load();
        } catch {
          // Safe fallback for environments without full media load support.
        }
      }
    },
    play(): Promise<void> {
      if (!audioEl) {
        return Promise.reject(new Error("Audio player is not ready yet."));
      }
      audioEl.playbackRate = playbackSpeed;
      invokingAudioPlay = true;
      try {
        const res = audioEl.play();
        return Promise.resolve(res).then(
          () => {
            invokingAudioPlay = false;
          },
          (err: unknown) => {
            invokingAudioPlay = false;
            throw err;
          },
        );
      } catch (err: unknown) {
        invokingAudioPlay = false;
        return Promise.reject(err);
      }
    },
    pause() {
      if (audioEl && typeof audioEl.pause === "function") {
        invokingAudioPause = true;
        try {
          audioEl.pause();
        } catch {
          // Safe fallback for environments without full media pause support.
        } finally {
          invokingAudioPause = false;
        }
      }
    },
    setOnEnded(cb: () => void) {
      onAudioEndedHook = cb;
    },
  };

  let refreshingSamePageId: string | null = null;
  let refreshingSamePageAudioUri: string | null = null;

  const narrationCtrl = createNarrationController({
    audio: audioPort,
    speech: resolveBrowserSpeechPort(),
    loadAudio: async (targetPageId) => {
      if (refreshingSamePageAudioUri && refreshingSamePageId === targetPageId) {
        return refreshingSamePageAudioUri;
      }
      return readPageAudio(publication.id, targetPageId);
    },
    onChange(next) {
      if (
        refreshingSamePageAudioUri &&
        next.pageId === refreshingSamePageId &&
        next.status === "loading" &&
        next.audioUri === null
      ) {
        narration = { ...next, status: "ready", audioUri: refreshingSamePageAudioUri };
        return;
      }
      if (next.status !== "loading") {
        refreshingSamePageAudioUri = null;
        refreshingSamePageId = null;
      }
      narration = next;
    },
  });

  let isPlaying = $derived(narration.status === "playing-recorded");
  let speaking = $derived(narration.status === "speaking-device-voice");
  let activeWordIndex = $derived(narration.activeWordIndex);

  $effect(() => {
    const container = storyRenderEl;
    const activeIdx = activeWordIndex;
    void renderBlocks;
    if (!container) return;
    const prevActive = container.querySelectorAll<HTMLElement>(".quiet-word.is-active-word");
    for (const el of prevActive) {
      el.classList.remove("is-active-word");
      el.removeAttribute("aria-current");
    }
    if (activeIdx !== null) {
      const nextEl = container.querySelector<HTMLElement>(
        `.quiet-word[data-word-index="${activeIdx}"]`,
      );
      if (nextEl) {
        nextEl.classList.add("is-active-word");
        nextEl.setAttribute("aria-current", "true");
      }
    }
  });
  let touchStartX = $state<number | null>(null);
  let touchStartY = $state<number | null>(null);
  let drawing = false;
  let currentStroke: InkPoint[] | null = null;

  let pageCount = $derived(publication.pages.length);
  let isCover = $derived(index === 0);
  let current = $derived(index > 0 ? (publication.pages[index - 1] ?? null) : null);
  let blocks = $derived(current ? parseStoryBlocks(current.text) : []);
  let isLeftLeaf = $derived(!isCover && index % 2 === 1);
  let companionIndex = $derived.by((): number | null => {
    if (isCover) return null;
    if (isLeftLeaf) return index < pageCount ? index + 1 : null;
    return index > 1 ? index - 1 : null;
  });
  let companionPage = $derived(
    companionIndex !== null ? (publication.pages[companionIndex - 1] ?? null) : null,
  );
  let companionBlocks = $derived(companionPage ? parseStoryBlocks(companionPage.text) : []);
  let companionHasArt = $derived(
    !!companionPage?.image_file && companionPage.layout !== "text-only",
  );
  let pageId = $derived(isCover ? COVER_PAGE_ID : (current?.id ?? COVER_PAGE_ID));
  let pageWords = $derived(collectPageWords(blocks));
  let plainText = $derived(
    blocks.map((b) => b.runs.map((r) => r.text).join("")).join(" "),
  );
  let wordCount = $derived(countWords(plainText));
  let sentenceCount = $derived(countSentences(plainText));
  let avgWords = $derived(
    sentenceCount > 0 ? Math.round((wordCount / sentenceCount) * 10) / 10 : 0,
  );
  let notesKey = $derived(`pagemaster.notes.v1.${publication.id}.${pageId}`);
  let hasPageArt = $derived(
    !isCover && !!current?.image_file && current.layout !== "text-only",
  );
  let isSharedSpreadArt = $derived.by(() => {
    if (isCover || !current || !companionPage) return false;
    if (current.layout === "text-only" || companionPage.layout === "text-only") return false;
    const sameFilename =
      !!current.image_file &&
      !!companionPage.image_file &&
      current.image_file === companionPage.image_file;
    const sameLoadedBytes =
      imageUri !== null && companionImageUri !== null && imageUri === companionImageUri;
    return sameFilename || sameLoadedBytes;
  });
  let sharedSpreadArtUri = $derived(isSharedSpreadArt ? (imageUri ?? companionImageUri) : null);
  let sharedSpreadArtAlt = $derived(
    current?.image_alt?.trim() ||
      companionPage?.image_alt?.trim() ||
      `${publication.title} spread illustration`,
  );
  let activeFullBleed = $derived(
    !isCover &&
      !isSharedSpreadArt &&
      imageUri !== null &&
      current !== null &&
      current.layout !== "text-only" &&
      (current.layout === "full-bleed" || (isKidsMode && !wrapArt)),
  );
  let companionFullBleed = $derived(
    !isCover &&
      !isSharedSpreadArt &&
      companionImageUri !== null &&
      companionPage !== null &&
      companionPage.layout !== "text-only" &&
      (companionPage.layout === "full-bleed" || (isKidsMode && !wrapArt)),
  );
  let artworkNote = $derived.by(() => {
    if (isCover) {
      if (!publication.cover_image) return "No artwork on this page";
      return publication.cover_alt || `${publication.title} cover illustration`;
    }
    if (!hasPageArt) return "No artwork on this page";
    return current?.image_alt || "Page illustration";
  });
  let hasRecorded = $derived(!isCover && !!current?.audio_file);
  let hasRecordedAudio = $derived(!isCover && Boolean(narration.audioUri));
  let voiceSourceLabel = $derived.by(() => {
    if (isCover || !current) return "";
    if (!hasRecordedAudio) {
      return pageWords.length > 0 ? "Device Voice" : "";
    }
    const statusRow = narrationStatusMap[current.id];
    const hasExactTimings = narration.timingMode === "exact";
    const isKokoro =
      (statusRow?.source_kind ?? "").toLowerCase().includes("kokoro") ||
      (statusRow?.voice_name ?? "").toLowerCase().includes("kokoro") ||
      hasExactTimings;
    return isKokoro ? "Kokoro Voice" : "Recorded";
  });
  let currentFreshness = $derived<NarrationFreshness>(
    !isCover && current ? (narrationStatusMap[current.id]?.freshness ?? "none") : "none",
  );
  let activeFreshnessNotice = $derived.by((): string | null => {
    if (isCover || !current?.audio_file) return null;
    if (narration.freshnessNotice) return narration.freshnessNotice;
    if (currentFreshness === "stale") {
      return "Narration may be out of date (page text changed since this audio was attached).";
    }
    if (currentFreshness === "unverified") {
      return "Narration status is unverified (missing or mismatched narration metadata).";
    }
    return null;
  });
  let notesNarrationSummary = $derived.by(() => {
    if (isCover) return "No recorded narration for the cover.";
    switch (narration.status) {
      case "loading":
        return "Loading recorded narration…";
      case "missing-audio":
        return narration.errorMessage ?? "Recorded audio file is missing from local storage.";
      case "error-load-failed":
        return narration.errorMessage ?? "Could not load recorded narration.";
      case "error-playback-failed":
        return narration.errorMessage ?? "Could not play recorded narration.";
      case "ready":
      case "playing-recorded":
      case "paused-recorded":
        return activeFreshnessNotice
          ? `Recorded narration loaded (${activeFreshnessNotice})`
          : "Recorded narration ready.";
      case "speaking-device-voice":
        return "Reading aloud with device voice.";
      default:
        return hasRecorded
          ? "Recorded narration attached (not loaded)."
          : "No recorded narration for this page.";
    }
  });

  interface RenderRun {
    kind: "plain" | "bold" | "italic";
    parts: RunPart[];
  }
  interface RenderBlock {
    type: "heading" | "paragraph";
    runs: RenderRun[];
  }
  let renderBlocks = $derived.by((): RenderBlock[] => {
    let next = 0;
    return blocks.map((b) => ({
      type: b.type,
      runs: b.runs.map((r) => {
        const parts = splitRunPreservingSpaces(r.text, next);
        for (const p of parts) {
          if (p.kind === "word") next += 1;
        }
        return { kind: r.kind, parts };
      }),
    }));
  });

  $effect(() => {
    void publication.id;
    index = untrack(() => clampIndex(initialIndex));
    notesOpen = false;
    menuOpen = false;
    markersOpen = false;
    controlsHidden = false;
    untrack(() => headingEl?.focus());
  });

  $effect(() => {
    const pubId = publication.id;
    if (!publication.cover_image) {
      coverUri = null;
      return;
    }
    let active = true;
    readCoverImage(pubId)
      .then((uri) => {
        if (active) coverUri = uri;
      })
      .catch(() => {
        if (active) coverUri = null;
      });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    const page = current;
    if (!page || !page.image_file || page.layout === "text-only") {
      imageUri = null;
      return;
    }
    let active = true;
    readPageImage(publication.id, page.id)
      .then((uri) => {
        if (active) imageUri = uri;
      })
      .catch(() => {
        if (active) imageUri = null;
      });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    const pubId = publication.id;
    const comp = !isCover ? companionPage : null;
    if (!comp || !comp.image_file || comp.layout === "text-only") {
      companionImageUri = null;
      return;
    }
    let active = true;
    readPageImage(pubId, comp.id)
      .then((uri) => {
        if (active) companionImageUri = uri;
      })
      .catch(() => {
        if (active) companionImageUri = null;
      });
    return () => {
      active = false;
    };
  });

  async function loadCurrentPageNarration(
    targetId: string,
    audioFile: string | null,
    words: string[],
    statusRow?: PageNarrationStatus,
  ) {
    const freshness = statusRow?.freshness ?? "none";
    const timings = parseNarrationTimings(statusRow?.timings_json);
    await narrationCtrl.loadPage({
      pageId: targetId,
      words,
      audioFile,
      freshness,
      timings,
    });
    const snap = narrationCtrl.getSnapshot();
    if (pendingAutoPlay && snap.pageId === targetId && snap.status === "ready" && snap.audioUri) {
      pendingAutoPlay = false;
      await tick();
      if (narrationCtrl.getSnapshot().pageId === targetId) {
        void narrationCtrl.playRecorded();
      }
    }
  }

  $effect(() => {
    const bookId = publication.id;
    let active = true;
    narrationStatusMap = {};

    const runtimeFn = readRuntimeModeFn();
    const resolveMode = runtimeFn ? runtimeFn().catch(() => false) : Promise.resolve(true);

    void resolveMode.then((reviewMode) => {
      if (!active || publication.id !== bookId) return;
      if (!reviewMode || typeof listNarrationStatus !== "function") {
        return;
      }
      void listNarrationStatus(bookId)
        .then((rows) => {
          if (!active || publication.id !== bookId) return;
          const next: Record<string, PageNarrationStatus> = {};
          for (const row of rows ?? []) {
            next[row.page_id] = row;
          }
          narrationStatusMap = next;
          if (!isCover && current && current.audio_file) {
            const row = next[current.id];
            const snap = narrationCtrl.getSnapshot();
            const isPlaybackBusy =
              snap.status === "playing-recorded" ||
              snap.status === "paused-recorded" ||
              snap.status === "speaking-device-voice";
            if (row && snap.pageId === current.id && !isPlaybackBusy) {
              const timings = parseNarrationTimings(row.timings_json);
              if (
                row.freshness !== snap.freshness ||
                (timings !== null && snap.timingMode !== timings.mode)
              ) {
                if (snap.status === "ready" && snap.audioUri) {
                  refreshingSamePageId = current.id;
                  refreshingSamePageAudioUri = snap.audioUri;
                }
                void loadCurrentPageNarration(current.id, current.audio_file, pageWords, row);
              }
            }
          }
        })
        .catch(() => {
          if (active && publication.id === bookId) narrationStatusMap = {};
        });
    });

    return () => {
      active = false;
    };
  });

  $effect(() => {
    void publication.id;
    const cover = isCover;
    const page = current;
    const words = pageWords;
    if (cover || !page) {
      pendingAutoPlay = false;
      untrack(() => {
        void narrationCtrl.loadPage({
          pageId: COVER_PAGE_ID,
          words: [],
          audioFile: null,
          freshness: "none",
        });
      });
      return;
    }
    const targetId = page.id;
    const audioFile = page.audio_file;
    untrack(() => {
      void loadCurrentPageNarration(
        targetId,
        audioFile,
        words,
        narrationStatusMap[targetId],
      );
    });
  });

  $effect(() => {
    const active = followAlong && narration.status === "playing-recorded";
    const el = audioEl;
    if (!active || !el) return;
    let rafId = 0;
    const tickSync = () => {
      if (!followAlong || narrationCtrl.getSnapshot().status !== "playing-recorded") return;
      narrationCtrl.syncRecordedPlaybackTime(el.currentTime, el.duration);
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tickSync);
      }
    };
    tickSync();
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  });

  $effect(() => {
    if (audioEl) {
      audioEl.playbackRate = playbackSpeed;
    }
  });

  $effect(() => {
    const bookId = publication.id;
    let active = true;
    pageStateMap = {};
    getReaderState(bookId)
      .then((rows) => {
        if (!active) return;
        const next: Record<string, { note_text: string; ink_json: string }> = {};
        for (const r of rows) {
          next[r.page_key] = { note_text: r.note_text, ink_json: r.ink_json };
        }
        pageStateMap = next;
      })
      .catch(() => {
        // Non-fatal fallback to localStorage if backend state cannot be read.
      });
    return () => {
      active = false;
      flushPendingReaderState();
    };
  });

  $effect(() => {
    const bookId = publication.id;
    const pid = pageId;
    const dbEntry = pageStateMap[pid];
    drawing = false;
    currentStroke = null;
    inkStrokes = dbEntry ? parseInk(dbEntry.ink_json) : loadInk(bookId, pid);
    requestAnimationFrame(() => redrawInk());
  });

  $effect(() => {
    const canvas = canvasEl;
    if (!canvas) return;
    redrawInk();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => redrawInk());
    ro.observe(canvas);
    return () => ro.disconnect();
  });

  $effect(() => {
    void imageUri;
    void coverUri;
    requestAnimationFrame(() => redrawInk());
  });

  $effect(() => {
    const key = notesKey;
    const dbEntry = pageStateMap[pageId];
    if (dbEntry) {
      notesText = dbEntry.note_text;
      return;
    }
    try {
      notesText = localStorage.getItem(key) ?? "";
    } catch {
      notesText = "";
    }
  });

  $effect(() => {
    return () => {
      pendingAutoPlay = false;
      narrationCtrl.stopAll();
    };
  });

  function stopSpeaking() {
    narrationCtrl.stopAll();
  }

  function stopAllNarration() {
    pendingAutoPlay = false;
    narrationCtrl.stopAll();
    audioCurrentTime = 0;
  }

  function handleWordClick(wordIndex: number) {
    if (annotating) return;
    pendingAutoPlay = false;
    if (followAlong && narration.audioUri && audioEl && currentFreshness !== "stale") {
      void narrationCtrl.seekToWord(wordIndex, audioEl.duration);
      return;
    }
    narrationCtrl.speakFromWord(wordIndex);
  }

  function handleStoryClick(event: MouseEvent) {
    const target = event.target as Element | null;
    const wordEl = target?.closest<HTMLElement>(".quiet-word[data-word-index]");
    if (!wordEl) return;
    const raw = wordEl.dataset.wordIndex;
    const wordIdx = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
    if (!Number.isFinite(wordIdx)) return;
    handleWordClick(wordIdx);
  }

  function handleAudioTimeUpdate() {
    if (!audioEl) return;
    audioCurrentTime = audioEl.currentTime || 0;
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
      audioDuration = audioEl.duration;
    }
    if (!followAlong) return;
    narrationCtrl.syncRecordedPlaybackTime(audioEl.currentTime, audioEl.duration);
  }

  function handleSeekInput(value: string) {
    const t = Number(value);
    if (!Number.isFinite(t) || !audioEl) return;
    audioCurrentTime = t;
    try {
      audioEl.currentTime = t;
    } catch {
      // Safe fallback if media not ready.
    }
    if (followAlong) {
      narrationCtrl.syncRecordedPlaybackTime(t, audioEl.duration);
    }
  }

  function redrawInk() {
    const canvas = canvasEl;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    const backing = inkCanvasBackingSize(rect.width, rect.height, window.devicePixelRatio || 1);
    const bw = backing.width;
    const bh = backing.height;
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(bw / rect.width, 0, 0, bh / rect.height, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.strokeStyle = INK_COLOR;
    ctx.fillStyle = INK_COLOR;
    ctx.globalAlpha = INK_ALPHA;
    ctx.lineWidth = INK_WIDTH;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const all: InkStrokes =
      currentStroke && currentStroke.length > 0
        ? [...inkStrokes, { points: currentStroke }]
        : inkStrokes;
    for (const stroke of all) {
      if (stroke.points.length === 1) {
        const p = stroke.points[0];
        ctx.beginPath();
        ctx.arc(p.x * rect.width, p.y * rect.height, INK_WIDTH / 2, 0, Math.PI * 2);
        ctx.fill();
      } else if (stroke.points.length > 1) {
        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x * rect.width, stroke.points[0].y * rect.height);
        for (let i = 1; i < stroke.points.length; i += 1) {
          ctx.lineTo(stroke.points[i].x * rect.width, stroke.points[i].y * rect.height);
        }
        ctx.stroke();
      }
    }
  }

  function inkPosition(event: PointerEvent): InkPoint | null {
    const canvas = canvasEl;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return normalizePoint(
      event.clientX,
      event.clientY,
      rect.left,
      rect.top,
      rect.width,
      rect.height,
    );
  }

  function onInkDown(event: PointerEvent) {
    if (!annotating) return;
    event.preventDefault();
    try {
      canvasEl?.setPointerCapture(event.pointerId);
    } catch {
      // Capture is optional.
    }
    const point = inkPosition(event);
    if (!point) return;
    drawing = true;
    currentStroke = [point];
    redrawInk();
  }

  function onInkMove(event: PointerEvent) {
    if (!annotating || !drawing || !currentStroke) return;
    event.preventDefault();
    const point = inkPosition(event);
    if (!point) return;
    currentStroke.push(point);
    redrawInk();
  }

  function endInkStroke() {
    if (!annotating || !drawing) return;
    if (currentStroke && currentStroke.length > 0) {
      inkStrokes = [...inkStrokes, { points: currentStroke }];
      saveInk(publication.id, pageId, inkStrokes);
      persistReaderState(pageId, notesText, serializeInk(inkStrokes));
    }
    drawing = false;
    currentStroke = null;
    redrawInk();
  }

  function undoInkStroke() {
    if (inkStrokes.length === 0) return;
    inkStrokes = inkStrokes.slice(0, -1);
    saveInk(publication.id, pageId, inkStrokes);
    persistReaderState(pageId, notesText, serializeInk(inkStrokes));
    requestAnimationFrame(() => redrawInk());
  }

  function clearPageInk() {
    inkStrokes = [];
    clearInk(publication.id, pageId);
    persistReaderState(pageId, notesText, "[]");
    requestAnimationFrame(() => redrawInk());
  }

  function toggleAnnotating() {
    annotating = !annotating;
    if (annotating) stopAllNarration();
    requestAnimationFrame(() => redrawInk());
  }

  function toggleWrapArt() {
    readerSettings = { ...readerSettings, wrapArt: !readerSettings.wrapArt };
    saveSettings(readerSettings);
  }

  function changeTypeScale(delta: number) {
    const next = clampTypeScale(
      Math.round((readerSettings.typeScale + delta) * 10) / 10,
    );
    readerSettings = { ...readerSettings, typeScale: next };
    saveSettings(readerSettings);
  }

  function setDeskTheme(theme: DeskTheme) {
    readerSettings = { ...readerSettings, deskTheme: theme };
    saveSettings(readerSettings);
  }

  function setAudienceMode(mode: AudienceMode) {
    readerSettings = { ...readerSettings, audienceMode: mode };
    saveSettings(readerSettings);
    if (resolveKidsMode(publication.age_band, mode)) {
      notesOpen = false;
    }
  }

  function saveNotesInput(value: string) {
    notesText = value;
    try {
      localStorage.setItem(notesKey, value);
    } catch {
      // Private mode: notes stay in memory for this session.
    }
    const targetKey = pageId;
    const inkJson = serializeInk(inkStrokes);
    dirtyNoteTarget = { pageKey: targetKey, note: value, ink: inkJson };
    if (noteSaveTimer) clearTimeout(noteSaveTimer);
    noteSaveTimer = setTimeout(() => {
      flushPendingReaderState();
    }, 250);
  }

  function toggleControlsHidden() {
    controlsHidden = !controlsHidden;
    if (controlsHidden) {
      menuOpen = false;
      markersOpen = false;
    }
  }

  function stopAudio() {
    stopAllNarration();
  }

  function togglePlay() {
    if (isPlaying) {
      narrationCtrl.pauseRecorded();
    } else {
      void narrationCtrl.playRecorded();
    }
  }

  function toggleReadAloud() {
    if (speaking) {
      stopSpeaking();
    } else {
      narrationCtrl.speakFromWord(0);
    }
  }

  function handleNativeAudioLoadedMetadata() {
    if (audioEl) {
      audioEl.playbackRate = playbackSpeed;
      if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        audioDuration = audioEl.duration;
      }
    }
  }

  function handleNativeAudioPlay() {
    if (audioEl) {
      audioEl.playbackRate = playbackSpeed;
    }
    if (invokingAudioPlay || narration.status === "playing-recorded") return;
    void narrationCtrl.playRecorded();
  }

  function handleNativeAudioPause() {
    if (invokingAudioPause || audioEl?.ended) return;
    if (narration.status === "playing-recorded") {
      narrationCtrl.pauseRecorded();
    }
  }

  function handleAudioEnded() {
    onAudioEndedHook?.();
    if (autoAdvance && index < pageCount) {
      pendingAutoPlay = true;
      setIndex(index + 1, true);
    }
  }

  function goToPage(target: number) {
    stopAudio();
    markersOpen = false;
    setIndex(target);
  }

  function prev() {
    if (index > 0) {
      stopAudio();
      setIndex(index - 1);
    }
  }

  function next() {
    if (index < pageCount) {
      stopAudio();
      setIndex(index + 1);
    }
  }

  function goBack() {
    stopAudio();
    stopSpeaking();
    onBack();
  }

  function handleOpenBuilder() {
    menuOpen = false;
    stopAudio();
    stopSpeaking();
    onEdit?.(current?.id ?? null);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      if (menuOpen) {
        menuOpen = false;
        return;
      }
      if (markersOpen) {
        markersOpen = false;
        return;
      }
      if (notesOpen) {
        notesOpen = false;
        return;
      }
      stopAudio();
      stopSpeaking();
      onBack();
      return;
    }
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "TEXTAREA" ||
        target.tagName === "INPUT" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      if (event.key === "ArrowLeft") prev();
      else next();
      return;
    }
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === "h" ||
        event.key === "H" ||
        event.key === "f" ||
        event.key === "F")
    ) {
      event.preventDefault();
      toggleControlsHidden();
    }
  }

  function handleSurfaceClick(event: MouseEvent) {
    if (annotating) return;
    const target = event.target as Element | null;
    if (
      target?.closest(
        ".quiet-word, button, a, input, select, textarea, details, summary",
      )
    ) {
      return;
    }
    const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
    if (selection && selection.trim().length > 0) return;

    const container = event.currentTarget as HTMLElement | null;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    const relX = (event.clientX - rect.left) / rect.width;
    if (relX <= 0.18) {
      prev();
    } else if (relX >= 0.82) {
      next();
    }
  }

  function handleTouchStart(event: TouchEvent) {
    const touch = event.touches[0];
    touchStartX = touch?.clientX ?? null;
    touchStartY = touch?.clientY ?? null;
  }

  function handleTouchEnd(event: TouchEvent) {
    if (touchStartX === null || touchStartY === null) return;
    const touch = event.changedTouches[0];
    const endX = touch?.clientX ?? touchStartX;
    const endY = touch?.clientY ?? touchStartY;
    const dx = endX - touchStartX;
    const dy = endY - touchStartY;
    touchStartX = null;
    touchStartY = null;
    if (Math.abs(dx) <= Math.abs(dy)) return;
    if (dx <= -48) next();
    else if (dx >= 48) prev();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<section
  class={`quiet-reader-shell theme-${readerSettings.deskTheme}`}
  class:controls-hidden={controlsHidden}
>
  {#if controlsHidden}
    <button
      type="button"
      class="btn btn-secondary btn-compact reader-show-controls-pill"
      onclick={toggleControlsHidden}
      aria-label="Show reading controls"
    >
      Show controls
    </button>
  {:else}
    <header class="reader-topbar">
      <button type="button" class="btn btn-secondary btn-compact" onclick={goBack} aria-label="Back to library">
        &larr; Library
      </button>
      <div
        class="reader-identity"
        title={`${publication.title} by ${publication.author} · ${ageBandLabel(publication.age_band)}`}
      >
        <h2 tabindex="-1" bind:this={headingEl}>{publication.title}</h2>
      </div>
      <div class="reader-topbar-right">
        {#if canShowNotes}
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            class:is-pressed={notesVisible}
            aria-expanded={notesVisible}
            aria-controls="quiet-study-panel"
            onclick={() => {
              menuOpen = false;
              notesOpen = !notesOpen;
            }}
          >
            Notes
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-secondary btn-compact"
          class:is-pressed={menuOpen}
          aria-expanded={menuOpen}
          aria-controls="reader-tools-menu"
          onclick={() => (menuOpen = !menuOpen)}
        >
          Tools &#9662;
        </button>
      </div>
    </header>
  {/if}

  {#if menuOpen && !controlsHidden}
    <div id="reader-tools-menu" class="reader-tools-popover" role="region" aria-label="Reading tools">
      {#if onModeChange}
        <div class="popover-section">
          <span class="popover-label">View</span>
          <div class="popover-row" role="group" aria-label="Reader display mode">
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              class:is-pressed={readerMode === "flat"}
              aria-pressed={readerMode === "flat"}
              onclick={() => {
                menuOpen = false;
                onModeChange("flat");
              }}
            >
              Quiet Page
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              class:is-pressed={readerMode === "3d"}
              aria-pressed={readerMode === "3d"}
              onclick={() => {
                menuOpen = false;
                onModeChange("3d");
              }}
            >
              3D Page-Flip
            </button>
          </div>
        </div>
      {/if}

      <div class="popover-section">
        <span class="popover-label">Type size</span>
        <div class="popover-row" role="group" aria-label="Type size">
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            aria-label="Decrease text size"
            onclick={() => changeTypeScale(-TYPE_SCALE_STEP)}
            disabled={readerSettings.typeScale <= 0.9}
          >
            A-
          </button>
          <span class="quiet-scale-label" aria-live="polite">
            {Math.round(readerSettings.typeScale * 100)}%
          </span>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            aria-label="Increase text size"
            onclick={() => changeTypeScale(TYPE_SCALE_STEP)}
            disabled={readerSettings.typeScale >= 1.4}
          >
            A+
          </button>
        </div>
      </div>

      <div class="popover-section">
        <span class="popover-label">Theme</span>
        <div class="popover-row" role="group" aria-label="Desk theme">
          {#each DESK_THEMES as theme (theme.id)}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              class:is-pressed={readerSettings.deskTheme === theme.id}
              aria-pressed={readerSettings.deskTheme === theme.id}
              onclick={() => setDeskTheme(theme.id)}
            >
              {theme.label}
            </button>
          {/each}
        </div>
      </div>

      <div class="popover-section">
        <span class="popover-label">Reading mode</span>
        <div class="popover-row" role="group" aria-label="Reading mode">
          {#each ([
            { id: "auto", label: "Auto" },
            { id: "kids", label: "Kids" },
            { id: "advanced", label: "Advanced" },
          ] as const) as modeOpt (modeOpt.id)}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              class:is-pressed={readerSettings.audienceMode === modeOpt.id}
              aria-pressed={readerSettings.audienceMode === modeOpt.id}
              onclick={() => setAudienceMode(modeOpt.id)}
            >
              {modeOpt.label}
            </button>
          {/each}
        </div>
      </div>

      <div class="popover-section">
        <span class="popover-label">Layout &amp; Ink</span>
        <div class="popover-row">
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            class:is-pressed={wrapArt}
            aria-pressed={wrapArt}
            title="Opt-in legacy inline wrapped layout for picture pages"
            onclick={toggleWrapArt}
          >
            Wrap text around art
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            class:is-pressed={annotating}
            aria-pressed={annotating}
            onclick={() => {
              menuOpen = false;
              toggleAnnotating();
            }}
          >
            Annotate
          </button>
        </div>
      </div>

      <div class="popover-section popover-footer-actions">
        {#if onEdit}
          <button type="button" class="btn btn-secondary btn-compact" onclick={handleOpenBuilder}>
            Open Builder
          </button>
        {/if}
        <button type="button" class="btn btn-secondary btn-compact" onclick={toggleControlsHidden}>
          Hide controls
        </button>
      </div>
    </div>
  {/if}

  {#if annotating}
    <div class="quiet-ink-bar" role="status">
      <span>Annotating page &mdash; draw with mouse, touch, or pen.</span>
      <div class="quiet-ink-actions">
        <button
          type="button"
          class="btn btn-secondary btn-compact"
          onclick={undoInkStroke}
          disabled={inkStrokes.length === 0}
        >
          Undo stroke
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-compact"
          onclick={clearPageInk}
          disabled={inkStrokes.length === 0}
        >
          Clear ink
        </button>
        <button
          type="button"
          class="btn btn-primary btn-compact"
          onclick={toggleAnnotating}
        >
          Done
        </button>
      </div>
    </div>
  {/if}

  {#if !isCover && narration.errorMessage}
    <p class="reader-audio-error" role="alert">{narration.errorMessage}</p>
  {/if}
  {#if !isCover && activeFreshnessNotice}
    <p class="reader-audio-freshness" role="status" aria-live="polite">
      {activeFreshnessNotice}
    </p>
  {/if}

  {#if pageCount === 0}
    <p class="reader-empty-msg">This book has no pages yet.</p>
  {:else}
    <div class="quiet-workspace">
      <div class={`quiet-desk desk-${readerSettings.deskTheme}`} class:annotation-mode={annotating}>
        <button
          type="button"
          class="reader-edge-turn is-prev"
          aria-label="Previous page"
          aria-hidden={annotating ? "true" : undefined}
          tabindex={annotating ? -1 : undefined}
          onclick={prev}
          disabled={annotating || index === 0}
        >
          <span aria-hidden="true">&lsaquo;</span>
        </button>

        <div class="quiet-stage-center">
          {#if isCover}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions: edge-click page turns supplement explicit arrow buttons and keyboard navigation -->
            <div
              bind:this={sheetEl}
              class="reader-page reader-cover quiet-sheet"
              style={`--cover-color: ${publication.cover_color || "#8c3f1d"}; --trim-aspect: ${trimAspectRatio(publication.trim)}; --trim-ratio: ${trimAspectNumber(publication.trim)}; --quiet-scale: ${effectiveScale}`}
              role="region"
              aria-label="Book cover"
              onclick={handleSurfaceClick}
              ontouchstart={handleTouchStart}
              ontouchend={handleTouchEnd}
            >
              <div class="quiet-cover-body">
                <div class="reader-cover-accent" aria-hidden="true"></div>
                {#if coverUri}
                  <figure class="reader-cover-art">
                    <img
                      src={coverUri}
                      alt={publication.cover_alt || `${publication.title} cover illustration`}
                    />
                  </figure>
                {/if}
                <div class="reader-cover-meta">
                  <h3 class="reader-cover-title">{publication.title}</h3>
                  <p class="reader-cover-author">by {publication.author}</p>
                  <p class="reader-cover-age">{ageBandLabel(publication.age_band)}</p>
                  {#if publication.dedication.trim()}
                    <p class="reader-cover-dedication"><em>{publication.dedication}</em></p>
                  {/if}
                </div>
                <canvas
                  class="quiet-ink"
                  class:is-live={annotating}
                  bind:this={canvasEl}
                  aria-hidden="true"
                  onpointerdown={onInkDown}
                  onpointermove={onInkMove}
                  onpointerup={endInkStroke}
                  onpointercancel={endInkStroke}
                ></canvas>
              </div>
            </div>
          {:else if current}
            {#snippet activeSheet()}
              <div
                bind:this={sheetEl}
                class={`reader-page reader-layout-${current.layout} quiet-sheet screen-page`}
                class:is-left-leaf={isLeftLeaf}
                class:is-right-leaf={!isLeftLeaf}
                class:has-art={imageUri !== null && current.layout !== "text-only"}
                class:is-picture-full-bleed={activeFullBleed}
                class:is-contain-plate={activeFullBleed && current.image_fit === "contain" && current.layout !== "full-bleed"}
                class:is-shared-spread-leaf={isSharedSpreadArt && sharedSpreadArtUri !== null}
                class:wrap-art={wrapArt && hasPageArt && !isSharedSpreadArt && blocks.length > 0 && current.layout !== "full-bleed"}
                style={`--quiet-scale: ${effectiveScale}`}
                role="region"
                aria-label={`Page ${index} of ${pageCount}`}
                ontouchstart={handleTouchStart}
                ontouchend={handleTouchEnd}
              >
                <div
                  class="screen-flow"
                  bind:this={flow}
                  onscroll={measureFlow}
                  style:--screen-width={viewWidth + "px"}
                  style:--screen-art-height={artHeight + "px"}
                >
                  <div class="quiet-sheet-body">
                    <canvas
                      class="quiet-ink"
                      class:is-live={annotating}
                      bind:this={canvasEl}
                      aria-hidden="true"
                      onpointerdown={onInkDown}
                      onpointermove={onInkMove}
                      onpointerup={endInkStroke}
                      onpointercancel={endInkStroke}
                    ></canvas>
                    {#if imageUri && current.layout !== "text-only" && !isSharedSpreadArt}
                      <figure class="reader-art quiet-plate" class:is-full-bleed-plate={activeFullBleed}>
                        <img
                          src={imageUri}
                          class={current.image_fit === "cover" || activeFullBleed ? "fit-cover" : "fit-contain"}
                          alt={current.image_alt || "Page illustration"}
                        />
                        {#if current.caption.trim() && !activeFullBleed}
                          <figcaption>{current.caption}</figcaption>
                        {/if}
                      </figure>
                    {/if}

                    <div class="reader-text-block quiet-text-column">
                      {#if renderBlocks.length > 0}
                        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: word taps are pointer-only by design so tabs and screen readers treat story text as plain text -->
                        <div
                          bind:this={storyRenderEl}
                          class={`story-render align-${current.text_align} size-${current.font_size}`}
                          onclick={handleStoryClick}
                        >
                          {#each renderBlocks as block, bi (bi)}
                            {#if block.type === "heading"}
                              <h3>
                                {#each block.runs as run}
                                  {#if run.kind === "bold"}<strong
                                      >{#each run.parts as part}{#if part.kind === "word"}<span
                                            class="quiet-word"
                                            data-word-index={part.index}
                                            title="Read from here">{part.word}</span
                                          >{:else}{part.text}{/if}{/each}</strong
                                    >{:else if run.kind === "italic"}<em
                                      >{#each run.parts as part}{#if part.kind === "word"}<span
                                            class="quiet-word"
                                            data-word-index={part.index}
                                            title="Read from here">{part.word}</span
                                          >{:else}{part.text}{/if}{/each}</em
                                    >{:else}{#each run.parts as part}{#if part.kind === "word"}<span
                                          class="quiet-word"
                                          data-word-index={part.index}
                                          title="Read from here">{part.word}</span
                                        >{:else}{part.text}{/if}{/each}{/if}
                                {/each}
                              </h3>
                            {:else}
                              <p>
                                {#each block.runs as run}
                                  {#if run.kind === "bold"}<strong
                                      >{#each run.parts as part}{#if part.kind === "word"}<span
                                            class="quiet-word"
                                            data-word-index={part.index}
                                            title="Read from here">{part.word}</span
                                          >{:else}{part.text}{/if}{/each}</strong
                                    >{:else if run.kind === "italic"}<em
                                      >{#each run.parts as part}{#if part.kind === "word"}<span
                                            class="quiet-word"
                                            data-word-index={part.index}
                                            title="Read from here">{part.word}</span
                                          >{:else}{part.text}{/if}{/each}</em
                                    >{:else}{#each run.parts as part}{#if part.kind === "word"}<span
                                          class="quiet-word"
                                          data-word-index={part.index}
                                          title="Read from here">{part.word}</span
                                        >{:else}{part.text}{/if}{/each}{/if}
                                {/each}
                              </p>
                            {/if}
                          {/each}
                        </div>
                      {:else}
                        <p class="page-empty">This page has no story text yet.</p>
                      {/if}
                      {#if current.caption.trim() && (activeFullBleed || (isSharedSpreadArt && sharedSpreadArtUri !== null))}
                        <p class="reader-overlay-caption">{current.caption}</p>
                      {/if}
                    </div>
                  </div>
                </div>
                <span class="quiet-sheet-page-num" aria-hidden="true">{index}</span>
              </div>
            {/snippet}

            {#snippet companionLeaf()}
              {#if companionPage && companionIndex !== null}
                <button
                  type="button"
                  class="quiet-companion-sheet"
                  class:is-left={!isLeftLeaf}
                  class:is-right={isLeftLeaf}
                  class:is-picture-full-bleed={companionFullBleed}
                  class:is-contain-plate={companionFullBleed && companionPage.image_fit === "contain" && companionPage.layout !== "full-bleed"}
                  class:is-shared-spread-leaf={isSharedSpreadArt && sharedSpreadArtUri !== null}
                  class:wrap-art={wrapArt && companionHasArt && !isSharedSpreadArt && companionBlocks.length > 0 && companionPage.layout !== "full-bleed"}
                  disabled={annotating}
                  onclick={() => goToPage(companionIndex)}
                  aria-label={`Turn to page ${companionIndex} of ${pageCount}`}
                >
                  <span class="quiet-companion-body">
                    {#if companionImageUri && companionPage.layout !== "text-only" && !isSharedSpreadArt}
                      <span class="quiet-companion-plate" class:is-full-bleed-plate={companionFullBleed}>
                        <img
                          src={companionImageUri}
                          alt={companionPage.image_alt || `Page ${companionIndex} illustration`}
                        />
                        {#if companionPage.caption.trim() && !companionFullBleed}
                          <span class="quiet-companion-caption">{companionPage.caption}</span>
                        {/if}
                      </span>
                    {/if}
                    <span class={`quiet-companion-prose align-${companionPage.text_align} size-${companionPage.font_size}`}>
                      {#if companionBlocks.length > 0}
                        {#each companionBlocks as block, bi (bi)}
                          {#if block.type === "heading"}
                            <span class="quiet-companion-heading">
                              {#each block.runs as run, ri (ri)}
                                {#if run.kind === "bold"}<strong>{run.text}</strong>{:else if run.kind === "italic"}<em>{run.text}</em>{:else}{run.text}{/if}
                              {/each}
                            </span>
                          {:else}
                            <span class="quiet-companion-p">
                              {#each block.runs as run, ri (ri)}
                                {#if run.kind === "bold"}<strong>{run.text}</strong>{:else if run.kind === "italic"}<em>{run.text}</em>{:else}{run.text}{/if}
                              {/each}
                            </span>
                          {/if}
                        {/each}
                      {:else}
                        <span class="quiet-companion-empty">Illustration page</span>
                      {/if}
                      {#if companionPage.caption.trim() && (companionFullBleed || (isSharedSpreadArt && sharedSpreadArtUri !== null))}
                        <span class="quiet-companion-overlay-caption">{companionPage.caption}</span>
                      {/if}
                    </span>
                  </span>
                  <span class="quiet-companion-page-num" aria-hidden="true">{companionIndex}</span>
                </button>
              {:else}
                <div class="quiet-companion-sheet quiet-verso-leaf is-right" aria-hidden="true">
                  <span class="quiet-verso-inner">
                    <span class="quiet-verso-ornament">&#10087;</span>
                    <span class="quiet-verso-note">{publication.title}</span>
                  </span>
                </div>
              {/if}
            {/snippet}

            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: edge-click page turns supplement explicit arrow buttons and keyboard navigation -->
            <div
              class="quiet-open-book"
              class:is-shared-spread-art={isSharedSpreadArt && sharedSpreadArtUri !== null}
              class:active-left={isLeftLeaf}
              class:active-right={!isLeftLeaf}
              style={`--quiet-scale: ${effectiveScale}`}
              onclick={handleSurfaceClick}
            >
              {#if isSharedSpreadArt && sharedSpreadArtUri}
                <div class="spread-shared-backdrop">
                  <img src={sharedSpreadArtUri} alt={sharedSpreadArtAlt} />
                </div>
              {/if}
              {#if !isLeftLeaf}
                {@render companionLeaf()}
              {/if}
              {@render activeSheet()}
              {#if isLeftLeaf}
                {@render companionLeaf()}
              {/if}
            </div>
          {/if}
        </div>

        <button
          type="button"
          class="reader-edge-turn is-next"
          aria-label="Next page"
          aria-hidden={annotating ? "true" : undefined}
          tabindex={annotating ? -1 : undefined}
          onclick={next}
          disabled={annotating || index === pageCount}
        >
          <span aria-hidden="true">&rsaquo;</span>
        </button>
      </div>

      {#if notesVisible}
        <StudyNotesPanel
          {publication}
          {isCover}
          pageIndex={index}
          {pageCount}
          layoutLabel={isCover ? "Cover" : (current?.layout ?? "-")}
          {artworkNote}
          narrationSummary={notesNarrationSummary}
          {hasRecorded}
          {hasPageArt}
          {wordCount}
          {sentenceCount}
          {avgWords}
          {notesText}
          onNotesInput={saveNotesInput}
          onClose={() => (notesOpen = false)}
        />
      {/if}
    </div>

    {#if markersOpen && !controlsHidden}
      <nav class="quiet-markers quiet-markers-strip" aria-label="Page markers">
        <button
          type="button"
          class="quiet-marker"
          class:is-current={index === 0}
          aria-label="Go to cover"
          aria-current={index === 0 ? "page" : undefined}
          onclick={() => goToPage(0)}
        >
          Cover
        </button>
        {#each publication.pages as page, i (page.id)}
          <button
            type="button"
            class="quiet-marker"
            class:is-current={index === i + 1}
            aria-label={`Go to page ${i + 1}`}
            aria-current={index === i + 1 ? "page" : undefined}
            onclick={() => goToPage(i + 1)}
          >
            {i + 1}
          </button>
        {/each}
      </nav>
    {/if}

    {#if !isCover && narration.audioUri}
      <audio
        bind:this={audioEl}
        class="reader-audio-hidden"
        src={narration.audioUri}
        aria-label={`Narration for page ${index}`}
        onloadedmetadata={handleNativeAudioLoadedMetadata}
        onplay={handleNativeAudioPlay}
        onpause={handleNativeAudioPause}
        ontimeupdate={handleAudioTimeUpdate}
        onended={handleAudioEnded}
      ></audio>
    {/if}

    {#if !controlsHidden}
      <footer class="reader-bottom-bar" aria-label="Page navigation and narration">
        <nav class="reader-nav" aria-label="Reader pages">
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={prev}
            disabled={index === 0}
            title="Previous page"
          >
            &larr; Prev
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact reader-count"
            aria-expanded={markersOpen}
            aria-label="Jump to page"
            onclick={() => (markersOpen = !markersOpen)}
          >
            {index === 0 ? "Cover" : `Page ${index} of ${pageCount}`}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={next}
            title="Next page"
            disabled={index === pageCount}
          >
            Next &rarr;
          </button>
        </nav>

        {#if !isCover}
          <VoicePlayerBar
            {hasRecordedAudio}
            hasWords={pageWords.length > 0}
            {isPlaying}
            isPausedRecorded={narration.status === "paused-recorded"}
            {speaking}
            currentTime={audioCurrentTime}
            duration={audioDuration}
            {playbackSpeed}
            {followAlong}
            {autoAdvance}
            timingMode={narration.timingMode}
            {voiceSourceLabel}
            onTogglePlay={togglePlay}
            onStop={stopAllNarration}
            onSeek={(seconds) => handleSeekInput(String(seconds))}
            onToggleDeviceVoice={toggleReadAloud}
            onSpeedChange={(speed) => {
              playbackSpeed = speed;
              if (audioEl) audioEl.playbackRate = speed;
            }}
            onToggleFollowAlong={() => (followAlong = !followAlong)}
            onToggleAutoAdvance={() => (autoAdvance = !autoAdvance)}
          />
        {/if}
      </footer>
    {/if}
  {/if}
</section>

<style>
  .reader-audio-hidden {
    display: none;
  }

  .reader-audio-freshness {
    margin: 0.15rem 0 0;
    padding: 0.25rem 0.6rem;
    font-size: 0.85rem;
    border-radius: 6px;
  }

  .reader-audio-error {
    margin: 0.15rem 0 0;
    padding: 0.3rem 0.65rem;
    font-size: 0.88rem;
    font-weight: 600;
    border-radius: 6px;
    border-width: 1px;
    border-style: solid;
  }

  .reader-empty-msg {
    margin: 2rem auto;
    text-align: center;
  }
</style>
