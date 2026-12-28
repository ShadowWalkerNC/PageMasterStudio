import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { Publication } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);

vi.mock("../api", () => ({
  readCoverImage: vi.fn(),
  readPageImage: vi.fn(),
  readPageAudio: vi.fn(),
  listNarrationStatus: vi.fn(),
  getRuntimeMode: vi.fn(),
  getReaderState: vi.fn(),
  saveReaderState: vi.fn(),
}));

import * as api from "../api";
import FlatReader from "./FlatReader.svelte";

const mockedApi = vi.mocked(api);
const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

function makePublication(overrides: Partial<Publication> = {}): Publication {
  return {
    format: "pagemaster-publication",
    version: 1,
    id: "pub-1",
    title: "The Velvet Owl",
    author: "Nate",
    age_band: "4-7",
    trim: "square-8x8",
    cover_color: "#2a5c4f",
    cover_image: "cover.png",
    cover_alt: "An owl on a pine branch",
    dedication: "For Hannah",
    credits: "Art by Jordan",
    created_at: "100",
    updated_at: "200",
    pages: [
      {
        id: "p1",
        text: "# Night Sky\nThe **velvet** owl *flew*.",
        text_align: "left",
        font_size: "md",
        layout: "art-top",
        image_file: "p1.png",
        image_alt: "Owl under stars",
        caption: "Owl plate caption",
        image_fit: "cover",
        audio_file: "p1-audio.wav",
      },
      {
        id: "p2",
        text: "Two friends by the river.",
        text_align: "center",
        font_size: "lg",
        layout: "side-by-side",
        image_file: "p2.png",
        image_alt: "River scene",
        caption: "",
        image_fit: "contain",
        audio_file: null,
      },
      {
        id: "p3",
        text: "Across the wide moonlit valley.",
        text_align: "right",
        font_size: "sm",
        layout: "full-bleed",
        image_file: "p3.png",
        image_alt: "Valley scene",
        caption: "",
        image_fit: "cover",
        audio_file: null,
      },
      {
        id: "p4",
        text: "Quietly asleep at dawn.",
        text_align: "left",
        font_size: "md",
        layout: "text-only",
        image_file: "p4-ignored.png",
        image_alt: "Should not render on text-only",
        caption: "",
        image_fit: "contain",
        audio_file: null,
      },
    ],
    assets: [],
    ...overrides,
  };
}

function mountReader(
  publication: Publication,
  extraProps: Partial<{ onEdit: (pageId?: string | null) => void; initialIndex: number; onIndexChange: (i: number) => void }> = {},
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const onBack = vi.fn();
  const app = mount(FlatReader, {
    target: host,
    props: { publication, onBack, ...extraProps },
  });
  flushSync();
  mounted.push({ app, host });
  return { host, onBack };
}

function installSpreadMatchMedia(matches = true) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("min-width") ? matches : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
}

function getNavButtons(host: HTMLElement) {
  const btns = host.querySelectorAll<HTMLButtonElement>(".reader-nav button");
  return { prev: btns[0], counter: btns[1], next: btns[2] };
}

function openToolsMenu(host: HTMLElement): HTMLElement {
  let menu = host.querySelector<HTMLElement>("#reader-tools-menu");
  if (!menu) {
    const toolsBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-topbar button")).find((b) =>
      b.textContent?.includes("Tools"),
    )!;
    toolsBtn.click();
    flushSync();
    menu = host.querySelector<HTMLElement>("#reader-tools-menu")!;
  }
  return menu;
}

function toolBtn(host: HTMLElement, label: string): HTMLButtonElement {
  const menu = openToolsMenu(host);
  return Array.from(menu.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === label,
  )!;
}

function openMarkers(host: HTMLElement): NodeListOf<HTMLButtonElement> {
  if (!host.querySelector(".quiet-markers")) {
    getNavButtons(host).counter.click();
    flushSync();
  }
  return host.querySelectorAll<HTMLButtonElement>(".quiet-markers .quiet-marker");
}

function goToMarker(host: HTMLElement, idx: number) {
  const markers = openMarkers(host);
  markers[idx].click();
  flushSync();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockedApi.getRuntimeMode.mockResolvedValue(true);
  mockedApi.readCoverImage.mockResolvedValue("data:image/png;base64,COVER");
  mockedApi.readPageImage.mockImplementation(async (_bookId, pageId) => {
    return `data:image/png;base64,PAGE_${pageId}`;
  });
  mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");
  mockedApi.listNarrationStatus.mockResolvedValue([]);
  mockedApi.getReaderState.mockResolvedValue([]);
  mockedApi.saveReaderState.mockImplementation(async (_id, pageKey, noteText, inkJson) => ({
    page_key: pageKey,
    note_text: noteText,
    ink_json: inkJson,
    updated_at: "1",
  }));
});

const origSpeechSynthesisDescriptor = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
const origUtteranceDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "SpeechSynthesisUtterance",
);

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.app);
    entry.host.remove();
  }
  localStorage.clear();
  vi.restoreAllMocks();
  if (origSpeechSynthesisDescriptor) {
    Object.defineProperty(window, "speechSynthesis", origSpeechSynthesisDescriptor);
  } else {
    Reflect.deleteProperty(window, "speechSynthesis");
  }
  if (origUtteranceDescriptor) {
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", origUtteranceDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "SpeechSynthesisUtterance");
  }
});

describe("FlatReader", () => {
  it("renders trim-true Cover page at index 0 with coverUri, cover_color, and Cover label", async () => {
    const pub = makePublication();
    const { host } = mountReader(pub);

    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Cover");
    const coverEl = host.querySelector(".reader-cover") as HTMLElement;
    expect(coverEl).not.toBeNull();
    expect(coverEl.getAttribute("style")).toContain("--cover-color: #2a5c4f");
    expect(coverEl.getAttribute("style")).toContain("--trim-aspect: 1 / 1");

    const { prev, next } = getNavButtons(host);
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    await vi.waitFor(() => {
      flushSync();
      const img = coverEl.querySelector(".reader-cover-art img") as HTMLImageElement | null;
      expect(img).not.toBeNull();
      expect(img?.src).toBe("data:image/png;base64,COVER");
      expect(img?.alt).toBe("An owl on a pine branch");
    });
    expect(mockedApi.readCoverImage).toHaveBeenCalledWith("pub-1");
  });

  it("navigates pages 1..N, applies all 4 layouts, suppresses art on text-only, uses single audio player, and disables Next at end", async () => {
    const pub = makePublication();
    const { host, onBack } = mountReader(pub);

    // Page 1: art-top
    getNavButtons(host).next.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 1 of 4");
    expect(host.querySelector(".reader-page.reader-layout-art-top")).not.toBeNull();
    expect(host.querySelector(".story-render h3")?.textContent).toBe("Night Sky");
    expect(host.querySelector(".story-render strong")?.textContent).toBe("velvet");
    expect(host.querySelector(".story-render em")?.textContent).toBe("flew");

    await vi.waitFor(() => {
      flushSync();
      const artImg = host.querySelector(".reader-art img");
      expect(artImg?.getAttribute("src")).toBe("data:image/png;base64,PAGE_p1");
      expect(artImg?.classList.contains("fit-cover")).toBe(true);
      const audioEl = host.querySelector("audio.reader-audio-hidden") as HTMLAudioElement | null;
      expect(audioEl).not.toBeNull();
      expect(audioEl?.getAttribute("src")).toBe("data:audio/wav;base64,UklGRg==");
      expect(audioEl?.hasAttribute("controls")).toBe(false);
    });

    const flow = host.querySelector(".screen-flow") as HTMLDivElement;
    expect(flow).not.toBeNull();
    expect(flow.scrollWidth).toBeLessThanOrEqual(flow.clientWidth);
    expect(flow.scrollLeft).toBe(0);

    // Toggle Auto-turn inside VoicePlayerBar and verify ended event advances to page 2
    const autoBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Auto-turn",
    )!;
    expect(autoBtn.getAttribute("aria-pressed")).toBe("false");
    autoBtn.click();
    flushSync();
    expect(autoBtn.getAttribute("aria-pressed")).toBe("true");
    host.querySelector("audio.reader-audio-hidden")?.dispatchEvent(new Event("ended"));
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");
    expect(host.querySelector(".reader-page.reader-layout-side-by-side")).not.toBeNull();

    // Page 3: full-bleed
    getNavButtons(host).next.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 3 of 4");
    expect(host.querySelector(".reader-page.reader-layout-full-bleed")).not.toBeNull();

    // Page 4: text-only (last page -> Next disabled, illustration suppressed)
    getNavButtons(host).next.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 4 of 4");
    const lastPage = host.querySelector(".reader-page.reader-layout-text-only")!;
    expect(lastPage).not.toBeNull();
    expect(lastPage.classList.contains("has-art")).toBe(false);
    expect(host.querySelector(".reader-art")).toBeNull();
    expect(mockedApi.readPageImage).not.toHaveBeenCalledWith("pub-1", "p4");
    expect(getNavButtons(host).next.disabled).toBe(true);

    openToolsMenu(host);
    // First Escape closes Tools menu; second Escape goes back.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    flushSync();
    expect(host.querySelector("#reader-tools-menu")).toBeNull();
    expect(onBack).not.toHaveBeenCalled();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  }, 15000);

  it("opens jump-to-page marker strip and renders captioned plates without printing alt text", async () => {
    const pub = makePublication();
    const { host } = mountReader(pub);

    const markers = openMarkers(host);
    expect(markers.length).toBe(5);
    expect(markers[0].getAttribute("aria-label")).toBe("Go to cover");
    expect(markers[0].classList.contains("is-current")).toBe(true);

    goToMarker(host, 3);
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 3 of 4");

    goToMarker(host, 1);
    expect(host.querySelector('.quiet-word[data-word-index="0"]')?.textContent).toBe("Night");
    expect(host.querySelector(".story-render strong")?.textContent).toBe("velvet");
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".reader-overlay-caption")?.textContent).toBe("Owl plate caption");
      expect(host.querySelector(".quiet-plate figcaption")).toBeNull();
    });

    // Page 2 has image_alt only (empty caption) -> must NOT print image_alt as a visible caption.
    goToMarker(host, 2);
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".quiet-plate img")?.getAttribute("alt")).toBe("River scene");
      expect(host.querySelector(".quiet-plate figcaption")).toBeNull();
      expect(host.querySelector(".reader-overlay-caption")).toBeNull();
    });
  });

  it("hides Study Notes in Kids mode and docks them in Advanced mode with notes first", () => {
    const { host: kidsHost } = mountReader(makePublication({ age_band: "4-7" }));
    expect(
      Array.from(kidsHost.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Notes"),
    ).toBeUndefined();
    expect(kidsHost.querySelector("#quiet-study-panel")).toBeNull();

    const { host: advHost, onBack } = mountReader(makePublication({ age_band: "14-18" }));
    const notesBtn = Array.from(advHost.querySelectorAll<HTMLButtonElement>(".reader-topbar button")).find(
      (b) => b.textContent?.trim() === "Notes",
    )!;
    expect(notesBtn).toBeTruthy();
    notesBtn.click();
    flushSync();

    const panel = advHost.querySelector("#quiet-study-panel.quiet-notes-docked")!;
    expect(panel).not.toBeNull();
    expect(panel.querySelector("#quiet-notes-input")).not.toBeNull();
    const area = panel.querySelector("#quiet-notes-input") as HTMLTextAreaElement;
    area.value = "Owl note";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(localStorage.getItem("pagemaster.notes.v1.pub-1.cover")).toBe("Owl note");

    // Turning pages flushes pending durable SQLite reader note save immediately.
    getNavButtons(advHost).next.click();
    flushSync();
    expect(mockedApi.saveReaderState).toHaveBeenCalledWith("pub-1", "cover", "Owl note", "[]");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    flushSync();
    expect(advHost.querySelector("#quiet-study-panel")).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
  });

  it("keeps open-book mounted during Annotate, toggles real themes, and hides controls with 'h'", () => {
    const pub = makePublication();
    const { host } = mountReader(pub, { initialIndex: 1 });

    toolBtn(host, "Annotate").click();
    flushSync();
    expect(host.querySelector(".quiet-open-book")).not.toBeNull();
    expect(host.querySelector(".quiet-ink.is-live")).not.toBeNull();
    expect(host.querySelector(".quiet-ink-bar")).not.toBeNull();
    const doneBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".quiet-ink-bar button")).find(
      (b) => b.textContent?.trim() === "Done",
    )!;
    doneBtn.click();
    flushSync();
    expect(host.querySelector(".quiet-ink.is-live")).toBeNull();

    toolBtn(host, "A+").click();
    flushSync();
    expect(host.querySelector(".quiet-scale-label")?.textContent?.trim()).toBe("110%");
    expect(localStorage.getItem("pagemaster.readerSettings.v1")).toContain('"typeScale":1.1');

    toolBtn(host, "Dark").click();
    flushSync();
    expect(host.querySelector(".quiet-reader-shell.theme-dark")).not.toBeNull();
    expect(host.querySelector(".quiet-desk.desk-dark")).not.toBeNull();
    expect(localStorage.getItem("pagemaster.readerSettings.v1")).toContain('"deskTheme":"dark"');

    // Keyboard 'h' hides top and bottom controls and reveals Show controls pill.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", cancelable: true }));
    flushSync();
    expect(host.querySelector(".reader-topbar")).toBeNull();
    expect(host.querySelector(".reader-bottom-bar")).toBeNull();
    const showPill = host.querySelector<HTMLButtonElement>(".reader-show-controls-pill")!;
    expect(showPill).not.toBeNull();
    showPill.click();
    flushSync();
    expect(host.querySelector(".reader-topbar")).not.toBeNull();
    expect(host.querySelector(".reader-bottom-bar")).not.toBeNull();
  });

  it("passes current page ID to Open Builder and preserves initialIndex", () => {
    const pub = makePublication();
    const onIndexChange = vi.fn();
    const onEdit = vi.fn();
    const { host } = mountReader(pub, { initialIndex: 2, onIndexChange, onEdit });

    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");
    toolBtn(host, "Open Builder").click();
    flushSync();
    expect(onEdit).toHaveBeenCalledWith("p2");
  });

  it("keeps all source word anchors in vertical-only bounded flow with zero horizontal paging", async () => {
    const pub = makePublication();
    pub.pages[0].text = Array.from({ length: 600 }, (_, i) => "word" + i).join(" ");
    const { host } = mountReader(pub);
    getNavButtons(host).next.click();
    flushSync();
    await vi.waitFor(() => expect(host.querySelectorAll(".quiet-word").length).toBe(600));
    const flow = host.querySelector(".screen-flow") as HTMLDivElement;
    Object.defineProperties(flow, {
      clientWidth: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 184 },
      scrollWidth: { configurable: true, value: 400 },
      scrollTop: { configurable: true, writable: true, value: 120 },
    });
    flow.dispatchEvent(new Event("scroll"));
    flushSync();
    const maxArt = Number.parseFloat(flow.style.getPropertyValue("--screen-art-height"));
    expect(maxArt).toBeGreaterThan(0);
    expect(maxArt).toBeLessThan(184);
    expect(flow.scrollWidth).toBeLessThanOrEqual(flow.clientWidth);
    expect(flow.scrollLeft).toBe(0);
    expect(host.querySelectorAll(".quiet-word").length).toBe(600);
    expect(host.querySelector(".quiet-word[data-word-index='599']")?.textContent).toBe("word599");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    flushSync();
    await vi.waitFor(() => expect(flow.scrollTop).toBe(0));
    expect(flow.scrollLeft).toBe(0);
    expect(host.querySelector(".reader-count")?.textContent).toContain("Page 2 of 4");
  }, 15000);

  it("resolves initial listNarrationStatus race, preserves playbackRate, and skips status in normal mode", async () => {
    let resolveStatus!: (rows: any[]) => void;
    mockedApi.listNarrationStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const { host } = mountReader(makePublication(), { initialIndex: 1 });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();
    });

    const playBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Play",
    )!;
    playBtn.focus();
    expect(document.activeElement).toBe(playBtn);

    resolveStatus([
      {
        page_id: "p1",
        position: 1,
        has_audio: true,
        source_kind: "kokoro-offline-tts",
        voice_name: "kokoro:af_heart",
        speech_rate: 0,
        is_stale: false,
        freshness: "current",
        timings_json: JSON.stringify({
          version: 1,
          mode: "exact",
          durationMs: 1200,
          cues: [{ i: 0, s: 0, e: 200, word: "Night", sourceStart: 0, sourceEnd: 5 }],
        }),
      },
    ]);

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".narration-sync-badge")?.textContent?.trim()).toBe("Word sync");
    });
    expect(document.activeElement).toBe(playBtn);

    openToolsMenu(host);
    const audio = host.querySelector("audio.reader-audio-hidden") as HTMLAudioElement;
    const speedSelect = host.querySelector(".reader-speed-select") as HTMLSelectElement;
    speedSelect.value = "1.15";
    speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    audio.playbackRate = 1;
    audio.dispatchEvent(new Event("loadedmetadata"));
    expect(audio.playbackRate).toBe(1.15);
    audio.playbackRate = 1;
    audio.dispatchEvent(new Event("play"));
    expect(audio.playbackRate).toBe(1.15);
  });

  it("skips listNarrationStatus cleanly in normal mode", async () => {
    mockedApi.getRuntimeMode.mockResolvedValueOnce(false);
    const { host } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();
    });
    expect(mockedApi.listNarrationStatus).not.toHaveBeenCalled();
  });
});

interface FakeUtterance {
  text: string;
  onboundary: ((ev: { charIndex: number }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

function installFakeSpeech() {
  const spoken: FakeUtterance[] = [];
  class MockUtterance {
    text: string;
    onboundary: ((ev: { charIndex: number }) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  const cancel = vi.fn();
  const speak = vi.fn((u: FakeUtterance) => {
    spoken.push(u);
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    writable: true,
    value: MockUtterance,
  });
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    writable: true,
    value: { speak, cancel },
  });
  return { spoken, speak, cancel };
}

describe("FlatReader narration integration", () => {
  it("shows honest missing-audio, load-failed, playback-failed, and speech-unavailable alerts", async () => {
    mockedApi.readPageAudio.mockResolvedValueOnce(null);
    const { host: h2 } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(h2.querySelector('[role="alert"]')?.textContent?.toLowerCase()).toContain("missing");
    });

    mockedApi.readPageAudio.mockRejectedValueOnce(new Error("Disk read error"));
    const { host: h3 } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(h3.querySelector('[role="alert"]')?.textContent).toContain("Disk read error");
    });

    vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValueOnce(new Error("Audio codec blocked"));
    const { host: h4 } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(h4.querySelector("audio.reader-audio-hidden")).not.toBeNull();
      expect(h4.querySelector('.reader-voice-compact button[aria-label="Play narration"]')).not.toBeNull();
    });
    (h4.querySelector('.reader-voice-compact button[aria-label="Play narration"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      flushSync();
      expect(h4.querySelector('[role="alert"]')?.textContent).toContain("Audio codec blocked");
    });

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    // Without Kokoro/recorded audio, tapping a word never silently falls back to Device Voice.
    const { host: h5 } = mountReader(makePublication(), { initialIndex: 2 });
    await vi.waitFor(() => {
      flushSync();
      expect(h5.querySelector('.quiet-word[data-word-index="0"]')).not.toBeNull();
    });
    expect(h5.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("No Kokoro audio");
    expect(h5.textContent).not.toContain("Device Voice");
    (h5.querySelector('.quiet-word[data-word-index="0"]') as HTMLElement).click();
    flushSync();
    expect(h5.querySelector(".quiet-word.is-active-word")).toBeNull();
  });

  it("never silently triggers Device Voice playback when recorded Kokoro audio is absent", async () => {
    const speech = installFakeSpeech();
    const onEdit = vi.fn();
    const { host } = mountReader(makePublication(), { initialIndex: 2, onEdit });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector('.quiet-word[data-word-index="0"]')).not.toBeNull();
    });

    expect(host.querySelector('.reader-voice-compact button[aria-label="Play with device voice"]')).toBeNull();
    expect(host.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("No Kokoro audio");
    (host.querySelector('.quiet-word[data-word-index="0"]') as HTMLElement).click();
    flushSync();
    expect(speech.speak).not.toHaveBeenCalled();

    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Add narration",
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();
    expect(onEdit).toHaveBeenCalledWith("p2");
  });

  it("keeps recorded Kokoro audio isolated and does not switch to Device Voice when Follow-along is off", async () => {
    const speech = installFakeSpeech();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { host } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();
    });

    const getPlayBtn = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find((b) => {
        const t = b.textContent?.trim();
        return t === "Play" || t === "Pause";
      })!;

    getPlayBtn().click();
    await vi.waitFor(() => {
      flushSync();
      expect(playSpy).toHaveBeenCalledTimes(1);
      expect(getPlayBtn().textContent?.trim()).toBe("Pause");
    });

    const followBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Follow-along",
    )!;
    followBtn.click();
    flushSync();

    (host.querySelector('.quiet-word[data-word-index="0"]') as HTMLElement).click();
    flushSync();
    expect(speech.speak).not.toHaveBeenCalled();
  });

  it("supports pause without reset and stop with currentTime reset to 0", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { host } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();
    });

    const audio = host.querySelector("audio.reader-audio-hidden") as HTMLAudioElement;
    const getBtn = (label: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
        (b) => b.textContent?.trim() === label,
      )!;

    getBtn("Play").click();
    await vi.waitFor(() => {
      flushSync();
      expect(getBtn("Pause")).toBeTruthy();
    });

    audio.currentTime = 4.2;
    pauseSpy.mockClear();
    getBtn("Pause").click();
    flushSync();
    expect(pauseSpy).toHaveBeenCalled();
    expect(audio.currentTime).toBe(4.2);

    getBtn("Play").click();
    await vi.waitFor(() => {
      flushSync();
      expect(getBtn("Stop")).toBeTruthy();
    });
    pauseSpy.mockClear();
    getBtn("Stop").click();
    flushSync();
    expect(pauseSpy).toHaveBeenCalled();
    expect(audio.currentTime).toBe(0);
  });

  it("ignores stale async page audio loads and does not invoke Device Voice on word tap", async () => {
    const speech = installFakeSpeech();
    let resolvePage1Audio!: (v: string | null) => void;
    mockedApi.readPageAudio.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePage1Audio = resolve;
        }),
    );

    const { host } = mountReader(makePublication());
    goToMarker(host, 1);
    goToMarker(host, 2);

    resolvePage1Audio("data:audio/wav;base64,STALE_P1");
    await new Promise((r) => setTimeout(r, 10));
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");
    expect(host.querySelector("audio.reader-audio-hidden")).toBeNull();

    (host.querySelector('.quiet-word[data-word-index="0"]') as HTMLElement).click();
    flushSync();
    expect(speech.spoken.length).toBe(0);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("displays stale and unverified narration freshness notices", async () => {
    mockedApi.listNarrationStatus.mockResolvedValueOnce([
      {
        page_id: "p1",
        position: 1,
        has_audio: true,
        source_kind: "recorded",
        voice_name: "",
        speech_rate: 0,
        is_stale: true,
        freshness: "stale",
      },
    ]);
    const { host: hStale } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hStale.textContent?.toLowerCase()).toContain("out of date");
    });

    mockedApi.listNarrationStatus.mockResolvedValueOnce([
      {
        page_id: "p1",
        position: 1,
        has_audio: true,
        source_kind: "unverified",
        voice_name: "",
        speech_rate: 0,
        is_stale: false,
        freshness: "unverified",
      },
    ]);
    const { host: hUnv } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hUnv.textContent?.toLowerCase()).toContain("unverified");
    });
  });

  it("keeps wrap-art opt-in (false by default), keeps stable label 'Wrap text around art', and persists toggle", async () => {
    const pub = makePublication();
    const { host } = mountReader(pub, { initialIndex: 1 });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".quiet-sheet")?.classList.contains("wrap-art")).toBe(false);
    });

    const toggleBtn = toolBtn(host, "Wrap text around art");
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    toggleBtn.click();
    flushSync();
    expect(host.querySelector(".quiet-sheet")?.classList.contains("wrap-art")).toBe(true);
    expect(toggleBtn.textContent?.trim()).toBe("Wrap text around art");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("pagemaster.readerSettings.v1")).toContain('"wrapArt":true');

    // Reopening reader preserves persisted wrapArt: true
    const { host: hReopen } = mountReader(pub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hReopen.querySelector(".quiet-sheet")?.classList.contains("wrap-art")).toBe(true);
    });
    expect(toolBtn(hReopen, "Wrap text around art").getAttribute("aria-pressed")).toBe("true");
  });

  it("renders a single shared full-bleed backdrop when facing pages share image_file OR identical image bytes", async () => {
    installSpreadMatchMedia(true);
    const sharedIdPub = makePublication({
      pages: [
        { ...makePublication().pages[0], id: "sp1", image_file: "spread-01.png", caption: "Left caption" },
        { ...makePublication().pages[1], id: "sp2", image_file: "spread-01.png", caption: "Right caption" },
      ],
    });
    mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,SHARED_ID");
    const { host: hId } = mountReader(sharedIdPub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hId.querySelector(".quiet-open-book.is-shared-spread-art")).not.toBeNull();
      expect(hId.querySelectorAll(".spread-shared-backdrop img").length).toBe(1);
    });
    expect(hId.querySelectorAll(".quiet-plate").length).toBe(0);
    expect(hId.querySelectorAll(".quiet-companion-plate").length).toBe(0);
    expect(hId.querySelector(".reader-text-block")?.textContent).toContain("velvet");
    expect(hId.querySelector(".quiet-companion-prose")?.textContent).toContain("Two friends by the river.");
    expect(hId.querySelector(".reader-overlay-caption")?.textContent?.trim()).toBe("Left caption");
    expect(hId.querySelector(".quiet-companion-overlay-caption")?.textContent?.trim()).toBe("Right caption");

    // Different filenames (e.g. cow-04-v3-p01 vs p02) returning byte-identical URI
    const sameBytesPub = makePublication({
      pages: [
        { ...makePublication().pages[0], id: "sb1", image_file: "p01-a.png" },
        { ...makePublication().pages[1], id: "sb2", image_file: "p02-b.png" },
      ],
    });
    mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,IDENTICAL_BYTES");
    const { host: hBytes } = mountReader(sameBytesPub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hBytes.querySelector(".quiet-open-book.is-shared-spread-art")).not.toBeNull();
      expect(hBytes.querySelectorAll(".spread-shared-backdrop img").length).toBe(1);
    });
    expect(hBytes.querySelectorAll(".quiet-plate").length).toBe(0);
    expect(hBytes.querySelectorAll(".quiet-companion-plate").length).toBe(0);
  });

  it("uses full-bleed per page for picture books with differing images, and keeps calm reflow for chapter/adult books", async () => {
    installSpreadMatchMedia(true);
    const picPub = makePublication();
    const { host: hPic } = mountReader(picPub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hPic.querySelector(".quiet-sheet.is-picture-full-bleed")).not.toBeNull();
      expect(hPic.querySelector(".quiet-companion-sheet.is-picture-full-bleed")).not.toBeNull();
    });
    expect(hPic.querySelector(".quiet-open-book.is-shared-spread-art")).toBeNull();
    expect(hPic.querySelector(".reader-overlay-caption")?.textContent?.trim()).toBe("Owl plate caption");
    expect(hPic.querySelector(".quiet-plate figcaption")).toBeNull();

    const adultPub = makePublication({
      age_band: "14-18",
      pages: [
        { ...makePublication().pages[0], id: "ad1", layout: "art-top" },
        { ...makePublication().pages[1], id: "ad2", layout: "art-top" },
      ],
    });
    const { host: hAdult } = mountReader(adultPub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hAdult.querySelector(".quiet-plate img")).not.toBeNull();
    });
    expect(hAdult.querySelector(".quiet-sheet.is-picture-full-bleed")).toBeNull();
    expect(hAdult.querySelector(".quiet-companion-sheet.is-picture-full-bleed")).toBeNull();
    expect(hAdult.querySelector(".quiet-plate figcaption")?.textContent?.trim()).toBe("Owl plate caption");
  });

  it("handles missing art and long text at 140% zoom without broken images or truncated words", async () => {
    installSpreadMatchMedia(true);
    const noArtPub = makePublication({
      pages: [
        { ...makePublication().pages[0], id: "na1", image_file: null, layout: "art-top" },
        { ...makePublication().pages[1], id: "na2", image_file: null, layout: "art-top" },
      ],
    });
    const { host: hNoArt } = mountReader(noArtPub, { initialIndex: 1 });
    expect(hNoArt.querySelector(".quiet-sheet.is-picture-full-bleed")).toBeNull();
    expect(hNoArt.querySelector(".quiet-plate img")).toBeNull();
    expect(hNoArt.querySelector(".reader-text-block")?.textContent).toContain("velvet");

    const longText =
      "Every lantern along the garden path shone warm and bright across the mossy stones as the gentle evening breeze carried laughter from the porch to the quiet willow tree near the brook, where tiny silver ripples danced beneath the twilight sky and reminded everyone that kindness makes room for every guest at the table. TAIL_MARKER_END";
    const longPub = makePublication({
      pages: [
        { ...makePublication().pages[0], id: "lt1", text: longText, image_file: "shared.png" },
        { ...makePublication().pages[1], id: "lt2", text: "Second page.", image_file: "shared.png" },
      ],
    });
    mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,LONG_SHARED");
    const { host: hLong } = mountReader(longPub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(hLong.querySelector(".quiet-open-book.is-shared-spread-art")).not.toBeNull();
    });
    const incBtn = toolBtn(hLong, "A+");
    for (let i = 0; i < 4; i += 1) {
      incBtn.click();
      flushSync();
    }
    expect(hLong.querySelector(".quiet-scale-label")?.textContent?.trim()).toBe("140%");
    const style = hLong.querySelector(".quiet-open-book")?.getAttribute("style") ?? "";
    expect(style).toContain("--quiet-scale: 1.61");
    expect(hLong.querySelector(".reader-text-block")?.textContent).toContain("TAIL_MARKER_END");
  });

  it("renders a two-page open-book spread, turns full spreads on Next, and persists bookmark resume", async () => {
    installSpreadMatchMedia(true);
    const pub = makePublication();
    const { host } = mountReader(pub, { initialIndex: 1 });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".quiet-open-book")).not.toBeNull();
      expect(host.querySelector(".quiet-sheet.is-left-leaf")).not.toBeNull();
      const comp = host.querySelector(".quiet-companion-sheet.is-right") as HTMLButtonElement | null;
      expect(comp).not.toBeNull();
      expect(comp?.textContent).toContain("Two friends by the river.");
      expect(comp?.querySelector(".quiet-word")).toBeNull();
    });

    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Pages 1–2 of 4");
    // Next turns full spread: (1-2) -> (3-4)
    getNavButtons(host).next.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Pages 3–4 of 4");
    expect(getNavButtons(host).next.disabled).toBe(true);

    // Clicking Prev returns to (1-2)
    getNavButtons(host).prev.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Pages 1–2 of 4");

    // Reopening from cover resumes saved bookmark with Restart from Cover action
    const { host: hResume } = mountReader(pub);
    await vi.waitFor(() => {
      flushSync();
      expect(hResume.querySelector(".reader-resume-banner")).not.toBeNull();
    });
    expect(hResume.querySelector(".reader-resume-banner")?.textContent).toContain("Restart from Cover");

    const threePagePub = makePublication({ pages: pub.pages.slice(0, 3) });
    const { host: h3 } = mountReader(threePagePub, { initialIndex: 3 });
    expect(h3.querySelector(".quiet-companion-sheet.quiet-verso-leaf")).not.toBeNull();
  });

  it("enforces overflow hidden on reader leaves (no internal scrollbars) and exposes progress % in aria-label", async () => {
    installSpreadMatchMedia(true);
    const fs = await import("node:fs");
    const path = await import("node:path");
    const readerCss = fs.readFileSync(path.resolve("src/styles/reader.css"), "utf8");
    const appCss = fs.readFileSync(path.resolve("src/app.css"), "utf8");
    expect(readerCss).toMatch(/\.quiet-sheet\.screen-page\s+\.screen-flow\s*\{[^}]*overflow-y:\s*hidden/);
    expect(readerCss).toMatch(/\.quiet-companion-sheet\s*\{[^}]*overflow:\s*hidden/);
    expect(appCss).toMatch(/\.story-render p:last-child/);
    expect(appCss).toMatch(/\.quiet-companion-p\{display:block;line-height:1\.7;margin:0 0 \.7rem\}/);

    const pub = makePublication();
    const { host } = mountReader(pub, { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      const countBtn = host.querySelector(".reader-count");
      expect(countBtn?.getAttribute("aria-label")).toMatch(/Pages 1–2 of 4,\s*25% through book/);
    });
  });
});
