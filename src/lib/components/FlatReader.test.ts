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
      expect(artImg?.classList.contains("fit-contain")).toBe(true);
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

  it("removes Open Builder from ordinary reading controls while preserving initialIndex and narration jump", () => {
    const pub = makePublication();
    const onIndexChange = vi.fn();
    const onEdit = vi.fn();
    const { host } = mountReader(pub, { initialIndex: 2, onIndexChange, onEdit });

    expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");
    expect(toolBtn(host, "Open Builder")).toBeUndefined();
    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Add narration",
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();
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

  it("resolves initial local listNarrationStatus race and preserves playbackRate", async () => {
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

  it("reads narration metadata in the normal local reader", async () => {
    mockedApi.getRuntimeMode.mockResolvedValueOnce(false);
    const { host } = mountReader(makePublication(), { initialIndex: 1 });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();
    });
    expect(mockedApi.listNarrationStatus).toHaveBeenCalledWith("pub-1");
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
    expect(h5.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("No recorded narration");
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
    expect(host.querySelector(".voice-source-pill")?.textContent?.trim()).toBe("No recorded narration");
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

  it("keeps recorded Kokoro audio isolated and does not fake Follow-along without exact timings", async () => {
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
    expect(followBtn.disabled).toBe(true);
    expect(followBtn.getAttribute("aria-pressed")).toBe("false");
    followBtn.click();
    flushSync();

    (host.querySelector('.quiet-word[data-word-index="0"]') as HTMLElement).click();
    flushSync();
    expect(speech.speak).not.toHaveBeenCalled();
  });

  it("follows measured phrases using playback time and never highlights guessed words", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    mockedApi.getRuntimeMode.mockResolvedValueOnce(false);
    const publication=makePublication();
    publication.pages[0].text="Café.\n\nMoon!";
    mockedApi.listNarrationStatus.mockResolvedValueOnce([{
      page_id:"p1",position:1,has_audio:true,source_kind:"kokoro-offline-tts",voice_name:"kokoro:af_heart",
      speech_rate:0,is_stale:false,freshness:"current",
      timings_json:JSON.stringify({version:1,mode:"measured-segments",sampleRate:24000,durationMs:300,
        timingSource:"separate local Kokoro phrases concatenated at measured PCM frame boundaries",
        segments:[
          {i:0,text:"Café.",sourceStart:0,sourceEnd:6,startSample:0,endSample:2400},
          {i:1,text:"Moon!",sourceStart:8,sourceEnd:13,startSample:2400,endSample:7200},
        ]})
    }]);
    const {host}=mountReader(publication,{initialIndex:1});
    await vi.waitFor(()=>{flushSync();expect(host.querySelector("audio.reader-audio-hidden")).not.toBeNull();});
    const audio=host.querySelector<HTMLAudioElement>("audio.reader-audio-hidden")!;
    Object.defineProperty(audio,"duration",{configurable:true,value:0.3});
    audio.dispatchEvent(new Event("loadedmetadata"));
    await vi.waitFor(()=>{flushSync();expect(host.querySelector(".narration-sync-badge")?.textContent?.trim()).toBe("Measured phrase sync");});
    const play=Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(b=>b.textContent?.trim()==="Play")!;
    play.click();
    await vi.waitFor(()=>{flushSync();expect(host.querySelector(".voice-segment-readalong")?.textContent?.trim()).toBe("Café.");});
    audio.currentTime=0.1;audio.dispatchEvent(new Event("timeupdate"));
    flushSync();
    expect(host.querySelector(".voice-segment-readalong")?.textContent?.trim()).toBe("Moon!");
    expect(host.querySelector(".quiet-word.is-active-word")).toBeNull();
    const follow=Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(b=>b.textContent?.trim()==="Follow-along")!;
    follow.click();flushSync();expect(host.querySelector(".voice-segment-readalong")).toBeNull();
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
    expect(hBytes.querySelector(".quiet-open-book.is-separate-spread-copy")).not.toBeNull();
    expect(hBytes.querySelectorAll(".quiet-plate").length).toBe(0);
    expect(hBytes.querySelectorAll(".quiet-companion-plate").length).toBe(0);
  });

  it("contains text-bearing full-bleed art and animates only real forward/backward spread turns", async () => {
    installSpreadMatchMedia(true);
    const pub=makePublication({pages:makePublication().pages.map(p=>({...p,layout:"full-bleed",image_fit:"contain",text_align:"left",font_size:"md"}))});
    const {host}=mountReader(pub,{initialIndex:1});
    const spread=()=>host.querySelector<HTMLElement>(".quiet-open-book")!;
    const waitBoth=()=>vi.waitFor(()=>{
      flushSync();
      expect(host.querySelectorAll(".quiet-open-book").length).toBe(1);
      expect(host.querySelector(".quiet-sheet.is-picture-full-bleed .reader-text-block")).not.toBeNull();
      expect(host.querySelector(".quiet-companion-sheet.is-picture-full-bleed .quiet-companion-prose")).not.toBeNull();
      expect(host.querySelector(".quiet-sheet.is-contain-plate")).not.toBeNull();
      expect(host.querySelector(".quiet-companion-sheet.is-contain-plate")).not.toBeNull();
    });
    await waitBoth();
    const original=spread();
    expect(spread().getAttribute("data-page-turn")).toBeNull();
    host.querySelector<HTMLButtonElement>(".quiet-companion-sheet")!.click();flushSync();
    await waitBoth();
    expect(spread()).toBe(original);
    expect(spread().getAttribute("data-page-turn")).toBeNull();
    expect(host.querySelector(".quiet-sheet")?.getAttribute("aria-label")).toBe("Page 2 of 4");
    getNavButtons(host).next.click();flushSync();
    await waitBoth();
    expect(spread()).toBe(original);
    expect(spread().dataset.pageTurn).toBe("a");
    expect(spread().dataset.turnDirection).toBe("forward");
    expect(host.querySelector(".quiet-sheet")?.getAttribute("aria-label")).toBe("Page 3 of 4");
    getNavButtons(host).prev.click();flushSync();
    await waitBoth();
    expect(spread()).toBe(original);
    expect(spread().dataset.pageTurn).toBe("b");
    expect(spread().dataset.turnDirection).toBe("backward");
    expect(host.querySelector(".quiet-sheet")?.getAttribute("aria-label")).toBe("Page 1 of 4");
    toolBtn(host,"Dark").click();flushSync();
    expect(host.querySelector(".quiet-reader-shell.theme-dark")).not.toBeNull();
    expect(spread().dataset.pageTurn).toBe("b");
    getNavButtons(host).next.click();flushSync();
    await waitBoth();
    expect(spread().dataset.pageTurn).toBe("a");
    expect(spread().dataset.turnDirection).toBe("forward");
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
    await vi.waitFor(() => {
      flushSync();
      expect(hPic.querySelector(".quiet-sheet.is-contain-plate .quiet-plate img.fit-contain")).not.toBeNull();
      expect(hPic.querySelector(".quiet-companion-sheet.is-contain-plate img")).not.toBeNull();
    });
    expect(hPic.querySelector(".quiet-companion-sheet.is-contain-plate")).not.toBeNull();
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
    expect(hNoArt.querySelector(".reader-edition-label")?.textContent).toBe("Text-only edition");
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

  it("commits one turn only for an uninterrupted single-finger swipe", async () => {
    installSpreadMatchMedia(false);
    const { host } = mountReader(makePublication(), { initialIndex: 1 });
    const sheet = () => host.querySelector<HTMLElement>(".screen-page")!;
    await vi.waitFor(() => expect(sheet()?.getAttribute("aria-label")).toBe("Page 1 of 4"));
    mockedApi.saveReaderState.mockClear();
    const finger = (identifier: number, clientX: number) => ({ identifier, clientX, clientY: 100 });
    const a = finger(7, 400);
    const b = finger(9, 180);
    const end = finger(7, 220);
    const touch = (type: string, touches: typeof a[], changed: typeof a) => {
      sheet().dispatchEvent(Object.assign(new Event(type, { bubbles: true }), {
        touches, changedTouches: [changed],
      }));
      flushSync();
    };
    touch("touchstart", [a], a);
    touch("touchstart", [a, b], b);
    touch("touchend", [a], b);
    touch("touchend", [], a);
    touch("touchstart", [a], a);
    touch("touchcancel", [], a);
    touch("touchend", [], end);
    touch("touchstart", [a], a);
    window.dispatchEvent(new Event("blur"));
    touch("touchend", [], end);
    expect(mockedApi.saveReaderState).not.toHaveBeenCalled();
    expect(sheet().getAttribute("aria-label")).toBe("Page 1 of 4");

    touch("touchstart", [a], a);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    flushSync();
    touch("touchend", [], end);
    expect(sheet().getAttribute("aria-label")).toBe("Page 2 of 4");
    touch("touchstart", [a], a);
    touch("touchend", [], end);
    expect(sheet().getAttribute("aria-label")).toBe("Page 3 of 4");
    expect(mockedApi.saveReaderState.mock.calls.map(call => JSON.parse(call[2]).pageId))
      .toEqual(["p2", "p3"]);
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

  it("shows Loading narration… while audio loads, retries cleanly on error, and advances left→right in spread mode", async () => {
    installSpreadMatchMedia(true);
    let rejectFirst!: (err: Error) => void;
    mockedApi.readPageAudio.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectFirst = rej;
        }),
    );
    const pub = makePublication({
      pages: [
        { ...makePublication().pages[0], id: "p1", audio_file: "p1.wav" },
        { ...makePublication().pages[1], id: "p2", audio_file: "p2.wav" },
        { ...makePublication().pages[2], id: "p3", audio_file: "p3.wav" },
      ],
    });
    const { host } = mountReader(pub, { initialIndex: 1 });
    expect(host.querySelector(".voice-source-loading")?.textContent).toContain("Loading narration");
    expect(host.textContent).not.toContain("No recorded narration");

    rejectFirst(new Error("Temporary read failure"));
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".voice-source-error")?.textContent).toContain("Narration load failed");
    });

    mockedApi.readPageAudio.mockResolvedValueOnce("data:audio/wav;base64,RETRY_OK");
    const retryBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Retry loading narration"]')!;
    retryBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("audio.reader-audio-hidden")?.getAttribute("src")).toBe(
        "data:audio/wav;base64,RETRY_OK",
      );
    });

    // Enable Auto-turn on spread (p1, p2): finishing p1 focuses p2 without turning the spread,
    // starts playing p2, and finishing p2 turns to spread (p3).
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const autoBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
      (b) => b.textContent?.trim() === "Auto-turn",
    )!;
    autoBtn.click();
    flushSync();

    mockedApi.readPageAudio.mockResolvedValueOnce("data:audio/wav;base64,P2_AUDIO");
    host.querySelector("audio.reader-audio-hidden")?.dispatchEvent(new Event("ended"));
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".quiet-sheet")?.getAttribute("aria-label")).toBe("Page 2 of 3");
      expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Pages 1–2 of 3");
      expect(playSpy).toHaveBeenCalledTimes(1);
    });

    mockedApi.readPageAudio.mockResolvedValueOnce("data:audio/wav;base64,P3_AUDIO");
    host.querySelector("audio.reader-audio-hidden")?.dispatchEvent(new Event("ended"));
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".quiet-sheet")?.getAttribute("aria-label")).toBe("Page 3 of 3");
      expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 3 of 3");
    });
  });

  it("preserves an interior word on resume, dismissal and explicit return from the cover", async () => {
    installSpreadMatchMedia(true);
    const pub = makePublication();
    pub.pages[1].text = Array.from({ length: 160 }, (_, i) => `unit${i}`).join(" ");
    const key = `pagemaster.bookmark.v1.${pub.id}`;
    const saved = { version: 1, pageId: pub.pages[1].id, pagePosition: 2, wordIndex: 125, updatedAt: 5000 };
    localStorage.setItem(key, JSON.stringify(saved));
    const { host } = mountReader(pub);
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".reader-resume-banner")).not.toBeNull();
    });
    const action = (name: string) => {
      const btn = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === name);
      expect(btn).toBeDefined();
      btn!.click();
      flushSync();
    };
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(saved);
    action("Restart from Cover");
    expect(JSON.parse(localStorage.getItem(key)!).pagePosition).toBe(0);
    action("Resume Page 2");
    const restored = JSON.parse(localStorage.getItem(key)!);
    expect(restored).toMatchObject({ pageId: saved.pageId, pagePosition: 2, wordIndex: 125 });
    expect(mockedApi.saveReaderState).toHaveBeenCalledWith(pub.id, "pm-bookmark", JSON.stringify(restored), "[]");
    const reopened = mountReader(pub);
    await vi.waitFor(() => {
      flushSync();
      expect(reopened.host.querySelector(".reader-resume-banner")).not.toBeNull();
    });
    const dismiss = reopened.host.querySelectorAll<HTMLButtonElement>(".reader-resume-actions button")[1];
    dismiss.click();
    flushSync();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(restored);
  });

  it("prefers newer local bookmark over stale DB row and never auto-jumps after user navigates during async load", async () => {
    installSpreadMatchMedia(false);
    const pub = makePublication();
    // Stale DB bookmark at p1 (t=1000) vs newer local bookmark at p3 (t=5000)
    localStorage.setItem(
      `pagemaster.bookmark.v1.${pub.id}`,
      JSON.stringify({ version: 1, pageId: "p3", pagePosition: 3, wordIndex: 0, updatedAt: 5000 }),
    );
    mockedApi.getReaderState.mockResolvedValueOnce([
      {
        page_key: "pm-bookmark",
        note_text: JSON.stringify({
          version: 1,
          pageId: "p1",
          pagePosition: 1,
          wordIndex: 0,
          updatedAt: 1000,
        }),
        ink_json: "[]",
        updated_at: "1000",
      },
    ]);
    const { host } = mountReader(pub);
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 3 of 4");
    });

    // If user already turned a page before async getReaderState finishes, never jump them back!
    let resolveState!: (rows: any[]) => void;
    mockedApi.getReaderState.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveState = res;
        }),
    );
    localStorage.clear();
    const { host: navHost } = mountReader(pub);
    getNavButtons(navHost).next.click();
    flushSync();
    getNavButtons(navHost).next.click();
    flushSync();
    expect(navHost.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");

    resolveState([
      {
        page_key: "pm-bookmark",
        note_text: JSON.stringify({
          version: 1,
          pageId: "p1",
          pagePosition: 1,
          wordIndex: 0,
          updatedAt: 999999,
        }),
        ink_json: "[]",
        updated_at: "999999",
      },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    flushSync();
    expect(navHost.querySelector(".reader-count")?.textContent?.trim()).toBe("Page 2 of 4");
  });
});

import type { ReaderTurnMetric } from "../readerPagination";

// ---------------------------------------------------------------------------------------------
// ShadowAlly Bugfix Regressions
//
// These tests only use FlatReader's public props plus the mocked ../api module, so they can be
// run unchanged against the unpatched preimage (they must fail there) and the patched postimage.
// jsdom has no layout, so a deterministic fake layout is installed: every element reports a
// 1200x700 box, and the offscreen pagination probe reports 10px per word (a probe holding more
// than 15 words is "too tall" for any leaf), so a 30-word page splits into exactly [0,15) [15,30).
// ---------------------------------------------------------------------------------------------

type BugfixPage = Publication["pages"][number];

function makeBugfixPage(id: string, wordCount: number, audio = false): BugfixPage {
  return {
    id,
    text: Array.from({ length: wordCount }, (_, i) => `w${i}`).join(" "),
    text_align: "left",
    font_size: "md",
    layout: "art-top",
    image_file: `${id}.png`,
    image_alt: `Art ${id}`,
    caption: "",
    image_fit: "cover",
    audio_file: audio ? `${id}.wav` : null,
  };
}

function installFakeLayout() {
  const proto = Element.prototype;
  const origWidth = Object.getOwnPropertyDescriptor(proto, "clientWidth");
  const origHeight = Object.getOwnPropertyDescriptor(proto, "clientHeight");
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 700 });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const inProbe = Boolean(this.parentElement?.classList.contains("quiet-measure-probe"));
    const words = inProbe ? (this.textContent ?? "").trim().split(/\s+/).filter(Boolean).length : 0;
    const height = inProbe ? (words <= 15 ? words * 10 : 1000) : 0;
    const width = inProbe ? 560 : 0;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect;
  });
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  const fontListeners: Array<() => void> = [];
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      ready: Promise.resolve(),
      addEventListener: (type: string, cb: () => void) => {
        if (type === "loadingdone") fontListeners.push(cb);
      },
      removeEventListener: () => {},
    },
  });
  return {
    fireFontsLoaded() {
      for (const cb of fontListeners) cb();
    },
    restore() {
      if (origWidth) Object.defineProperty(proto, "clientWidth", origWidth);
      else Reflect.deleteProperty(proto, "clientWidth");
      if (origHeight) Object.defineProperty(proto, "clientHeight", origHeight);
      else Reflect.deleteProperty(proto, "clientHeight");
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "fonts");
    },
  };
}

const settle = async (ms: number) => {
  await new Promise((r) => setTimeout(r, ms));
  flushSync();
};

function clickAddNarration(host: HTMLElement) {
  const btn = Array.from(host.querySelectorAll<HTMLButtonElement>(".reader-voice-compact button")).find(
    (b) => b.textContent?.trim() === "Add narration",
  );
  expect(btn).toBeTruthy();
  btn!.click();
}

function renderedArtSrcs(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll<HTMLImageElement>("img"))
    .map((img) => img.getAttribute("src") ?? "")
    .filter((src) => src.includes("ART_"));
}

describe("ShadowAlly Bugfix Regressions", () => {
  let layout: ReturnType<typeof installFakeLayout>;

  beforeEach(() => {
    layout = installFakeLayout();
  });

  afterEach(() => {
    layout.restore();
  });

  it("Bug 2: Builder p4 -> Read keeps p4 focused through pagination, async art and font loads; explicit p5 click moves the anchor", async () => {
    installSpreadMatchMedia(true);
    const resolvers: Array<() => void> = [];
    mockedApi.readPageImage.mockImplementation(
      (_bookId, pageId) =>
        new Promise<string | null>((resolve) => {
          resolvers.push(() => resolve(`data:image/png;base64,ART_${pageId}`));
        }),
    );
    const pub = makePublication({
      id: "pub-bug2",
      pages: [
        makeBugfixPage("p1", 8),
        makeBugfixPage("p2", 8),
        makeBugfixPage("p3", 30),
        makeBugfixPage("p4", 12),
        makeBugfixPage("p5", 8),
        makeBugfixPage("p6", 8),
      ],
    });
    const onEdit = vi.fn();
    const { host } = mountReader(pub, { initialIndex: 4, onEdit });

    // p3 splits into two leaves, shifting p4 from slot 4 to slot 5; focus must follow p4.
    await settle(150);
    clickAddNarration(host);
    expect(onEdit.mock.calls.map((c) => c[0])).toEqual(["p4"]);

    // Async art resolves after pagination and fonts finish loading: still p4, never p5.
    for (const resolve of resolvers.splice(0)) resolve();
    await settle(100);
    layout.fireFontsLoaded();
    await settle(150);
    for (const resolve of resolvers.splice(0)) resolve();
    await settle(100);
    clickAddNarration(host);
    expect(onEdit.mock.calls.map((c) => c[0])).toEqual(["p4", "p4"]);

    // Explicitly focusing the companion leaf (p5) moves the anchor, so Add narration returns p5.
    const companion = host.querySelector<HTMLButtonElement>('[aria-label="Focus page 5 of 6"]');
    expect(companion).not.toBeNull();
    companion!.click();
    flushSync();
    await settle(100);
    clickAddNarration(host);
    expect(onEdit.mock.calls.map((c) => c[0])).toEqual(["p4", "p4", "p5"]);
  }, 15000);

  it("Bug 1: 19-page narrated wide spread turns forward and back cleanly, warm, with real turn metrics", async () => {
    installSpreadMatchMedia(true);
    const pages = Array.from({ length: 19 }, (_, i) =>
      makeBugfixPage(`p${i + 1}`, i === 2 || i === 5 ? 30 : 12, true),
    );
    mockedApi.readPageImage.mockImplementation(
      async (_bookId, pageId) => `data:image/png;base64,ART_${pageId}`,
    );
    const pub = makePublication({ id: "pub-bug1", pages });
    const metrics: ReaderTurnMetric[] = [];
    const { host } = mountReader(pub, { onTurnMetric: (m: ReaderTurnMetric) => metrics.push(m) } as never);
    const label = () => host.querySelector(".reader-count")?.textContent?.trim() ?? "";
    await settle(700);

    // Forward: cover -> 1, then spreads whose left leaves are p1, p3(1/2), p4, p6(1/2), p7, p9.
    const forwardLabels: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      getNavButtons(host).next.click();
      flushSync();
      await settle(i === 0 ? 700 : 120);
      forwardLabels.push(label());
    }
    expect(new Set(forwardLabels).size).toBe(forwardLabels.length);
    expect(metrics.map((m) => m.toSlot)).toEqual([1, 3, 5, 7, 9, 11]);
    expect(metrics.map((m) => m.fromSlot)).toEqual([0, 1, 3, 5, 7, 9]);
    expect(metrics.map((m) => m.toPage)).toEqual([1, 3, 4, 6, 7, 9]);
    expect(metrics.every((m) => m.direction === "forward")).toBe(true);

    // Reverse: 11 -> 9 -> 7 -> 5 -> 3 -> 1 (never stuck on the spread it started from).
    const reverseLabels: string[] = [label()];
    for (let i = 0; i < 5; i += 1) {
      getNavButtons(host).prev.click();
      flushSync();
      await settle(120);
      reverseLabels.push(label());
    }
    expect(new Set(reverseLabels).size).toBe(reverseLabels.length);
    const reverse = metrics.slice(6);
    expect(reverse.map((m) => m.toSlot)).toEqual([9, 7, 5, 3, 1]);
    expect(reverse.map((m) => m.toPage)).toEqual([7, 6, 4, 3, 1]);
    expect(reverse.every((m) => m.direction === "backward")).toBe(true);

    // Warm turns: no synchronous DOM probe, art and narration served from the client caches.
    for (const m of metrics.slice(1)) {
      expect(m.syncProbePages).toBe(0);
    }
    for (const m of reverse) {
      expect(m.imageCacheHit).toBe(true);
      expect(m.audioCacheHit).toBe(true);
    }
    for (const m of metrics) {
      expect(Number.isFinite(m.ackMs)).toBe(true);
      expect(Number.isFinite(m.visibleMs)).toBe(true);
      expect(m.ackMs).toBeGreaterThanOrEqual(0);
      expect(m.visibleMs).toBeGreaterThanOrEqual(m.ackMs);
    }
    // Warm reverse turns never re-fetch art or narration already shown on the way forward.
    const imageFetches = mockedApi.readPageImage.mock.calls.map((c) => c[1]);
    for (const id of ["p1", "p3", "p4", "p6", "p7"]) {
      expect(imageFetches.filter((x) => x === id).length).toBe(1);
    }
    const audioFetches = mockedApi.readPageAudio.mock.calls.map((c) => c[1]);
    for (const id of ["p1", "p3", "p4", "p6", "p7"]) {
      expect(audioFetches.filter((x) => x === id).length).toBe(1);
    }
  }, 30000);

  it("Bug 1: slow artwork for page A never renders on page B, and A is cached for instant return", async () => {
    installSpreadMatchMedia(false);
    const pending: Record<string, Array<(uri: string | null) => void>> = {};
    mockedApi.readPageImage.mockImplementation(
      (_bookId, pageId) =>
        new Promise<string | null>((resolve) => {
          (pending[pageId] ??= []).push(resolve);
        }),
    );
    const pub = makePublication({
      id: "pub-art-race",
      pages: [makeBugfixPage("p1", 8), makeBugfixPage("p2", 8), makeBugfixPage("p3", 8)],
    });
    const { host } = mountReader(pub, { initialIndex: 1 });
    await settle(60);
    expect(host.querySelector(".reader-count")?.textContent).toContain("Page 1 of 3");

    // Move to B while A's artwork is still in flight.
    getNavButtons(host).next.click();
    flushSync();
    await settle(60);
    expect(host.querySelector(".reader-count")?.textContent).toContain("Page 2 of 3");
    pending.p2[0]("data:image/png;base64,ART_p2");
    await settle(60);
    expect(renderedArtSrcs(host)).toEqual(["data:image/png;base64,ART_p2"]);

    // A resolves late: it must never appear on B.
    pending.p1[0]("data:image/png;base64,ART_p1");
    await settle(60);
    expect(renderedArtSrcs(host)).toEqual(["data:image/png;base64,ART_p2"]);

    // Back to A: its own art shows immediately from the cache with no second fetch.
    getNavButtons(host).prev.click();
    flushSync();
    expect(renderedArtSrcs(host)).toEqual(["data:image/png;base64,ART_p1"]);
    await settle(60);
    expect(renderedArtSrcs(host)).toEqual(["data:image/png;base64,ART_p1"]);
    expect(mockedApi.readPageImage.mock.calls.filter((c) => c[1] === "p1").length).toBe(1);

    // Entering C (art still loading): A's art is cleared at once, never shown on C.
    getNavButtons(host).next.click();
    flushSync();
    getNavButtons(host).next.click();
    flushSync();
    expect(host.querySelector(".reader-count")?.textContent).toContain("Page 3 of 3");
    expect(renderedArtSrcs(host)).toEqual([]);
    await settle(60);
    expect(renderedArtSrcs(host)).toEqual([]);
    pending.p3[0]("data:image/png;base64,ART_p3");
    await settle(60);
    expect(renderedArtSrcs(host)).toEqual(["data:image/png;base64,ART_p3"]);
  }, 15000);

  it("Bug 1: turning across split slices of one page never reloads or replays its narration", async () => {
    installSpreadMatchMedia(false);
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    mockedApi.readPageImage.mockImplementation(
      async (_bookId, pageId) => `data:image/png;base64,ART_${pageId}`,
    );
    const pages = Array.from({ length: 6 }, (_, i) =>
      makeBugfixPage(`p${i + 1}`, i === 2 ? 30 : 12, true),
    );
    const pub = makePublication({ id: "pub-split-audio", pages });
    const { host } = mountReader(pub, { initialIndex: 3 });
    await settle(300);
    expect(host.querySelector(".reader-count")?.textContent).toContain("3 (1/2)");
    const p3Fetches = () => mockedApi.readPageAudio.mock.calls.filter((c) => c[1] === "p3").length;
    expect(p3Fetches()).toBe(1);
    const audioBefore = host.querySelector("audio.reader-audio-hidden");
    expect(audioBefore).not.toBeNull();
    const loadsBefore = loadSpy.mock.calls.length;

    getNavButtons(host).next.click();
    flushSync();
    await settle(150);
    expect(host.querySelector(".reader-count")?.textContent).toContain("3 (2/2)");
    expect(p3Fetches()).toBe(1);
    expect(loadSpy.mock.calls.length).toBe(loadsBefore);
    expect(playSpy).not.toHaveBeenCalled();
    expect(host.querySelector("audio.reader-audio-hidden")).toBe(audioBefore);

    getNavButtons(host).prev.click();
    flushSync();
    await settle(150);
    expect(host.querySelector(".reader-count")?.textContent).toContain("3 (1/2)");
    expect(p3Fetches()).toBe(1);
    expect(loadSpy.mock.calls.length).toBe(loadsBefore);
    expect(playSpy).not.toHaveBeenCalled();
  }, 15000);
});
