<script lang="ts">
  import { tick, untrack } from "svelte";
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
  import {
    buildLayoutCacheKey,
    buildPageRenderBlocks,
    buildReaderSlots,
    computeActiveMeasureWindow,
    computeLeafMetrics,
    computeSpreadPair,
    createLazyPageScheduler,
    formatLeafFooterLabel,
    formatReaderPositionLabel,
    readerProgressPercent,
    isAtLastStep,
    nextStepSlot,
    paginatePageByMeasure,
    prevDistinctSpreadStep,
    preserveExplicitFocusLocator,
    resolveNextAutoAdvanceTarget,
    resolveSlotForLocator,
    type ExplicitFocusAnchor,
    type RenderBlock,
    type ReaderSlot,
    type ReaderTurnMetric,
  } from "../readerPagination";
  import {
    createBoundedUriCache,
    createLatestRequestGuard,
    READER_AUDIO_CACHE_MAX,
    READER_IMAGE_CACHE_MAX,
    readerAudioCacheKey,
    readerImageCacheKey,
  } from "../readerAssetCache";
  import {
    BOOKMARK_PAGE_KEY,
    chooseAuthoritativeBookmark,
    extractBookmarkFromReaderState,
    loadLocalBookmark,
    saveLocalBookmark,
    type BookmarkData,
  } from "../readerBookmark";
  import { inkCanvasBackingSize } from "../readerCanvasLayout";
  import {
    buildAudioIdentityKey,
    createNarrationController,
    deriveAudioLoadState,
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
    parseMeasuredNarration,
    measuredPhraseAtTime,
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
    /** Optional non-PII timing record emitted once per real page turn. */
    onTurnMetric?: (metric: ReaderTurnMetric) => void;
  }

  let {
    publication,
    onBack,
    onEdit,
    readerMode = "flat",
    onModeChange,
    initialIndex = 0,
    onIndexChange,
    onTurnMetric,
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
    // No MutationObserver: ResizeObserver + image load events cover real size changes and avoid
    // a forced layout read on every DOM mutation during a page turn.
    el.addEventListener("load", measureFlow, true);
    void tick().then(measureFlow);
    return () => {
      obs?.disconnect();
      el.removeEventListener("load", measureFlow, true);
    };
  });

  let readerShellEl = $state<HTMLElement | null>(null);
  let headingEl = $state<HTMLHeadingElement | null>(null);
  let stageCenterEl = $state<HTMLDivElement | null>(null);
  let sheetEl = $state<HTMLDivElement | null>(null);
  let companionSheetEl = $state<HTMLElement | null>(null);
  let companionBodyEl = $state<HTMLElement | null>(null);
  let storyRenderEl = $state<HTMLDivElement | null>(null);
  let spreadMode = $state(false);
  let stageSize = $state<{ width: number; height: number }>({ width: 0, height: 0 });
  let fontsReadyTick = $state(0);
  let displayScaleTick = $state(0);
  let overflowTightenByPage = $state<Record<string, number>>({});
  let lastTightenResetKey = "";
  let lastLayoutEpochKey = "";
  const layoutSliceCache = new Map<string, Record<string, Array<[number, number]>>>();
  const appliedTightenByCacheKey = new Map<string, Record<string, number>>();
  let sliceRangesByPage = $state<Record<string, Array<[number, number]>>>({});
  let slotIndex = $state(untrack(() => clampIndex(initialIndex)));
  // Bounded per-book client caches so turning back never re-fetches multi-MB base64 art/audio.
  const imageCache = createBoundedUriCache(READER_IMAGE_CACHE_MAX);
  const audioCache = createBoundedUriCache(READER_AUDIO_CACHE_MAX);
  const imageGuard = createLatestRequestGuard();
  const companionImageGuard = createLatestRequestGuard();
  // Explicit user focus (opening page, setSlot, leaf click, bookmark resume, auto-advance).
  // Repagination, async art, and font loads always resolve focus against this anchor.
  let anchoredPageLocator: ExplicitFocusAnchor | null = untrack(() =>
    pageLocatorForIndex(clampIndex(initialIndex)),
  );
  let lastSyncProbePages = 0;

  function pageLocatorForIndex(pageIdx: number): ExplicitFocusAnchor | null {
    if (pageIdx < 1) return null;
    const page = publication.pages[pageIdx - 1];
    return page ? { pageId: page.id, pagePosition: pageIdx, wordIndex: 0 } : null;
  }

  function anchorToSlot(slot: ReaderSlot | null | undefined, restoredWord?: number) {
    anchoredPageLocator =
      slot && slot.kind === "page-slice"
        ? { pageId: slot.pageId, pagePosition: slot.pageIndex, wordIndex: restoredWord ?? slot.startWordIndex }
        : null;
  }

  function nowMs(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }
  let bookmarkLoaded = $state(false);
  let userNavigatedSinceOpen = false;
  let resumeBanner = $state<{
    mode: "resumed" | "cover-hint";
    pagePosition: number;
    pageId: string;
    wordIndex: number;
  } | null>(null);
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

  // Track spread viewport (>= 52rem)
  $effect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 52rem)");
    const update = () => {
      spreadMode = mq.matches;
    };
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  });

  // Measure open-book stage container for true viewport-fit pagination
  $effect(() => {
    // A restored bookmark adds a banner. Measure that height before the
    // first resumed paint instead of waiting for the resize callback.
    void resumeBanner;
    const el = stageCenterEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0 && (w !== stageSize.width || h !== stageSize.height)) {
        stageSize = { width: w, height: h };
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  });

  let renderBlocksByPage = $derived.by(() => {
    const map: Record<string, { blocks: RenderBlock[]; wordCount: number }> = {};
    for (const p of publication.pages) {
      map[p.id] = buildPageRenderBlocks(p.text);
    }
    return map;
  });

  function renderSliceHtmlForMeasure(blocks: RenderBlock[]): string {
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return blocks
      .map((b) => {
        const inner = b.runs
          .map((r) => {
            const t = r.parts.map((p) => (p.kind === "word" ? esc(p.word) : esc(p.text))).join("");
            if (r.kind === "bold") return `<strong>${t}</strong>`;
            if (r.kind === "italic") return `<em>${t}</em>`;
            return t;
          })
          .join("");
        return b.type === "heading" ? `<h3 style="margin:0 0 0.55rem;font-size:1.35em;line-height:1.3">${inner}</h3>` : `<p style="margin:0.2rem 0 0.7rem;line-height:1.7">${inner}</p>`;
      })
      .join("");
  }

  function fontSizeRemFor(size: string): number {
    if (size === "sm") return 0.92;
    if (size === "lg") return 1.38;
    return 1.12;
  }

  // Track fonts ready and display scaling / visualViewport changes for re-measurement
  $effect(() => {
    if (typeof document === "undefined") return;
    let active = true;
    const fontSet = document.fonts;
    const bumpFonts = () => {
      if (active) fontsReadyTick += 1;
    };
    if (fontSet?.ready) {
      void fontSet.ready.then(bumpFonts).catch(() => {});
    }
    fontSet?.addEventListener?.("loadingdone", bumpFonts);

    const bumpScale = () => {
      if (active) displayScaleTick += 1;
    };
    window.visualViewport?.addEventListener("resize", bumpScale);
    window.addEventListener("resize", bumpScale);
    const dprQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
        : null;
    dprQuery?.addEventListener?.("change", bumpScale);

    return () => {
      active = false;
      fontSet?.removeEventListener?.("loadingdone", bumpFonts);
      window.visualViewport?.removeEventListener("resize", bumpScale);
      window.removeEventListener("resize", bumpScale);
      dprQuery?.removeEventListener?.("change", bumpScale);
    };
  });

  // Book reset. Every layout/art/audio cache is cleared BEFORE the opening slot is chosen, so
  // `initialIndex` is never resolved against stale measured slices (which used to shift the
  // opening page by one after the slices were then discarded). Declared before pagination so it
  // runs first in the same flush.
  $effect(() => {
    void publication.id;
    sliceRangesByPage = {};
    overflowTightenByPage = {};
    layoutSliceCache.clear();
    appliedTightenByCacheKey.clear();
    imageCache.clear();
    audioCache.clear();
    imageInflight.clear();
    imageGuard.invalidate();
    companionImageGuard.invalidate();
    loadedImageKey = null;
    loadedImageUri = null;
    loadedCompanionImageKey = null;
    loadedCompanionImageUri = null;
    const opening = untrack(() => clampIndex(initialIndex));
    anchoredPageLocator = untrack(() => pageLocatorForIndex(opening));
    slotIndex = opening;
    bookmarkLoaded = false;
    userNavigatedSinceOpen = false;
    pendingAutoPlayForPageId = null;
    lastAudioIdentityKey = "";
    resumeBanner = null;
    notesOpen = false;
    menuOpen = false;
    markersOpen = false;
    controlsHidden = false;
    untrack(() => headingEl?.focus());
  });

  // Bounded active-window pagination with layout caching and cancellable lazy background scheduling.
  $effect(() => {
    const w = stageSize.width;
    const h = stageSize.height;
    const isSpread = spreadMode;
    const scale = effectiveScale;
    const kids = isKidsMode;
    const wrap = wrapArt;
    const fontsTick = fontsReadyTick;
    const scaleTick = displayScaleTick;
    const pages = publication.pages;
    const parsedMap = renderBlocksByPage;
    const pubId = publication.id;
    const tightenMap = overflowTightenByPage;
    const activePageIdx = activePageIdxDerived;
    void sheetBound;
    void fontsTick;
    void scaleTick;
    if (!(w > 160 && h > 140) || typeof document === "undefined") {
      return;
    }

    const layoutEpochKey = `${pubId}:${fontsTick}:${scaleTick}`;
    if (layoutEpochKey !== lastLayoutEpochKey) {
      lastLayoutEpochKey = layoutEpochKey;
      layoutSliceCache.clear();
      appliedTightenByCacheKey.clear();
    }

    const resetKey = `${pubId}:${w}x${h}:${isSpread ? 1 : 0}:${scale}:${kids ? 1 : 0}:${wrap ? 1 : 0}:${fontsTick}:${scaleTick}`;
    if (resetKey !== lastTightenResetKey) {
      lastTightenResetKey = resetKey;
      if (Object.keys(untrack(() => overflowTightenByPage)).length > 0) {
        overflowTightenByPage = {};
        return;
      }
    }

    const rootFontPx =
      parseFloat(window.getComputedStyle(document.documentElement).fontSize || "") || 18;
    const sheetNode = untrack(() => sheetEl);
    const mountedSheet = sheetNode && sheetNode.classList.contains("screen-page") ? sheetNode : null;
    const sheetStyle = mountedSheet ? window.getComputedStyle(mountedSheet) : null;
    const footerEl = mountedSheet?.querySelector(".quiet-sheet-page-num") as HTMLElement | null;
    const rawFooterHeightPx = footerEl
      ? Math.ceil(
          footerEl.getBoundingClientRect().height +
            (parseFloat(window.getComputedStyle(footerEl).marginTop || "") || 0),
        )
      : 0;
    const footerHeightPx = rawFooterHeightPx > 0 ? rawFooterHeightPx : undefined;
    const metrics = computeLeafMetrics({
      stageWidth: w,
      stageHeight: h,
      spreadMode: isSpread,
      rootFontPx,
      leafPadLeft: sheetStyle ? parseFloat(sheetStyle.paddingLeft) || undefined : undefined,
      leafPadRight: sheetStyle ? parseFloat(sheetStyle.paddingRight) || undefined : undefined,
      leafPadTop: sheetStyle ? parseFloat(sheetStyle.paddingTop) || undefined : undefined,
      leafPadBottom: sheetStyle ? parseFloat(sheetStyle.paddingBottom) || undefined : undefined,
      footerHeightPx,
    });
    // Probe size comes only from stable stage-level metrics. Per-page flow/companion element
    // heights change on every art/text turn and used to churn the layout cache key, wiping the
    // cached ranges and re-running DOM binary-search pagination mid-turn.
    const probeWidthPx = Math.max(120, metrics.textWidthPx - 2);
    const probeBudgetPx = Math.max(88, metrics.textBudgetPx);

    const cacheKey = buildLayoutCacheKey({
      bookId: pubId,
      probeWidthPx,
      probeBudgetPx,
      scale,
      kids,
      wrap,
    });
    let cachedRanges = layoutSliceCache.get(cacheKey);
    if (!cachedRanges) {
      cachedRanges = {};
      layoutSliceCache.set(cacheKey, cachedRanges);
    }
    let appliedTighten = appliedTightenByCacheKey.get(cacheKey);
    if (!appliedTighten) {
      appliedTighten = {};
      appliedTightenByCacheKey.set(cacheKey, appliedTighten);
    }

    const pageById = new Map(pages.map((p) => [p.id, p]));

    function measurePagesWithProbe(targetPages: typeof pages): Record<string, Array<[number, number]>> {
      const measured: Record<string, Array<[number, number]>> = {};
      if (targetPages.length === 0) return measured;
      const probeHost = untrack(() => readerShellEl) ?? document.body;
      const probe = document.createElement("div");
      probe.setAttribute("aria-hidden", "true");
      probe.className = "quiet-measure-probe";
      probe.style.position = "fixed";
      probe.style.visibility = "hidden";
      probe.style.pointerEvents = "none";
      probe.style.left = "-99999px";
      probe.style.top = "0";
      probe.style.width = `${probeWidthPx}px`;
      probe.style.boxSizing = "border-box";
      probe.style.overflowWrap = "anywhere";
      probe.style.letterSpacing = "normal";
      probe.style.wordSpacing = "normal";
      probe.style.setProperty("--quiet-scale", String(scale));
      const inner = document.createElement("div");
      inner.style.boxSizing = "border-box";
      inner.style.width = "100%";
      probe.appendChild(inner);
      probeHost.appendChild(probe);

      try {
        for (const p of targetPages) {
          const parsed = parsedMap[p.id];
          const tighten = tightenMap[p.id] ?? 0;
          appliedTighten![p.id] = tighten;
          if (!parsed || parsed.wordCount === 0) {
            measured[p.id] = [[0, 0]];
            continue;
          }
          inner.className = `story-render align-${p.text_align} size-${p.font_size}`;
          const hasArt = Boolean(p.image_file && p.layout !== "text-only");
          const isFull = hasArt && (p.layout === "full-bleed" || (kids && !wrap));
          const firstRaw = hasArt
            ? isFull
              ? Math.min(metrics.fullBleedTextBudgetPx, Math.floor(probeBudgetPx * 0.42))
              : Math.min(metrics.artTextBudgetPx, Math.floor(probeBudgetPx * 0.4))
            : probeBudgetPx;

          measured[p.id] = paginatePageByMeasure(
            parsed,
            (sliceIdx) => Math.max(64, (sliceIdx === 0 ? firstRaw : probeBudgetPx) - tighten),
            (candidateBlocks) => {
              inner.innerHTML = renderSliceHtmlForMeasure(candidateBlocks);
              return inner.getBoundingClientRect().height;
            },
          );
        }
      } finally {
        probe.remove();
      }
      return measured;
    }

    function applyMeasuredRanges(patch: Record<string, Array<[number, number]>>) {
      let changed = false;
      for (const [id, ranges] of Object.entries(patch)) {
        const prev = cachedRanges![id];
        if (!prev || JSON.stringify(prev) !== JSON.stringify(ranges)) {
          cachedRanges![id] = ranges;
          changed = true;
        }
      }
      const currentState = untrack(() => sliceRangesByPage);
      const stateMatchesCache =
        !changed &&
        Object.keys(cachedRanges!).every(
          (id) => currentState[id] === cachedRanges![id],
        );
      if (stateMatchesCache) return;

      const curSlotIdx = untrack(() => slotIndex);
      const anchor = anchoredPageLocator;
      const nextRanges = { ...cachedRanges! };
      sliceRangesByPage = nextRanges;
      if (anchor) {
        // Always resolve against the explicit anchor, never the (possibly stale) current slot.
        const nextSlots = buildReaderSlots(pages, parsedMap, nextRanges);
        const preservedIdx = preserveExplicitFocusLocator(nextSlots, anchor);
        if (preservedIdx !== curSlotIdx) {
          slotIndex = preservedIdx;
        }
      }
    }

    // Synchronous bounded window: [activePageIdx - 1 .. activePageIdx + 2] (<= 4 pages)
    // plus any page whose post-render overflow guard tightened its budget.
    const win = computeActiveMeasureWindow(activePageIdx, pages.length, 1, 2);
    const syncTargets: typeof pages = [];
    const seenIds = new Set<string>();
    if (win.end >= win.start) {
      for (let i = win.start; i <= win.end; i += 1) {
        const p = pages[i];
        const targetTighten = tightenMap[p.id] ?? 0;
        const alreadyTighten = appliedTighten[p.id] ?? 0;
        if (!cachedRanges[p.id] || targetTighten !== alreadyTighten) {
          syncTargets.push(p);
          seenIds.add(p.id);
        }
      }
    }
    for (const [id, val] of Object.entries(tightenMap)) {
      if (seenIds.has(id)) continue;
      if (val !== (appliedTighten[id] ?? 0)) {
        const p = pageById.get(id);
        if (p) {
          syncTargets.push(p);
          seenIds.add(id);
        }
      }
    }

    lastSyncProbePages = syncTargets.length;
    if (syncTargets.length > 0) {
      applyMeasuredRanges(measurePagesWithProbe(syncTargets));
    } else if (Object.keys(cachedRanges).length > 0) {
      applyMeasuredRanges({});
    }

    // Fully warm book: nothing left to measure, so do not start a scheduler at all.
    if (pages.every((p) => Boolean(cachedRanges![p.id]))) return;

    let cancelled = false;
    const scheduler = createLazyPageScheduler({
      pageIds: pages.map((p) => p.id),
      alreadyMeasured: (id) => Boolean(cachedRanges![id]),
      priorityCenterIdx: activePageIdx,
      batchSize: 2,
      measureBatch: (batchIds) => {
        if (cancelled) return;
        const batchPages = batchIds
          .map((id) => pageById.get(id))
          .filter((p): p is (typeof pages)[number] => Boolean(p));
        if (batchPages.length === 0) return;
        applyMeasuredRanges(measurePagesWithProbe(batchPages));
      },
    });
    scheduler.start();

    return () => {
      cancelled = true;
      scheduler.cancel();
    };
  });

  // Post-render true-DOM fit guard: tighten any visible leaf still overflowing by >= 1px
  $effect(() => {
    void safeSlotIndex;
    void sliceRangesByPage;
    void imageUri;
    void companionImageUri;
    void fontsReadyTick;
    void displayScaleTick;
    const activePageId = activeSlot.kind === "page-slice" ? activeSlot.pageId : null;
    const compPageId =
      companionSlot && companionSlot.kind === "page-slice" ? companionSlot.pageId : null;
    if (!activePageId && !compPageId) return;
    let cancelled = false;
    const verify = () => {
      if (cancelled) return;
      const updates: Record<string, number> = {};
      if (activePageId && flow && flow.clientHeight > 0) {
        const ov = Math.ceil(flow.scrollHeight - flow.clientHeight);
        if (ov >= 1) {
          const prev = untrack(() => overflowTightenByPage[activePageId] ?? 0);
          if (prev < 280) updates[activePageId] = prev + Math.max(24, ov + 16);
        }
      }
      if (compPageId) {
        const bodyOv =
          companionBodyEl && companionBodyEl.clientHeight > 0
            ? Math.ceil(companionBodyEl.scrollHeight - companionBodyEl.clientHeight)
            : 0;
        const sheetOv =
          companionSheetEl && companionSheetEl.clientHeight > 0
            ? Math.ceil(companionSheetEl.scrollHeight - companionSheetEl.clientHeight)
            : 0;
        const ov = Math.max(bodyOv, sheetOv);
        if (ov >= 1) {
          const prev = untrack(() => overflowTightenByPage[compPageId] ?? 0);
          if (prev < 280) {
            updates[compPageId] = Math.max(
              updates[compPageId] ?? 0,
              prev + Math.max(24, ov + 16),
            );
          }
        }
      }
      if (Object.keys(updates).length > 0) {
        overflowTightenByPage = { ...untrack(() => overflowTightenByPage), ...updates };
      }
    };
    void tick().then(() => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => verify());
      } else {
        verify();
      }
    });
    return () => {
      cancelled = true;
    };
  });

  let slots = $derived(
    buildReaderSlots(publication.pages, renderBlocksByPage, sliceRangesByPage),
  );
  let maxSlot = $derived(Math.max(0, slots.length - 1));
  let safeSlotIndex = $derived(Math.min(Math.max(0, slotIndex), maxSlot));
  let spreadPair = $derived(computeSpreadPair(safeSlotIndex, maxSlot, spreadMode));
  let activeSlot = $derived<ReaderSlot>(slots[safeSlotIndex] ?? slots[0]);
  // Primitive deriveds: pagination re-runs only when the active source page or sheet binding
  // really changes, not every time slots are rebuilt into new objects.
  let activePageIdxDerived = $derived(activeSlot.kind === "page-slice" ? activeSlot.pageIndex - 1 : 0);
  let sheetBound = $derived(sheetEl !== null);
  let leftSlot = $derived<ReaderSlot>(slots[spreadPair.leftSlot] ?? slots[0]);
  let rightSlot = $derived<ReaderSlot | null>(
    spreadPair.rightSlot !== null ? (slots[spreadPair.rightSlot] ?? null) : null,
  );
  let index = $derived(activeSlot.pageIndex);
  let positionLabel = $derived(
    formatReaderPositionLabel(slots, safeSlotIndex, publication.pages.length, spreadMode),
  );
  let atLastStep = $derived(isAtLastStep(safeSlotIndex, maxSlot, spreadMode));
  let progressPct = $derived(
    readerProgressPercent(leftSlot.pageIndex, publication.pages.length, atLastStep),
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

  function saveBookmarkNow(targetSlot: ReaderSlot) {
    const bm: BookmarkData = {
      version: 1,
      pageId: targetSlot.pageId,
      pagePosition: targetSlot.pageIndex,
      // A resumed word can lie inside a slice. Only fresh navigation starts at its boundary.
      wordIndex: anchoredPageLocator?.wordIndex ?? targetSlot.startWordIndex,
      updatedAt: Date.now(),
    };
    saveLocalBookmark(publication.id, bm);
    void saveReaderState(publication.id, BOOKMARK_PAGE_KEY, JSON.stringify(bm), "[]").catch(() => {
      // Keep localStorage fallback in test/restricted environments.
    });
  }

  // Alternating animation names restart a same-direction turn without remounting
  // the current leaves, canvas, or text. A focus change inside a spread is not a turn.
  let pageTurn = $state<"a" | "b" | null>(null);
  let pageTurnDirection = $state<"forward" | "backward">("forward");

  function setSlot(nextSlotIdx: number, preservePendingAutoPlay = false, userAction = true, restoredWord?: number) {
    const clamped = Math.min(Math.max(0, nextSlotIdx), maxSlot);
    if (clamped === slotIndex) return;
    cancelSwipe();
    const turnStartMs = nowMs();
    if (userAction) {
      userNavigatedSinceOpen = true;
    }
    const fromSlot = slots[slotIndex];
    const targetSlot = slots[clamped] ?? slots[0];
    const sameSourcePage = Boolean(
      fromSlot &&
        fromSlot.kind === "page-slice" &&
        targetSlot.kind === "page-slice" &&
        fromSlot.pageId === targetSlot.pageId,
    );
    const from = computeSpreadPair(slotIndex, maxSlot, spreadMode);
    const to = computeSpreadPair(clamped, maxSlot, spreadMode);
    const isRealTurn = from.leftSlot !== to.leftSlot || from.rightSlot !== to.rightSlot;
    const turnDirection: "forward" | "backward" = clamped > slotIndex ? "forward" : "backward";
    const turnFromSlot = slotIndex;
    const cacheHits = isRealTurn && onTurnMetric ? turnCacheHits(to, clamped) : null;
    if (isRealTurn) {
      pageTurnDirection = turnDirection;
      pageTurn = pageTurn === "a" ? "b" : "a";
    }
    flushPendingReaderState();
    if (!preservePendingAutoPlay) {
      pendingAutoPlayForPageId = null;
    }
    if (!sameSourcePage) {
      narrationCtrl.stopAll();
      audioCurrentTime = 0;
      audioDuration = 0;
    }
    lastSyncProbePages = 0;
    anchorToSlot(targetSlot, restoredWord);
    slotIndex = clamped;
    if (userAction && resumeBanner?.mode === "resumed") {
      resumeBanner = null;
    }
    if (bookmarkLoaded || userAction) {
      saveBookmarkNow(targetSlot);
    }
    onIndexChange?.(targetSlot.pageIndex);
    if (cacheHits && onTurnMetric) {
      const ackMs = nowMs() - turnStartMs;
      const fromPage = fromSlot?.pageIndex ?? 0;
      const toPage = targetSlot.pageIndex;
      const emit = () => {
        try {
          onTurnMetric?.({
            direction: turnDirection,
            fromSlot: turnFromSlot,
            toSlot: clamped,
            fromPage,
            toPage,
            ackMs,
            visibleMs: nowMs() - turnStartMs,
            syncProbePages: lastSyncProbePages,
            imageCacheHit: cacheHits.image,
            audioCacheHit: cacheHits.audio,
          });
        } catch {
          // Instrumentation must never break reading.
        }
      };
      void tick().then(() => {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(emit);
        } else {
          emit();
        }
      });
    }
    void tick().then(() => {
      if (flow) {
        flow.scrollLeft = 0;
        flow.scrollTop = 0;
      }
      measureFlow();
    });
  }

  /** True only when every art/audio asset this turn needs is already in the client caches. */
  function turnCacheHits(
    pair: { leftSlot: number; rightSlot: number | null },
    focusSlotIdx: number,
  ): { image: boolean; audio: boolean } {
    const visible = spreadMode ? [pair.leftSlot, pair.rightSlot] : [focusSlotIdx];
    let artNeeded = 0;
    let artCached = 0;
    for (const idx of visible) {
      const page = idx === null ? null : slots[idx]?.page ?? null;
      if (!page || !page.image_file || page.layout === "text-only") continue;
      artNeeded += 1;
      if (imageCache.has(readerImageCacheKey(publication.id, page.id, page.image_file))) {
        artCached += 1;
      }
    }
    const focusPage = slots[focusSlotIdx]?.page ?? null;
    const audio = Boolean(
      focusPage?.audio_file &&
        audioCache.has(readerAudioCacheKey(publication.id, focusPage.id, focusPage.audio_file)),
    );
    return { image: artNeeded > 0 && artCached === artNeeded, audio };
  }

  function setIndex(nextIdx: number, preservePendingAutoPlay = false) {
    const clamped = clampIndex(nextIdx);
    const targetSlot = resolveSlotForLocator(slots, { pagePosition: clamped, wordIndex: 0 });
    setSlot(targetSlot, preservePendingAutoPlay, true);
  }

  let coverUri = $state<string | null>(null);
  let loadedImageKey = $state<string | null>(null);
  let loadedImageUri = $state<string | null>(null);
  let loadedCompanionImageKey = $state<string | null>(null);
  let loadedCompanionImageUri = $state<string | null>(null);
  let audioEl = $state<HTMLAudioElement | null>(null);
  let audioCurrentTime = $state(0);
  let audioDuration = $state(0);
  let autoAdvance = $state(false);
  let followAlong = $state(true);
  let playbackSpeed = $state(1.0);
  let pendingAutoPlayForPageId: string | null = null;
  let autoPlayInFlightForPageId: string | null = null;
  let lastAudioIdentityKey = "";
  let audioSrcShadow: string | null = null;
  let onAudioEndedHook: (() => void) | null = null;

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
      const bookId = publication.id;
      const audioFile = publication.pages.find((p) => p.id === targetPageId)?.audio_file ?? null;
      const key = readerAudioCacheKey(bookId, targetPageId, audioFile);
      const cached = audioCache.get(key);
      if (cached) return cached;
      const uri = await readPageAudio(bookId, targetPageId);
      if (uri) audioCache.set(key, uri);
      return uri;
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
    const activeIdx = followAlong && narration.timingMode === "exact" ? activeWordIndex : null;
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
  let swipe: { id: number; x: number; y: number; slot: ReaderSlot } | null = null;
  let drawing = false;
  let currentStroke: InkPoint[] | null = null;

  let pageCount = $derived(publication.pages.length);
  let isCover = $derived(activeSlot.kind === "cover");
  let current = $derived(activeSlot.kind === "page-slice" ? activeSlot.page : null);
  let blocks = $derived(current ? renderBlocksByPage[current.id]?.blocks ?? [] : []);
  let isLeftLeaf = $derived(!isCover && spreadPair.leftSlot === safeSlotIndex);
  let companionSlot = $derived.by((): ReaderSlot | null => {
    if (isCover || !spreadMode) return null;
    if (spreadPair.leftSlot === safeSlotIndex) return rightSlot;
    return leftSlot;
  });
  let companionIndex = $derived(companionSlot ? companionSlot.pageIndex : null);
  let companionPage = $derived(companionSlot?.page ?? null);
  let companionBlocks = $derived(companionSlot?.blocks ?? []);
  let companionHasArt = $derived(
    Boolean(companionSlot?.showArt && companionPage?.image_file && companionPage.layout !== "text-only"),
  );
  let pageId = $derived(isCover ? COVER_PAGE_ID : (current?.id ?? COVER_PAGE_ID));
  let pageWords = $derived(
    current
      ? activeSlot.blocks.flatMap((b) =>
          b.runs.flatMap((r) => r.parts.filter((p) => p.kind === "word").map((p) => p.word)),
        )
      : [],
  );
  let sourcePageWords = $derived(
    current
      ? (renderBlocksByPage[current.id]?.blocks ?? []).flatMap((b) =>
          b.runs.flatMap((r) => r.parts.filter((p) => p.kind === "word").map((p) => p.word)),
        )
      : [],
  );
  let plainText = $derived(pageWords.join(" "));
  let wordCount = $derived(countWords(plainText));
  let sentenceCount = $derived(countSentences(plainText));
  let avgWords = $derived(
    sentenceCount > 0 ? Math.round((wordCount / sentenceCount) * 10) / 10 : 0,
  );
  let notesKey = $derived(`pagemaster.notes.v1.${publication.id}.${pageId}`);
  let hasPageArt = $derived(
    !isCover && activeSlot.showArt && !!current?.image_file && current.layout !== "text-only",
  );
  function pageImageKey(
    page: { id: string; image_file: string | null; layout: string } | null | undefined,
  ): string | null {
    if (!page || !page.image_file || page.layout === "text-only") return null;
    return readerImageCacheKey(publication.id, page.id, page.image_file);
  }
  // Art is keyed by page, so a previous page's artwork can never render on a new page: before
  // an async load lands, a page shows only its own cached art (or nothing).
  // One in-flight request per page: active and companion leaves of the same page share it, and
  // a late (stale) response still warms the cache for its own page.
  const imageInflight = new Map<string, Promise<string | null>>();
  function fetchPageImage(key: string, bookId: string, pageIdToLoad: string): Promise<string | null> {
    const existing = imageInflight.get(key);
    if (existing) return existing;
    const request = readPageImage(bookId, pageIdToLoad)
      .then((uri) => {
        if (uri) imageCache.set(key, uri);
        return uri ?? null;
      })
      .finally(() => {
        if (imageInflight.get(key) === request) imageInflight.delete(key);
      });
    imageInflight.set(key, request);
    return request;
  }
  let currentImageKey = $derived(pageImageKey(current));
  let companionImageKey = $derived(isCover ? null : pageImageKey(companionPage));
  let imageUri = $derived.by((): string | null => {
    const key = currentImageKey;
    if (!key) return null;
    if (loadedImageKey === key) return loadedImageUri;
    return imageCache.get(key) ?? null;
  });
  let companionImageUri = $derived.by((): string | null => {
    const key = companionImageKey;
    if (!key) return null;
    if (loadedCompanionImageKey === key) return loadedCompanionImageUri;
    return imageCache.get(key) ?? null;
  });
  let isSharedSpreadArt = $derived.by(() => {
    if (isCover || !current || !companionPage || !activeSlot.showArt || !companionSlot?.showArt) return false;
    if (current.id === companionPage.id) return false;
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
  // Reserve the text-bearing plate while its own image is pending. A resolved
  // null (including a failed read) has a matching key and falls back to text.
  let activeHasCopy = $derived(Boolean(current?.text.trim() || current?.caption.trim()));
  let companionHasCopy = $derived(Boolean(companionPage?.text.trim() || companionPage?.caption.trim()));
  let activeFullBleed = $derived(
    !isCover &&
      !isSharedSpreadArt &&
      activeSlot.showArt &&
      (imageUri !== null || (activeHasCopy && currentImageKey !== null && currentImageKey !== loadedImageKey)) &&
      current !== null &&
      current.layout !== "text-only" &&
      (current.layout === "full-bleed" || (isKidsMode && !wrapArt)),
  );
  let companionFullBleed = $derived(
    !isCover &&
      !isSharedSpreadArt &&
      Boolean(companionSlot?.showArt) &&
      (companionImageUri !== null || (companionHasCopy && companionImageKey !== null && companionImageKey !== loadedCompanionImageKey)) &&
      companionPage !== null &&
      companionPage.layout !== "text-only" &&
      (companionPage.layout === "full-bleed" || (isKidsMode && !wrapArt)),
  );
  // No content-aware safe artwork region is stored in the publication.
  // A text-bearing illustration therefore gets its own area; never cover a
  // narrative subject with an opaque automatic plaque.
  let separateSpreadCopy = $derived(isSharedSpreadArt && (activeHasCopy || companionHasCopy));
  let activeContainedArt = $derived(activeFullBleed && (activeHasCopy || (current?.image_fit === "contain" && current.layout !== "full-bleed")));
  let companionContainedArt = $derived(companionFullBleed && (companionHasCopy || (companionPage?.image_fit === "contain" && companionPage.layout !== "full-bleed")));
  let textOnlyEdition = $derived(publication.pages.length > 0 && publication.pages.every((page) => !page.image_file || page.layout === "text-only"));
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
  let audioLoadState = $derived(
    isCover
      ? "idle"
      : deriveAudioLoadState(narration.status, current?.audio_file ?? null, narration.audioUri),
  );
  let measuredTiming = $derived.by(() => {
    if (!hasRecordedAudio || !current || narration.pageId !== current.id) return null;
    const row = narrationStatusMap[current.id];
    if (!row || row.freshness !== "current") return null;
    return parseMeasuredNarration(row.timings_json, current.text);
  });
  let measuredTimingAvailable = $derived(
    measuredTiming !== null && audioDuration > 0 &&
      Math.abs(audioDuration * 1000 - measuredTiming.durationMs) <= 20
  );
  let measuredPhrase = $derived(
    followAlong && measuredTimingAvailable && (isPlaying || narration.status === "paused-recorded")
      ? measuredPhraseAtTime(measuredTiming, audioCurrentTime, audioDuration)
      : null
  );

  let voiceSourceLabel = $derived.by(() => {
    if (isCover || !current || !hasRecordedAudio) return "";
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

  let renderBlocks = $derived<RenderBlock[]>(activeSlot.blocks);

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
    const key = currentImageKey;
    const page = untrack(() => current);
    const bookId = untrack(() => publication.id);
    if (!key || !page) {
      imageGuard.invalidate();
      return;
    }
    const cached = imageCache.get(key);
    if (cached) {
      imageGuard.invalidate();
      loadedImageKey = key;
      loadedImageUri = cached;
      return;
    }
    const token = imageGuard.next();
    fetchPageImage(key, bookId, page.id)
      .then((uri) => {
        if (!imageGuard.isCurrent(token)) return;
        loadedImageKey = key;
        loadedImageUri = uri;
      })
      .catch(() => {
        if (!imageGuard.isCurrent(token)) return;
        loadedImageKey = key;
        loadedImageUri = null;
      });
    return () => {
      imageGuard.invalidate();
    };
  });

  $effect(() => {
    const key = companionImageKey;
    const comp = untrack(() => (isCover ? null : companionPage));
    const bookId = untrack(() => publication.id);
    if (!key || !comp) {
      companionImageGuard.invalidate();
      return;
    }
    const cached = imageCache.get(key);
    if (cached) {
      companionImageGuard.invalidate();
      loadedCompanionImageKey = key;
      loadedCompanionImageUri = cached;
      return;
    }
    const token = companionImageGuard.next();
    fetchPageImage(key, bookId, comp.id)
      .then((uri) => {
        if (!companionImageGuard.isCurrent(token)) return;
        loadedCompanionImageKey = key;
        loadedCompanionImageUri = uri;
      })
      .catch(() => {
        if (!companionImageGuard.isCurrent(token)) return;
        loadedCompanionImageKey = key;
        loadedCompanionImageUri = null;
      });
    return () => {
      companionImageGuard.invalidate();
    };
  });

  async function tryConsumePendingAutoPlay(targetId: string) {
    if (pendingAutoPlayForPageId !== targetId) return;
    if (autoPlayInFlightForPageId === targetId) return;
    const snap = narrationCtrl.getSnapshot();
    if (snap.pageId !== targetId) return;
    if (snap.status === "playing-recorded") {
      pendingAutoPlayForPageId = null;
      return;
    }
    if (
      snap.status === "missing-audio" ||
      snap.status === "error-load-failed" ||
      snap.status === "error-playback-failed"
    ) {
      pendingAutoPlayForPageId = null;
      return;
    }
    if (snap.status !== "ready" || !snap.audioUri) {
      // Keep armed while audio is still loading asynchronously.
      return;
    }
    autoPlayInFlightForPageId = targetId;
    try {
      await tick();
      if (pendingAutoPlayForPageId !== targetId) return;
      if (!audioEl) {
        // Wait for conditional <audio bind:this={audioEl}> mount to re-invoke this helper.
        return;
      }
      await narrationCtrl.playRecorded();
      const after = narrationCtrl.getSnapshot();
      if (after.pageId === targetId && after.status === "playing-recorded") {
        pendingAutoPlayForPageId = null;
      } else if (
        after.status === "error-playback-failed" ||
        after.status === "error-load-failed" ||
        after.status === "missing-audio"
      ) {
        pendingAutoPlayForPageId = null;
      }
    } finally {
      if (autoPlayInFlightForPageId === targetId) {
        autoPlayInFlightForPageId = null;
      }
    }
  }

  async function loadCurrentPageNarration(
    targetId: string,
    audioFile: string | null,
    words: string[],
    statusRow?: PageNarrationStatus,
  ) {
    lastAudioIdentityKey = buildAudioIdentityKey(publication.id, targetId, audioFile);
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
    if (!audioFile && snap.pageId === targetId && pendingAutoPlayForPageId === targetId) {
      pendingAutoPlayForPageId = null;
      return;
    }
    await tryConsumePendingAutoPlay(targetId);
  }

  function retryCurrentPageAudio() {
    if (isCover || !current || !current.audio_file) return;
    pendingAutoPlayForPageId = null;
    lastAudioIdentityKey = "";
    void loadCurrentPageNarration(
      current.id,
      current.audio_file,
      sourcePageWords,
      narrationStatusMap[current.id],
    );
  }

  $effect(() => {
    const bookId = publication.id;
    let active = true;
    narrationStatusMap = {};

    // Read-only narration metadata belongs to the local reader, not the
    // optional review/illustration feature flags. Native runtime owns access.
    if (typeof listNarrationStatus === "function" && publication.pages.some(p => p.audio_file)) {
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
                void loadCurrentPageNarration(current.id, current.audio_file, sourcePageWords, row);
              }
            }
          }
        })
        .catch(() => {
          if (active && publication.id === bookId) narrationStatusMap = {};
        });
    }

    return () => {
      active = false;
    };
  });

  // Key audio loading strictly on (bookId, sourcePageId, audioFile) — never slotIndex or slice words.
  $effect(() => {
    const bookId = publication.id;
    const cover = isCover;
    const targetId = cover || !current ? COVER_PAGE_ID : current.id;
    const audioFile = cover || !current ? null : current.audio_file;
    const identityKey = buildAudioIdentityKey(bookId, targetId, audioFile);
    if (identityKey === lastAudioIdentityKey) {
      return;
    }
    lastAudioIdentityKey = identityKey;

    if (cover || !current) {
      pendingAutoPlayForPageId = null;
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
    untrack(() => {
      void loadCurrentPageNarration(
        targetId,
        audioFile,
        sourcePageWords,
        narrationStatusMap[targetId],
      );
    });
  });

  // Resume armed auto-play once the conditional <audio> element mounts for the target source page.
  $effect(() => {
    const el = audioEl;
    const status = narration.status;
    const pageIdForAudio = narration.pageId;
    if (el && status === "ready" && pageIdForAudio && pendingAutoPlayForPageId === pageIdForAudio) {
      untrack(() => {
        void tryConsumePendingAutoPlay(pageIdForAudio);
      });
    }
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
        const bm = chooseAuthoritativeBookmark(
          extractBookmarkFromReaderState(rows),
          loadLocalBookmark(bookId),
        );
        if (
          initialIndex === 0 &&
          !userNavigatedSinceOpen &&
          bm &&
          bm.pagePosition >= 1 &&
          bm.pageId !== "cover"
        ) {
          const targetSlot = resolveSlotForLocator(slots, bm);
          if (targetSlot > 0) {
            slotIndex = targetSlot;
            anchorToSlot(slots[targetSlot], bm.wordIndex);
            resumeBanner = {
              mode: "resumed",
              pagePosition: bm.pagePosition,
              pageId: bm.pageId,
              wordIndex: bm.wordIndex,
            };
          }
        }
        bookmarkLoaded = true;
      })
      .catch(() => {
        if (!active) return;
        const bm = loadLocalBookmark(bookId);
        if (
          initialIndex === 0 &&
          !userNavigatedSinceOpen &&
          bm &&
          bm.pagePosition >= 1 &&
          bm.pageId !== "cover"
        ) {
          const targetSlot = resolveSlotForLocator(slots, bm);
          if (targetSlot > 0) {
            slotIndex = targetSlot;
            anchorToSlot(slots[targetSlot], bm.wordIndex);
            resumeBanner = {
              mode: "resumed",
              pagePosition: bm.pagePosition,
              pageId: bm.pageId,
              wordIndex: bm.wordIndex,
            };
          }
        }
        bookmarkLoaded = true;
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
      pendingAutoPlayForPageId = null;
      narrationCtrl.stopAll();
    };
  });

  function stopSpeaking() {
    narrationCtrl.stopAll();
  }

  function stopAllNarration() {
    pendingAutoPlayForPageId = null;
    narrationCtrl.stopAll();
    audioCurrentTime = 0;
  }

  function handleWordClick(wordIndex: number) {
    if (annotating) return;
    pendingAutoPlayForPageId = null;
    if (followAlong && narration.audioUri && audioEl && currentFreshness !== "stale") {
      void narrationCtrl.seekToWord(wordIndex, audioEl.duration);
    }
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
      pendingAutoPlayForPageId = null;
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
    if (!autoAdvance) return;
    const target = resolveNextAutoAdvanceTarget(slots, safeSlotIndex, spreadMode);
    if (!target) return;
    pendingAutoPlayForPageId = target.targetPageId;
    setSlot(target.targetSlotIndex, true, false);
  }

  function goToPage(target: number) {
    markersOpen = false;
    setIndex(target);
  }

  function prev() {
    if (safeSlotIndex > 0) {
      setSlot(prevDistinctSpreadStep(slots, safeSlotIndex, spreadMode));
    }
  }

  function next() {
    if (!atLastStep) {
      setSlot(nextStepSlot(safeSlotIndex, maxSlot, spreadMode));
    }
  }

  function goBack() {
    stopAudio();
    stopSpeaking();
    onBack();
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

  function cancelSwipe() {
    swipe = null;
  }

  function handleTouchStart(event: TouchEvent) {
    const touch = event.touches[0];
    swipe = !annotating && event.touches.length === 1 && touch
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, slot: activeSlot }
      : null;
  }

  function handleTouchEnd(event: TouchEvent) {
    // Only the initiating finger may finish a swipe on the same leaf.
    const start = swipe;
    cancelSwipe();
    if (!start || annotating || start.slot !== activeSlot || event.touches.length) return;
    const touch = event.changedTouches[0];
    if (event.changedTouches.length !== 1 || touch?.identifier !== start.id) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) <= Math.abs(dy)) return;
    if (dx <= -48) next();
    else if (dx >= 48) prev();
  }
</script>

<svelte:window
  onkeydown={handleKeydown}
  onblur={cancelSwipe}
  ontouchcancel={cancelSwipe}
  ontouchstart={(event) => { if (event.touches.length > 1) cancelSwipe(); }}
/>

<section
  bind:this={readerShellEl}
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
        {#if textOnlyEdition}<span class="reader-edition-label">Text-only edition</span>{/if}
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

  {#if !controlsHidden && resumeBanner}
    <div class="reader-resume-banner" role="status" aria-live="polite">
      {#if resumeBanner.mode === "resumed"}
        <span>Resumed at Page {resumeBanner.pagePosition} of {pageCount}.</span>
        <span class="reader-resume-actions">
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={() => {
              const saved = resumeBanner;
              if (!saved) return;
              stopAudio();
              setSlot(0, false, true);
              resumeBanner = { ...saved, mode: "cover-hint" };
            }}
          >
            Restart from Cover
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={() => (resumeBanner = null)}
          >
            Dismiss
          </button>
        </span>
      {:else}
        <span>Saved spot: Page {resumeBanner.pagePosition} of {pageCount}.</span>
        <span class="reader-resume-actions">
          <button
            type="button"
            class="btn btn-primary btn-compact"
            onclick={() => {
              const saved = resumeBanner;
              if (!saved) return;
              stopAudio();
              setSlot(resolveSlotForLocator(slots, saved), false, true, saved.wordIndex);
              resumeBanner = null;
            }}
          >
            Resume Page {resumeBanner.pagePosition}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={() => (resumeBanner = null)}
          >
            Dismiss
          </button>
        </span>
      {/if}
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
          aria-label={spreadMode ? "Previous spread" : "Previous page"}
          aria-hidden={annotating ? "true" : undefined}
          tabindex={annotating ? -1 : undefined}
          onclick={prev}
          disabled={annotating || safeSlotIndex === 0}
        >
          <span aria-hidden="true">&lsaquo;</span>
        </button>

        <div class="quiet-stage-center" bind:this={stageCenterEl}>
          {#if isCover}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions: edge-click page turns supplement explicit arrow buttons and keyboard navigation -->
            <div
              bind:this={sheetEl}
              class="reader-page reader-cover quiet-sheet"
              data-page-turn={pageTurn}
              data-turn-direction={pageTurnDirection}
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
                class:is-contain-plate={activeContainedArt}
                class:is-separate-spread-copy={separateSpreadCopy}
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
                    {#if imageUri && current.layout !== "text-only" && activeSlot.showArt && !isSharedSpreadArt}
                      <figure class="reader-art quiet-plate" class:is-full-bleed-plate={activeFullBleed}>
                        <img
                          src={imageUri}
                          class={activeContainedArt ? "fit-contain" : current.image_fit === "cover" || activeFullBleed ? "fit-cover" : "fit-contain"}
                          alt={current.image_alt || "Page illustration"}
                        />
                        {#if current.caption.trim() && !activeFullBleed}
                          <figcaption>{current.caption}</figcaption>
                        {/if}
                      </figure>
                    {:else if activeContainedArt}
                      <span class="reader-art quiet-plate is-full-bleed-plate" aria-hidden="true"></span>
                    {/if}

                    <div class="reader-text-block quiet-text-column" class:art-only={hasPageArt && !activeHasCopy}>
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
                      {:else if !hasPageArt}
                        <p class="page-empty">This page has no story text yet.</p>
                      {/if}
                      {#if current.caption.trim() && (activeFullBleed || (isSharedSpreadArt && sharedSpreadArtUri !== null))}
                        <p class="reader-overlay-caption">{current.caption}</p>
                      {/if}
                    </div>
                  </div>
                </div>
                <span class="quiet-sheet-page-num" aria-hidden="true">{formatLeafFooterLabel(activeSlot)}</span>
              </div>
            {/snippet}

            {#snippet companionLeaf()}
              {#if companionPage && companionIndex !== null}
                <button
                  bind:this={companionSheetEl}
                  type="button"
                  class="quiet-companion-sheet"
                  class:is-left={!isLeftLeaf}
                  class:is-right={isLeftLeaf}
                  class:is-picture-full-bleed={companionFullBleed}
                  class:is-contain-plate={companionContainedArt}
                  class:is-separate-spread-copy={separateSpreadCopy}
                  class:is-shared-spread-leaf={isSharedSpreadArt && sharedSpreadArtUri !== null}
                  class:wrap-art={wrapArt && companionHasArt && !isSharedSpreadArt && companionBlocks.length > 0 && companionPage.layout !== "full-bleed"}
                  disabled={annotating}
                  onclick={() => companionSlot && setSlot(companionSlot.slotIndex)}
                  aria-label={`Focus page ${companionIndex} of ${pageCount}`}
                >
                  <span class="quiet-companion-body" bind:this={companionBodyEl}>
                    {#if companionImageUri && companionPage.layout !== "text-only" && companionSlot?.showArt && !isSharedSpreadArt}
                      <span class="quiet-companion-plate" class:is-full-bleed-plate={companionFullBleed}>
                        <img
                          src={companionImageUri}
                          alt={companionPage.image_alt || `Page ${companionIndex} illustration`}
                        />
                        {#if companionPage.caption.trim() && !companionFullBleed}
                          <span class="quiet-companion-caption">{companionPage.caption}</span>
                        {/if}
                      </span>
                    {:else if companionContainedArt}
                      <span class="quiet-companion-plate is-full-bleed-plate" aria-hidden="true"></span>
                    {/if}
                    <span class={`quiet-companion-prose align-${companionPage.text_align} size-${companionPage.font_size}`} class:art-only={companionHasArt && !companionHasCopy}>
                      {#if companionBlocks.length > 0}
                        {#each companionBlocks as block, bi (bi)}
                          {#if block.type === "heading"}
                            <span class="quiet-companion-heading">
                              {#each block.runs as run, ri (ri)}
                                {#if run.kind === "bold"}<strong>{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}</strong>{:else if run.kind === "italic"}<em>{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}</em>{:else}{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}{/if}
                              {/each}
                            </span>
                          {:else}
                            <span class="quiet-companion-p">
                              {#each block.runs as run, ri (ri)}
                                {#if run.kind === "bold"}<strong>{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}</strong>{:else if run.kind === "italic"}<em>{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}</em>{:else}{#each run.parts as part}{#if part.kind === "word"}{part.word}{:else}{part.text}{/if}{/each}{/if}
                              {/each}
                            </span>
                          {/if}
                        {/each}
                      {:else if !companionHasArt}
                        <span class="quiet-companion-empty">Illustration page</span>
                      {/if}
                      {#if companionPage.caption.trim() && (companionFullBleed || (isSharedSpreadArt && sharedSpreadArtUri !== null))}
                        <span class="quiet-companion-overlay-caption">{companionPage.caption}</span>
                      {/if}
                    </span>
                  </span>
                  <span class="quiet-companion-page-num" aria-hidden="true">{formatLeafFooterLabel(companionSlot)}</span>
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
              data-page-turn={pageTurn}
              data-turn-direction={pageTurnDirection}
              class:is-shared-spread-art={isSharedSpreadArt && sharedSpreadArtUri !== null}
              class:is-separate-spread-copy={separateSpreadCopy}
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
          aria-label={spreadMode ? "Next spread" : "Next page"}
          aria-hidden={annotating ? "true" : undefined}
          tabindex={annotating ? -1 : undefined}
          onclick={next}
          disabled={annotating || atLastStep}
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
            disabled={safeSlotIndex === 0}
            title={spreadMode ? "Previous spread" : "Previous page"}
          >
            &larr; Prev
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact reader-count"
            aria-expanded={markersOpen}
            aria-label={`Jump to page (${positionLabel}, ${progressPct}% through book)`}
            onclick={() => (markersOpen = !markersOpen)}
          >
            {positionLabel}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            onclick={next}
            title={spreadMode ? "Next spread" : "Next page"}
            disabled={atLastStep}
          >
            Next &rarr;
          </button>
        </nav>

        {#if !isCover}
          <VoicePlayerBar
            {hasRecordedAudio}
            audioAttached={hasRecorded}
            {audioLoadState}
            audioErrorMessage={narration.errorMessage}
            onRetryAudio={retryCurrentPageAudio}
            hasWords={pageWords.length > 0}
            {isPlaying}
            isPausedRecorded={narration.status === "paused-recorded"}
            {speaking}
            currentTime={audioCurrentTime}
            duration={audioDuration}
            {playbackSpeed}
            {followAlong}
            {autoAdvance}
            timingMode={narration.timingMode === "exact" ? "exact" : measuredTimingAvailable ? "measured-segments" : null}
            {measuredPhrase}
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
            onOpenNarration={onEdit ? () => { stopAllNarration(); onEdit(current?.id ?? null); } : undefined}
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
