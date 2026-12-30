import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { computeMasterRevision } from "../personalize";
import type { Book, BookWithPages, Page } from "../types";
import { COVER_COLORS, PAGE_LAYOUTS } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("../api", () => ({
  getBook: vi.fn(),
  getPrivateEditionReadiness: vi.fn(() => Promise.resolve(null)),
  getOfflinePackReceipt: vi.fn(() => Promise.resolve(null)),
  createBook: vi.fn(),
  createPrivateEdition: vi.fn(),
  deleteBook: vi.fn(),
  getRuntimeMode: vi.fn(() => Promise.resolve(true)),
  savePage: vi.fn(),
  updateBook: vi.fn(),
  pickCoverImage: vi.fn(),
  removeCoverImage: vi.fn(),
  readCoverImage: vi.fn(),
  pickPageImage: vi.fn(),
  removePageImage: vi.fn(),
  readPageImage: vi.fn(),
  pickPageAudio: vi.fn(),
  savePageAudioBytes: vi.fn(),
  removePageAudio: vi.fn(),
  readPageAudio: vi.fn(),
  listOfflineVoices: vi.fn(),
  previewOfflineVoice: vi.fn(),
  generatePageTts: vi.fn(),
  prepareNextPageNarration: vi.fn(),
  cancelNarrationPrefetch: vi.fn(() => Promise.resolve(0)),
  getKokoroCacheStats: vi.fn(),
  clearKokoroCache: vi.fn(() => Promise.resolve(0)),
  addPage: vi.fn(),
  deletePage: vi.fn(),
  reorderPage: vi.fn(),
  movePage: vi.fn(),
  pickManuscriptText: vi.fn(),
  applyManuscriptPages: vi.fn(),
  pickArtBatch: vi.fn(),
  assignArtFromTray: vi.fn(),
  clearArtTray: vi.fn(() => Promise.resolve()),
  exportPdf: vi.fn(),
  preflightPdf: vi.fn(),
  getStudioConfig: vi.fn(() =>
    Promise.resolve({
      enabled: false,
      provider: "disabled",
      model: "",
      character_sheet: "",
      default_rights: "unverified-private",
      content_notice: "",
      updated_at: "0",
    }),
  ),
  saveStudioConfig: vi.fn(),
  listScenePrompts: vi.fn(() => Promise.resolve([])),
  saveScenePrompt: vi.fn(),
  estimateIllustrationJob: vi.fn(),
  listNarrationStatus: vi.fn(() => Promise.resolve([])),
  reviewSceneReferenceBoard: vi.fn(() => Promise.reject(new Error("Review only"))),
  exportEpub: vi.fn(),
  exportBackup: vi.fn(),
  pickAndInspectEpubForImport: vi.fn(),
  inspectEpubForImport: vi.fn(),
  inspectEpubBytesForImport: vi.fn(),
  commitEpubImport: vi.fn(),
  discardEpubImport: vi.fn(),
  undoEpubImport: vi.fn(),
  setDirtyState: vi.fn(() => Promise.resolve()),
  confirmClose: vi.fn(() => Promise.resolve()),
}));

import * as api from "../api";
import Storyboard from "./Storyboard.svelte";

const mockedApi = vi.mocked(api);

const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: "book-1",
    title: "Starry Meadow",
    author: "Nate",
    age_band: "4-7",
    page_count: 4,
    written_pages: 4,
    trim: "square-8x8",
    cover_color: "#8c3f1d",
    cover_image: null,
    cover_alt: "",
    dedication: "",
    credits: "",
    is_sample: false,
    created_at: "100",
    updated_at: "200",
    ...overrides,
  };
}

function makePages(count = 4, overrides: Partial<Page> = {}): Page[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `page-${idx + 1}`,
    position: idx + 1,
    text: `Story page ${idx + 1}.`,
    text_align: "left" as const,
    font_size: "md" as const,
    layout: "art-top" as const,
    image_file: null,
    image_alt: "",
    caption: "",
    image_fit: "contain" as const,
    audio_file: null,
    ...overrides,
  }));
}

async function mountStoryboard(
  bookWithPages: BookWithPages,
  extraProps: Record<string, unknown> = {},
) {
  mockedApi.getBook.mockResolvedValue(bookWithPages);
  const host = document.createElement("div");
  document.body.appendChild(host);

  const onBack = vi.fn();
  const onRead = vi.fn();
  const app = mount(Storyboard, {
    target: host,
    props: { bookId: bookWithPages.book.id, onBack, onRead, ...extraProps },
  });
  mounted.push({ app, host });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelector(".builder-title")).not.toBeNull();
  });

  return { host, onBack, onRead };
}

function openBuilderMenu(host: HTMLElement): HTMLButtonElement {
  const menuBtn = Array.from(host.querySelectorAll(".builder-topbar button")).find((b) =>
    b.textContent?.includes("Menu"),
  ) as HTMLButtonElement;
  expect(menuBtn).toBeDefined();
  if (!host.querySelector("#builder-menu")) {
    menuBtn.click();
    flushSync();
  }
  return menuBtn;
}

function findMenuItem(host: HTMLElement, label: string): HTMLButtonElement | undefined {
  openBuilderMenu(host);
  return Array.from(host.querySelectorAll('#builder-menu [role="menuitem"]')).find((b) =>
    b.textContent?.includes(label),
  ) as HTMLButtonElement | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  mockedApi.getRuntimeMode.mockResolvedValue(true);
  mockedApi.getPrivateEditionReadiness.mockResolvedValue(null);
  mockedApi.getOfflinePackReceipt.mockResolvedValue(null);
  mockedApi.setDirtyState.mockResolvedValue(undefined);
  mockedApi.readCoverImage.mockResolvedValue(null);
  mockedApi.readPageImage.mockResolvedValue(null);
  mockedApi.readPageAudio.mockResolvedValue(null);
  mockedApi.listOfflineVoices.mockResolvedValue([]);
  mockedApi.previewOfflineVoice.mockResolvedValue("data:audio/wav;base64,UklGRg==");
});

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.app);
    entry.host.remove();
  }
});

describe("Storyboard", () => {
  it("switches all 4 page layouts live on .builder-spread and saves selected layout", async () => {
    const pages = makePages(4);
    const { host } = await mountStoryboard({ book: makeBook(), pages });

    const spread = host.querySelector(".builder-spread")!;
    const select = host.querySelector("#page-layout") as HTMLSelectElement;
    expect(spread.classList.contains("layout-art-top")).toBe(true);

    for (const layout of PAGE_LAYOUTS) {
      select.value = layout;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      flushSync();
      expect(spread.classList.contains(`layout-${layout}`)).toBe(true);
    }

    // Choose side-by-side and save
    select.value = "side-by-side";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();

    const savedPage: Page = { ...pages[0], layout: "side-by-side" };
    mockedApi.savePage.mockResolvedValue(savedPage);

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save page"),
    )!;
    saveBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.savePage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "book-1",
          page_id: "page-1",
          layout: "side-by-side",
        }),
      );
    });
  });

  it("hides Cover & Settings for sample books and validates/saves cover settings in dialog", async () => {
    const sample = await mountStoryboard({
      book: makeBook({ id: "sample-1", is_sample: true }),
      pages: makePages(4),
    });
    expect(
      Array.from(sample.host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Cover & Settings"),
      ),
    ).toBeUndefined();

    // Unmount sample and mount editable book
    const { host } = await mountStoryboard({
      book: makeBook(),
      pages: makePages(4),
    });

    const menuBtn = openBuilderMenu(host);
    const trigger = findMenuItem(host, "Cover & Settings")!;
    expect(trigger).toBeDefined();
    trigger.focus();
    trigger.click();
    flushSync();

    const dialog = host.querySelector("dialog[open]") as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("aria-labelledby")).toBe("cover-modal-title");
    expect(document.activeElement?.id).toBe("cover-book-title");

    const swatches = dialog.querySelectorAll("button.color-swatch");
    expect(swatches.length).toBe(COVER_COLORS.length);

    // Trigger validation error with empty title and markup cover alt
    const titleInput = dialog.querySelector("#cover-book-title") as HTMLInputElement;
    const altInput = dialog.querySelector("#cover-image-alt") as HTMLInputElement;
    const form = dialog.querySelector("form.cover-modal-form") as HTMLFormElement;

    titleInput.value = "   ";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    altInput.value = "<script>bad</script>";
    altInput.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flushSync();

    expect(mockedApi.updateBook).not.toHaveBeenCalled();
    expect(titleInput.getAttribute("aria-invalid")).toBe("true");
    expect(dialog.querySelector("#cover-title-error")?.textContent).toContain("Title is required");
    expect(dialog.querySelector("#cover-alt-error")?.textContent).toContain("plain text");

    // Fix inputs, pick second color swatch, and save
    titleInput.value = "Lantern Meadow";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    altInput.value = "A glowing lantern on green cloth";
    altInput.dispatchEvent(new Event("input", { bubbles: true }));
    (swatches[1] as HTMLButtonElement).click();
    flushSync();

    const updatedBook = makeBook({
      title: "Lantern Meadow",
      cover_color: COVER_COLORS[1],
      cover_alt: "A glowing lantern on green cloth",
    });
    mockedApi.updateBook.mockResolvedValue(updatedBook);

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.updateBook).toHaveBeenCalledWith({
        id: "book-1",
        title: "Lantern Meadow",
        author: "Nate",
        age_band: "4-7",
        trim: "square-8x8",
        cover_color: COVER_COLORS[1],
        cover_alt: "A glowing lantern on green cloth",
        dedication: "",
        credits: "",
      });
      const submitBtn = dialog.querySelector('button[type="submit"]')!;
      expect(submitBtn.textContent).toContain("Saved");
    });

    // Closing via cancel restores focus to Menu trigger; fails closed if showModal throws.
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    flushSync();
    await vi.waitFor(() => {
      expect(host.querySelector("dialog[open]")).toBeNull();
      expect(document.activeElement).toBe(menuBtn);
    });
  });

  it("focuses the WYSIWYG editor and marks .input-invalid when saving an empty page", async () => {
    const pages = makePages(4);
    pages[0] = { ...pages[0], text: "" };
    const { host } = await mountStoryboard({
      book: makeBook({ written_pages: 3 }),
      pages,
    });

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save page"),
    )!;
    saveBtn.click();
    flushSync();

    const editor = host.querySelector("#storyboard-draft") as HTMLDivElement;
    expect(mockedApi.savePage).not.toHaveBeenCalled();
    expect(host.querySelector("#story-field-error")?.textContent).toContain("Page 1 is empty");
    expect(editor.classList.contains("input-invalid")).toBe(true);
    expect(editor.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(editor);
  });

  it("toggles Fit / Fill image_fit and saves it with the page", async () => {
    const pages = makePages(4);
    pages[0] = { ...pages[0], image_file: "p1.png", image_alt: "Owl", image_fit: "contain" };
    mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,ART");
    const { host } = await mountStoryboard({ book: makeBook(), pages });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".art-frame img")).not.toBeNull();
    });
    const img = host.querySelector(".art-frame img")!;
    expect(img.classList.contains("fit-contain")).toBe(true);

    const fillBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Fill",
    )!;
    fillBtn.click();
    flushSync();
    expect(img.classList.contains("fit-cover")).toBe(true);

    mockedApi.savePage.mockResolvedValue({ ...pages[0], image_fit: "cover" });
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save page"),
    )!;
    saveBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.savePage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "book-1",
          page_id: "page-1",
          image_fit: "cover",
        }),
      );
    });
  });

  it("supports Undo/Redo toolbar buttons and resets history on page switch", async () => {
    const pages = makePages(4);
    const { host } = await mountStoryboard({ book: makeBook(), pages });

    const undoBtn = host.querySelector('button[aria-label="Undo"]') as HTMLButtonElement;
    const redoBtn = host.querySelector('button[aria-label="Redo"]') as HTMLButtonElement;
    const editor = host.querySelector("#storyboard-draft") as HTMLDivElement;

    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);

    editor.textContent = "Updated first line.";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(true);

    undoBtn.click();
    flushSync();
    expect(editor.textContent).toBe("Story page 1.");
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);

    redoBtn.click();
    flushSync();
    expect(editor.textContent).toBe("Updated first line.");
  });

  it("imports and removes page narration audio via the Read-Aloud Narration bar", async () => {
    const pages = makePages(4);
    mockedApi.pickPageAudio.mockResolvedValue({ ...pages[0], audio_file: "p1-audio.wav" });
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");
    mockedApi.removePageAudio.mockResolvedValue({ ...pages[0], audio_file: null });

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    const importBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Import Audio",
    )!;
    expect(importBtn).toBeDefined();
    importBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.pickPageAudio).toHaveBeenCalledWith("book-1", "page-1");
      expect(host.querySelector(".narration-bar audio")?.getAttribute("src")).toBe(
        "data:audio/wav;base64,UklGRg==",
      );
    });

    const removeBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Remove Audio",
    )!;
    removeBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.removePageAudio).toHaveBeenCalledWith("book-1", "page-1");
      expect(host.querySelector(".narration-bar audio")).toBeNull();
    });
  });

  it("generates offline narration audio via selected Windows voice", async () => {
    const pages = makePages(4);
    mockedApi.listOfflineVoices.mockResolvedValue([
      { name: "Microsoft David Desktop", culture: "en-US", gender: "Male" },
      { name: "Microsoft Zira Desktop", culture: "en-US", gender: "Female" },
    ]);
    mockedApi.generatePageTts.mockResolvedValue({ ...pages[0], audio_file: "p1-audio.wav" });
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector('select[aria-label="Offline voice"]')).not.toBeNull();
    });

    const voiceSelect = host.querySelector('select[aria-label="Offline voice"]') as HTMLSelectElement;
    voiceSelect.value = "Microsoft Zira Desktop";
    voiceSelect.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();

    const genBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Generate Voice",
    )!;
    genBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.generatePageTts).toHaveBeenCalledWith(
        "book-1",
        "page-1",
        "Microsoft Zira Desktop",
        0,
      );
      expect(host.querySelector(".narration-bar audio")?.getAttribute("src")).toBe(
        "data:audio/wav;base64,UklGRg==",
      );
    });
  });

  it("calls exportBackup when the Backup button is clicked", async () => {
    mockedApi.exportBackup.mockResolvedValue("starry-meadow.pagemaster");
    const { host } = await mountStoryboard({
      book: makeBook(),
      pages: makePages(4),
    });

    const backupBtn = findMenuItem(host, "Backup")!;
    expect(backupBtn).toBeDefined();
    backupBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.exportBackup).toHaveBeenCalledWith("book-1");
    });
  });

  it("imports pasted manuscript verbatim atomically and requires art-replace confirmation", async () => {
    const pages = makePages(4, { text: "" });
    pages[0] = { ...pages[0], image_file: "existing.png" };
    const initial: BookWithPages = { book: makeBook({ written_pages: 0 }), pages };
    const updatedAfterApply: BookWithPages = {
      book: makeBook({ written_pages: 2 }),
      pages: [
        { ...pages[0], text: "First page verbatim." },
        { ...pages[1], text: "Second page verbatim!" },
        pages[2],
        pages[3],
      ],
    };
    mockedApi.applyManuscriptPages.mockResolvedValue(updatedAfterApply);
    mockedApi.pickArtBatch.mockResolvedValue([
      { tray_id: "tok-1", name: "p1-new.png", preview_data_uri: "data:image/png;base64,AA==" },
    ]);
    mockedApi.assignArtFromTray.mockResolvedValue(updatedAfterApply);
    const { host } = await mountStoryboard(initial);

    findMenuItem(host, "Import Story & Art")!.click();
    flushSync();

    const textarea = host.querySelector("#intake-manuscript-text") as HTMLTextAreaElement;
    textarea.value = "First page verbatim.\n\nSecond page verbatim!";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    const applyBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Apply manuscript to book"),
    ) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(false);
    applyBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.applyManuscriptPages).toHaveBeenCalledWith("book-1", [
        "First page verbatim.",
        "Second page verbatim!",
      ]);
      expect(mockedApi.clearArtTray).toHaveBeenCalledWith("book-1");
    });

    // Reopen and verify replacing existing Page 1 image asks for explicit confirmation.
    findMenuItem(host, "Import Story & Art")!.click();
    flushSync();
    const artTab = Array.from(host.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes("Art Tray"),
    ) as HTMLButtonElement;
    artTab.click();
    flushSync();

    const pickBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("+ Pick artwork files"),
    ) as HTMLButtonElement;
    pickBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.pickArtBatch).toHaveBeenCalledWith("book-1");
      expect(host.textContent).toContain("p1-new.png");
    });

    const assignBtn = Array.from(host.querySelectorAll(".intake-art-row button")).find(
      (b) => b.textContent?.trim() === "Assign",
    ) as HTMLButtonElement;
    assignBtn.click();
    flushSync();
    expect(mockedApi.assignArtFromTray).not.toHaveBeenCalled();

    const confirmBtn = Array.from(host.querySelectorAll(".intake-art-row button")).find(
      (b) => b.textContent?.trim() === "Confirm replace",
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.assignArtFromTray).toHaveBeenCalledWith("book-1", "tok-1", "page-1");
    });
  });

  it("moves pages via drag-and-drop onto page chips while keeping Move buttons", async () => {
    const pages = makePages(4);
    const reordered: BookWithPages = {
      book: makeBook(),
      pages: [pages[1], pages[2], { ...pages[0], position: 3 }, pages[3]],
    };
    mockedApi.movePage.mockResolvedValue(reordered);

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    const chips = host.querySelectorAll(".page-strip .page-chip");
    expect(chips.length).toBe(4);
    expect(host.querySelector('button[aria-label="Move current page right"]')).not.toBeNull();

    chips[0].dispatchEvent(new Event("dragstart", { bubbles: true }));
    chips[2].dispatchEvent(new Event("dragover", { bubbles: true, cancelable: true }));
    chips[2].dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(mockedApi.movePage).toHaveBeenCalledWith("book-1", "page-1", 3);
    });
  });

  it("blocks Save Print PDF on overflow and jumps to the overflowing page", async () => {
    mockedApi.preflightPdf.mockResolvedValue({
      ok_to_export: false,
      trim: "square-8x8",
      trim_width_in: 8,
      trim_height_in: 8,
      include_bleed: false,
      bleed_in: 0,
      safe_margin_in: 0.75,
      overflow_errors: [
        {
          section: "Page 3",
          page_position: 3,
          code: "text_overflow",
          message: "Page 3 overflows by 2 line(s). Shorten the text.",
        },
      ],
      warnings: [],
      images: [],
    });

    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(4) });
    const exportBtn = findMenuItem(host, "Export PDF")!;
    exportBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.preflightPdf).toHaveBeenCalledWith("book-1", false);
      expect(host.querySelector("dialog.preflight-modal[open]")).not.toBeNull();
      expect(host.textContent).toContain("Page 3 overflows by 2 line(s).");
    });

    const savePdfBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save Print PDF"),
    ) as HTMLButtonElement;
    expect(savePdfBtn.disabled).toBe(true);

    const jumpBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Go to Page 3"),
    ) as HTMLButtonElement;
    jumpBtn.click();
    flushSync();

    expect(host.textContent).toContain("Page 3 Illustration");
    expect(mockedApi.exportPdf).not.toHaveBeenCalled();
  });

  it("toggles 0.125 in bleed to re-run preflight and passes includeBleed on Save Print PDF", async () => {
    mockedApi.preflightPdf
      .mockResolvedValueOnce({
        ok_to_export: true,
        trim: "square-8x8",
        trim_width_in: 8,
        trim_height_in: 8,
        include_bleed: false,
        bleed_in: 0,
        safe_margin_in: 0.75,
        overflow_errors: [],
        warnings: [],
        images: [],
      })
      .mockResolvedValueOnce({
        ok_to_export: true,
        trim: "square-8x8",
        trim_width_in: 8,
        trim_height_in: 8,
        include_bleed: true,
        bleed_in: 0.125,
        safe_margin_in: 0.75,
        overflow_errors: [],
        warnings: [
          {
            section: "Page 1",
            page_position: 1,
            code: "low_dpi",
            message: "Page 1 artwork is 290 DPI at 8.25×8.25 in.",
          },
        ],
        images: [],
      });
    mockedApi.exportPdf.mockResolvedValue("starry.pdf");

    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(4) });
    const exportBtn = findMenuItem(host, "Export PDF")!;
    exportBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector("dialog.preflight-modal[open]")).not.toBeNull();
      expect(host.textContent).toContain("Ready for print");
    });

    const bleedCheckbox = host.querySelector(
      '[data-testid="preflight-bleed-checkbox"]',
    ) as HTMLInputElement;
    bleedCheckbox.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.preflightPdf).toHaveBeenLastCalledWith("book-1", true);
      expect(host.textContent).toContain("290 DPI");
    });

    const savePdfBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save Print PDF"),
    ) as HTMLButtonElement;
    expect(savePdfBtn.disabled).toBe(false);
    savePdfBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.exportPdf).toHaveBeenCalledWith("book-1", true);
    });
  });

  it("renders alt text and visible caption in separate labeled fields across layouts", async () => {
    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(4) });
    const meta = host.querySelector(".art-meta-fields");
    expect(meta).not.toBeNull();
    const fields = meta!.querySelectorAll(".alt-field");
    expect(fields.length).toBe(2);
    const altLabel = fields[0].querySelector('label[for="page-image-alt"]');
    const capLabel = fields[1].querySelector('label[for="page-caption"]');
    expect(altLabel?.textContent).toContain("Image description (alt text)");
    expect(capLabel?.textContent).toContain("Visible caption (optional)");
    expect(fields[0].querySelector("#page-image-alt")).not.toBeNull();
    expect(fields[1].querySelector("#page-caption")).not.toBeNull();

    const layoutSelect = host.querySelector("#page-layout") as HTMLSelectElement;
    for (const layout of ["side-by-side", "full-bleed"]) {
      layoutSelect.value = layout;
      layoutSelect.dispatchEvent(new Event("change", { bubbles: true }));
      flushSync();
      expect(host.querySelectorAll(".art-meta-fields .alt-field").length).toBe(2);
    }
  });

  it("shows stale narration warning and passes selected speech speed to generatePageTts", async () => {
    const pages = makePages(4);
    pages[0].audio_file = "page-1-audio.wav";
    mockedApi.listOfflineVoices.mockResolvedValue([
      { name: "Microsoft David Desktop", culture: "en-US", gender: "Male" },
    ]);
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");
    mockedApi.listNarrationStatus.mockResolvedValue([
      {
        page_id: "page-1",
        position: 1,
        has_audio: true,
        source_kind: "recorded",
        voice_name: "",
        speech_rate: 0,
        is_stale: true,
        freshness: "stale",
      },
    ]);
    mockedApi.generatePageTts.mockResolvedValue({ ...pages[0], audio_file: "page-1-new.wav" });

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Narration may be out of date");
      expect(host.textContent).toContain("1/4 narrated");
    });

    const speedSelect = host.querySelector('select[aria-label="Narration speed"]') as HTMLSelectElement;
    speedSelect.value = "-1";
    speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();

    const genBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Generate Voice"),
    ) as HTMLButtonElement;
    genBtn.click();

    await vi.waitFor(() => {
      expect(mockedApi.generatePageTts).toHaveBeenCalledWith(
        "book-1",
        "page-1",
        "Microsoft David Desktop",
        -1,
      );
    });
  });

  it("defaults optional illustration provider off, saves config/scene note, and previews usage estimate", async () => {
    mockedApi.saveStudioConfig.mockResolvedValue({
      enabled: true,
      provider: "local-deterministic-preview",
      model: "deterministic-preview-v1",
      character_sheet: "Red scarf",
      default_rights: "synthetic-preview-not-for-publication",
      content_notice: "Private review",
      updated_at: "123",
    });
    mockedApi.saveScenePrompt.mockResolvedValue({
      target_key: "page:page-1",
      prompt_text: "Morning light through oak trees",
      updated_at: "123",
    });
    mockedApi.estimateIllustrationJob.mockResolvedValue({
      provider: "local-deterministic-preview",
      model: "deterministic-preview-v1",
      target_count: 1,
      requires_network: false,
      estimated_cost_usd_cents: 0,
      price_verified: true,
      summary: "1 preview image(s) · $0.00 (local deterministic composition preview, zero network)",
      consent_label: "Confirm running local deterministic preview",
    });

    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(4) });
    expect(
      Array.from(host.querySelectorAll(".pane-actions button")).some((b) =>
        b.textContent?.includes("Art Direction & Provider"),
      ),
    ).toBe(false);
    host.querySelector<HTMLButtonElement>("#builder-tab-studio")!.click();
    flushSync();

    const enabledBox = host.querySelector('.studio-panel input[type="checkbox"]') as HTMLInputElement;
    expect(enabledBox.checked).toBe(false);

    const sceneInput = host.querySelector("#page-scene-prompt") as HTMLTextAreaElement;
    sceneInput.value = "Morning light through oak trees";
    sceneInput.dispatchEvent(new Event("input", { bubbles: true }));
    const saveNoteBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save scene note"),
    ) as HTMLButtonElement;
    saveNoteBtn.click();
    await vi.waitFor(() => {
      expect(mockedApi.saveScenePrompt).toHaveBeenCalledWith(
        "book-1",
        "page-1",
        "Morning light through oak trees",
      );
    });

    enabledBox.click();
    const providerSelect = host.querySelector("#studio-provider") as HTMLSelectElement;
    providerSelect.value = "local-deterministic-preview";
    providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
    const saveCfgBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save provider settings"),
    ) as HTMLButtonElement;
    await vi.waitFor(() => {
      flushSync();
      expect(saveCfgBtn.disabled).toBe(false);
    });
    saveCfgBtn.click();
    await vi.waitFor(() => {
      expect(mockedApi.saveStudioConfig).toHaveBeenCalled();
    });

    const estBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Preview usage estimate"),
    ) as HTMLButtonElement;
    await vi.waitFor(() => {
      flushSync();
      expect(estBtn.disabled).toBe(false);
    });
    estBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("$0.00");
    });
  });

  it("shows unverified narration notice, defaults rights to unverified-private, and discloses backup exclusions", async () => {
    const pages = makePages(4);
    pages[0].audio_file = "page-1-legacy.wav";
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");
    mockedApi.listNarrationStatus.mockResolvedValue([
      {
        page_id: "page-1",
        position: 1,
        has_audio: true,
        source_kind: "unverified",
        voice_name: "",
        speech_rate: 0,
        is_stale: false,
        freshness: "unverified",
      },
    ]);

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Narration status is unverified");
      expect(host.textContent).not.toContain("Narration may be out of date");
    });

    const backupBtn = findMenuItem(host, "Backup")!;
    expect(backupBtn).toBeTruthy();
    expect(backupBtn.title.toLowerCase()).not.toContain("lossless");
    expect(backupBtn.title.toLowerCase()).toContain("excludes");

    host.querySelector<HTMLButtonElement>("#builder-tab-studio")!.click();
    flushSync();
    const rightsSelect = host.querySelector("#studio-rights") as HTMLSelectElement;
    expect(rightsSelect.value).toBe("unverified-private");
  });

  it("compact_builder_tabs_and_keyboard_navigation", async () => {
    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(4) });
    const toolTablist = host.querySelector(
      '[role="tablist"][aria-label="Builder workspace tools"]',
    ) as HTMLElement | null;
    expect(toolTablist).toBeTruthy();

    const tabs = Array.from(toolTablist!.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    expect(tabs.length).toBe(3);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("aria-selected")).toBe("false");
    expect(tabs[2].getAttribute("aria-selected")).toBe("false");

    const spreadPanel = host.querySelector("#builder-panel-spread") as HTMLElement;
    const studioPanel = host.querySelector("#builder-panel-studio") as HTMLElement;
    const narrationPanel = host.querySelector("#builder-panel-narration") as HTMLElement;
    expect(spreadPanel.hidden).toBe(false);
    expect(studioPanel.hidden).toBe(true);
    expect(narrationPanel.hidden).toBe(true);

    // ArrowRight / End / Home keyboard navigation on tool tablist
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    flushSync();
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(studioPanel.hidden).toBe(false);
    expect(spreadPanel.hidden).toBe(true);

    tabs[1].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    flushSync();
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(narrationPanel.hidden).toBe(false);

    tabs[2].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    flushSync();
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(spreadPanel.hidden).toBe(false);

    // Alt+ArrowRight / Alt+ArrowLeft navigates pages when clean
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }),
    );
    flushSync();
    const pageChips = Array.from(
      host.querySelectorAll('.page-strip [role="tab"]'),
    ) as HTMLButtonElement[];
    expect(pageChips[1].getAttribute("aria-selected")).toBe("true");

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }),
    );
    flushSync();
    expect(pageChips[0].getAttribute("aria-selected")).toBe("true");
  });

  it("keyboard_navigation_blocks_unsaved_edits_and_preserves_assets", async () => {
    const pages = makePages(4);
    pages[0].image_file = "page-1-orig.png";
    pages[0].audio_file = "page-1-orig.wav";
    mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,iVBORw0KGgo=");
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    const editor = host.querySelector('[contenteditable="true"]') as HTMLElement;
    editor.innerHTML = "<p>Unsaved human edit</p>";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    // Alt+ArrowRight must NOT silently discard unsaved edits or assets
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }),
    );
    flushSync();
    expect(host.textContent).toContain("Unsaved changes on Page 1");

    const keepBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Keep editing"),
    ) as HTMLButtonElement;
    keepBtn.click();
    flushSync();

    const pageChips = Array.from(
      host.querySelectorAll('.page-strip [role="tab"]'),
    ) as HTMLButtonElement[];
    expect(pageChips[0].getAttribute("aria-selected")).toBe("true");
    expect(editor.textContent).toContain("Unsaved human edit");
    expect(host.querySelector('img[src^="data:image/png"]')).toBeTruthy();
  });

  it("save_reopen_preserves_portable_manuscript_text_progress_and_error_feedback", async () => {
    // Fictional authored-style manuscript; no external file or private book.
    const manuscript = "The small lantern shone beside the window.\n\n“Come in,” Mira said. “There’s room for one more.”";
    const pages = makePages(4);
    pages[0].text = "";
    pages[0].image_file = "fictional-page-01.jpg";
    pages[0].audio_file = "fictional-page-01.wav";
    mockedApi.readPageImage.mockResolvedValue("data:image/jpeg;base64,/9j/4AAQ");
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    // Empty save produces explicit alert + aria-invalid
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save page"),
    ) as HTMLButtonElement;
    saveBtn.click();
    flushSync();
    expect(host.querySelector("#story-field-error")?.textContent).toBeTruthy();
    expect(host.querySelector('[contenteditable="true"]')?.getAttribute("aria-invalid")).toBe("true");

    // Enter verbatim fictional two-paragraph text + alt + caption and save
    const editor = host.querySelector('[contenteditable="true"]') as HTMLElement;
    editor.textContent = manuscript;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    const altInput = host.querySelector("#page-image-alt") as HTMLInputElement;
    altInput.value = "A lantern beside a window";
    altInput.dispatchEvent(new Event("input", { bubbles: true }));
    const capInput = host.querySelector("#page-caption") as HTMLInputElement;
    capInput.value = "Fictional opening illustration";
    capInput.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    const savedPage: Page = {
      ...pages[0],
      text: manuscript,
      image_alt: "A lantern beside a window",
      caption: "Fictional opening illustration",
    };
    mockedApi.savePage.mockResolvedValue(savedPage);
    saveBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Saved");
      expect(host.textContent).toContain("1/4 art");
      expect(host.textContent).toContain("1/4 audio");
    });

    expect(mockedApi.savePage).toHaveBeenCalledWith(expect.objectContaining({
      text: manuscript, image_alt: "A lantern beside a window", caption: "Fictional opening illustration",
    }));

    // Simulate close & reopen (remount with saved state; afterEach unmounts both cleanly)
    host.remove();
    const reopenedPages = [savedPage, ...pages.slice(1)];
    const reopened = await mountStoryboard({
      book: makeBook({ written_pages: 1 }),
      pages: reopenedPages,
    });
    await vi.waitFor(() => {
      flushSync();
      const reEditor = reopened.host.querySelector('[contenteditable="true"]') as HTMLElement;
      const paraTexts = Array.from(reEditor.querySelectorAll("p")).map((p) => p.textContent?.trim());
      const expectedParas = manuscript.split(/\n\s*\n/).map((s) => s.trim());
      expect(paraTexts).toEqual(expectedParas);
      expect((reopened.host.querySelector("#page-image-alt") as HTMLInputElement).value).toBe(
        "A lantern beside a window",
      );
      expect((reopened.host.querySelector("#page-caption") as HTMLInputElement).value).toBe(
        "Fictional opening illustration",
      );
      expect(reopened.host.textContent).toContain("1/4 art");
      expect(reopened.host.textContent).toContain("1/4 audio");
    });
  });

  it("refreshes narration status after saving a recorded clip so stale badge clears", async () => {
    const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const origMediaRecorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");

    try {
      const stopTrack = vi.fn();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })),
        },
      });

      class FakeMediaRecorder {
        static isTypeSupported = () => true;
        mimeType = "audio/webm";
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        start() {}
        stop() {
          this.ondataavailable?.({
            data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }),
          });
          this.onstop?.();
        }
      }
      Object.defineProperty(globalThis, "MediaRecorder", {
        configurable: true,
        writable: true,
        value: FakeMediaRecorder,
      });

      const pages = makePages(4);
      pages[0].audio_file = "old-rec.wav";
      let statusCall = 0;
      mockedApi.listNarrationStatus.mockImplementation(async () => {
        statusCall += 1;
        if (statusCall === 1) {
          return [
            {
              page_id: "page-1",
              position: 1,
              has_audio: true,
              source_kind: "recorded",
              voice_name: "",
              speech_rate: 0,
              is_stale: true,
              freshness: "stale",
            },
          ];
        }
        return [
          {
            page_id: "page-1",
            position: 1,
            has_audio: true,
            source_kind: "recorded",
            voice_name: "",
            speech_rate: 0,
            is_stale: false,
            freshness: "current",
          },
        ];
      });
      mockedApi.readPageAudio.mockResolvedValue("data:audio/webm;base64,AQIDBA==");
      mockedApi.savePageAudioBytes.mockResolvedValue({
        ...pages[0],
        audio_file: "page-1-rec.webm",
      });

      const { host } = await mountStoryboard({ book: makeBook(), pages });
      await vi.waitFor(() => {
        flushSync();
        expect(host.textContent).toContain("! Stale audio");
      });

      const narrationTab = host.querySelector("#builder-tab-narration") as HTMLButtonElement;
      narrationTab.click();
      flushSync();

      const recordBtn = Array.from(host.querySelectorAll("#builder-panel-narration button")).find(
        (b) => b.textContent?.includes("Record"),
      ) as HTMLButtonElement;
      recordBtn.click();
      await vi.waitFor(() => {
        flushSync();
        expect(recordBtn.textContent).toContain("Stop");
      });

      recordBtn.click();
      await vi.waitFor(() => {
        flushSync();
        expect(mockedApi.savePageAudioBytes).toHaveBeenCalledWith(
          "book-1",
          "page-1",
          expect.any(String),
        );
        expect(statusCall).toBeGreaterThanOrEqual(2);
        expect(host.textContent).not.toContain("! Stale audio");
        expect(host.textContent).not.toContain("Narration may be out of date");
      });
    } finally {
      if (origMediaDevices) {
        Object.defineProperty(navigator, "mediaDevices", origMediaDevices);
      } else {
        Reflect.deleteProperty(navigator, "mediaDevices");
      }
      if (origMediaRecorder) {
        Object.defineProperty(globalThis, "MediaRecorder", origMediaRecorder);
      } else {
        Reflect.deleteProperty(globalThis, "MediaRecorder");
      }
    }
  });

  it("does not leak generated voice audioUri onto another page when user switches pages mid-TTS", async () => {
    const pages = makePages(4);
    pages[0].text = "Synthetic sentence one.";
    pages[1].text = "Synthetic sentence two.";
    mockedApi.listOfflineVoices.mockResolvedValue([
      { name: "Microsoft David Desktop", culture: "en-US", gender: "Male" },
    ]);
    mockedApi.listNarrationStatus.mockResolvedValue([]);
    let resolveTts!: (p: Page) => void;
    mockedApi.generatePageTts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTts = resolve;
        }),
    );
    mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,PAGE1_TTS");

    const { host } = await mountStoryboard({ book: makeBook(), pages });
    const narrationTab = host.querySelector("#builder-tab-narration") as HTMLButtonElement;
    narrationTab.click();
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      const genBtn = Array.from(host.querySelectorAll("#builder-panel-narration button")).find(
        (b) => b.textContent?.includes("Generate Voice"),
      );
      expect(genBtn).toBeTruthy();
    });

    const genBtn = Array.from(host.querySelectorAll("#builder-panel-narration button")).find(
      (b) => b.textContent?.includes("Generate Voice"),
    ) as HTMLButtonElement;
    genBtn.click();
    flushSync();

    // User switches to Page 2 while Page 1 TTS synthesis is still pending
    const pageChips = Array.from(
      host.querySelectorAll('.page-strip [role="tab"]'),
    ) as HTMLButtonElement[];
    pageChips[1].click();
    flushSync();
    expect(pageChips[1].getAttribute("aria-selected")).toBe("true");

    const statusCallsBefore = mockedApi.listNarrationStatus.mock.calls.length;

    // Now Page 1 TTS resolves
    resolveTts({ ...pages[0], audio_file: "page-1-tts.wav" });
    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.listNarrationStatus.mock.calls.length).toBeGreaterThan(statusCallsBefore);
    });
    await new Promise((r) => setTimeout(r, 10));
    flushSync();

    // Page 2 has NO audio and must NOT display Page 1's generated audio preview
    const previewAudio = host.querySelector(
      '#builder-panel-narration audio[aria-label="Page narration preview"]',
    ) as HTMLAudioElement | null;
    expect(previewAudio).toBeNull();
  });
});

it("distinguishes pending local Kokoro voice discovery from an error and recovers on Retry", async()=>{
  let rejectDiscovery!: (reason:unknown)=>void;
  mockedApi.listOfflineVoices.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{rejectDiscovery=reject;}));
  const {host}=await mountStoryboard({book:makeBook(),pages:makePages(1)});
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();flushSync();
  const panel=host.querySelector("#builder-panel-narration")!;
  expect(panel.textContent).toContain("Checking local Kokoro voices");
  expect(panel.textContent).not.toContain("No approved local Kokoro voices");
  rejectDiscovery(new Error("Synthetic Kokoro runtime missing"));
  await vi.waitFor(()=>{flushSync();expect(panel.textContent).toContain("Synthetic Kokoro runtime missing");});
  expect(panel.querySelector('select[aria-label="Offline voice"]')).toBeNull();
  expect(panel.textContent).toContain("Import Audio");
  mockedApi.listOfflineVoices.mockResolvedValueOnce([
    {name:"kokoro:af_heart",culture:"en-US",gender:"Female",engine:"kokoro-local",label:"Kokoro · Heart (Warm Female)"},
  ]);
  Array.from(panel.querySelectorAll("button")).find(b=>b.textContent?.trim()==="Retry Kokoro Check")!.click();flushSync();
  await vi.waitFor(()=>{flushSync();expect(panel.querySelector('select[aria-label="Offline voice"]')).not.toBeNull();});
  expect((panel.querySelector('select[aria-label="Offline voice"]') as HTMLSelectElement).value).toBe("kokoro:af_heart");
  expect(panel.textContent).toContain("Generate Voice");
  expect(panel.textContent).not.toContain("Synthetic Kokoro runtime missing");
  expect(mockedApi.listOfflineVoices).toHaveBeenCalledTimes(2);
});
it("uses no-voice wording only after an explicitly empty discovery result",async()=>{
  mockedApi.listOfflineVoices.mockResolvedValueOnce([]);
  const {host}=await mountStoryboard({book:makeBook(),pages:makePages(1)});
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();flushSync();
  const panel=host.querySelector("#builder-panel-narration")!;
  await vi.waitFor(()=>{flushSync();expect(panel.textContent).toContain("No approved local Kokoro voices");});
  expect(panel.textContent).toContain("Retry Kokoro Check");
  expect(panel.textContent).toContain("Setup-Kokoro.cmd PageMasterStudio");
  expect(panel.textContent).not.toContain("Setup-Kokoro-Local.cmd");
  expect(panel.querySelector('select[aria-label="Offline voice"]')).toBeNull();
});

it("displays the three approved local Kokoro voices (Heart, Sarah, Michael) with Heart selected by default", async () => {
  mockedApi.listOfflineVoices.mockResolvedValueOnce([
    {
      name: "kokoro:af_heart",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Heart (Warm Female)",
    },
    {
      name: "kokoro:af_sarah",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Sarah (Clear Female)",
    },
    {
      name: "kokoro:am_michael",
      culture: "en-US",
      gender: "Male",
      engine: "kokoro-local",
      label: "Kokoro · Michael (Warm Male)",
    },
  ]);
  const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(1) });
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
  flushSync();
  const panel = host.querySelector("#builder-panel-narration")!;
  await vi.waitFor(() => {
    flushSync();
    expect(panel.querySelector('select[aria-label="Offline voice"]')).not.toBeNull();
  });
  const select = panel.querySelector('select[aria-label="Offline voice"]') as HTMLSelectElement;
  expect(select.value).toBe("kokoro:af_heart");
  const labels = Array.from(select.options).map((o) => o.textContent?.trim());
  expect(labels).toEqual([
    "Kokoro · Heart (Warm Female)",
    "Kokoro · Sarah (Clear Female)",
    "Kokoro · Michael (Warm Male)",
  ]);
});

it("narrates the entire book in order, skips current pages when enabled, and supports Cancel", async () => {
  const pages = makePages(3);
  pages[0].audio_file = "existing-p1.wav";
  mockedApi.listOfflineVoices.mockResolvedValue([
    {
      name: "kokoro:af_heart",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Heart (Warm Female)",
    },
  ]);
  mockedApi.listNarrationStatus.mockResolvedValue([
    {
      page_id: "page-1",
      position: 1,
      has_audio: true,
      source_kind: "kokoro-offline-tts",
      voice_name: "kokoro:af_heart",
      speech_rate: 0,
      is_stale: false,
      freshness: "current",
    },
  ]);
  mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");

  let resolveP2!: (page: Page) => void;
  mockedApi.generatePageTts
    .mockImplementationOnce(
      () =>
        new Promise<Page>((resolve) => {
          resolveP2 = resolve;
        }),
    )
    .mockResolvedValueOnce({ ...pages[2], audio_file: "p3.wav" });

  const { host } = await mountStoryboard({ book: makeBook({ page_count: 3, written_pages: 3 }), pages });
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
  flushSync();
  const panel = host.querySelector("#builder-panel-narration")!;
  await vi.waitFor(() => {
    flushSync();
    expect(panel.textContent).toContain("Narrate Entire Book");
  });

  Array.from(panel.querySelectorAll("button"))
    .find((b) => b.textContent?.trim() === "Narrate Entire Book")!
    .click();
  flushSync();

  await vi.waitFor(() => {
    flushSync();
    expect(panel.textContent).toContain("Cancel Batch");
  });
  // Cancel mid-run after page 2 resolves: page 1 was skipped, page 3 must NOT start.
  Array.from(panel.querySelectorAll("button"))
    .find((b) => b.textContent?.trim() === "Cancel Batch")!
    .click();
  flushSync();
  resolveP2({ ...pages[1], audio_file: "p2.wav" });

  await vi.waitFor(() => {
    flushSync();
    expect(panel.textContent).toContain("Cancelled");
    expect(panel.textContent).toContain("Narrated 1 page (1 skipped, 0 errors).");
  });
  expect(mockedApi.generatePageTts).toHaveBeenCalledTimes(1);
  expect(mockedApi.generatePageTts).toHaveBeenCalledWith(
    "book-1",
    "page-2",
    "kokoro:af_heart",
    0,
  );
});

it("surfaces concrete per-page error reason in Narrate Entire Book summary", async () => {
  const pages = makePages(2);
  mockedApi.listOfflineVoices.mockResolvedValue([
    {
      name: "kokoro:af_heart",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Heart",
    },
  ]);
  mockedApi.listNarrationStatus.mockResolvedValue([]);
  mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");
  mockedApi.generatePageTts.mockReset();
  mockedApi.generatePageTts
    .mockResolvedValueOnce({ ...pages[0], audio_file: "p1.wav" })
    .mockRejectedValueOnce(new Error("Kokoro runtime missing"));

  const { host } = await mountStoryboard({ book: makeBook({ page_count: 2, written_pages: 2 }), pages });
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
  flushSync();
  const panel = host.querySelector("#builder-panel-narration")!;
  await vi.waitFor(() => {
    flushSync();
    expect(panel.textContent).toContain("Narrate Entire Book");
  });
  Array.from(panel.querySelectorAll("button"))
    .find((b) => b.textContent?.trim() === "Narrate Entire Book")!
    .click();
  await vi.waitFor(() => {
    flushSync();
    expect(panel.textContent).toContain("1 error");
    expect(panel.textContent).toContain("First error (Page 2): Kokoro runtime missing");
  });
});

it("labels a verified downloaded local pack and holds portable export while keeping local PDF",async()=>{
  mockedApi.getOfflinePackReceipt.mockResolvedValueOnce({source_edition_id:"source-id",archive_sha256:"a".repeat(64),archive_bytes:4096,claimed_access:"rights-cleared"});
  const {host}=await mountStoryboard({book:makeBook(),pages:makePages()});
  await vi.waitFor(()=>{flushSync();expect(host.textContent).toContain("Downloaded pack · Local reading copy");});
  expect(findMenuItem(host,"Export EPUB")!.disabled).toBe(true);
  expect(findMenuItem(host,"Backup")!.disabled).toBe(true);
  expect(findMenuItem(host,"Export PDF")!.disabled).toBe(false);
  expect(mockedApi.exportBackup).not.toHaveBeenCalled();
});

it("opens existing local references and gallery from normal builder without opening provider studio",async()=>{
  mockedApi.getRuntimeMode.mockResolvedValue(false);
  const open=vi.fn();
  const {host}=await mountStoryboard({book:makeBook(),pages:makePages()},{onOpenArtwork:open});
  await vi.waitFor(()=>{flushSync();expect(host.querySelector("#builder-tab-studio")).toBeNull();
    expect([...host.querySelectorAll("button")].some(b=>b.textContent?.trim()==="Manage references")).toBe(true);});
  expect(mockedApi.reviewSceneReferenceBoard).toHaveBeenCalledWith("book-1","page-1");
  [...host.querySelectorAll("button")].find(b=>b.textContent?.trim()==="Manage references")!.click();
  expect(open).toHaveBeenCalledWith({pageId:"page-1",referenceMode:true,tab:"spread"});
  expect(mockedApi.getStudioConfig).not.toHaveBeenCalled();
});

it("keeps local narration status and skip current in normal mode while hiding provider studio", async () => {
  mockedApi.getRuntimeMode.mockResolvedValue(false);
  mockedApi.listOfflineVoices.mockResolvedValue([
    { name: "Microsoft Zira Desktop", culture: "en-US", gender: "Female" },
  ]);
  const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(2) });
  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelector("#builder-tab-studio")).toBeNull();
  });
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
  flushSync();
  await vi.waitFor(() => {
    flushSync();
    expect(host.textContent).toContain("Narrate Entire Book");
  });
  expect(host.textContent).toContain("Skip current pages");
  expect(mockedApi.listNarrationStatus).toHaveBeenCalled();
  expect(mockedApi.getStudioConfig).not.toHaveBeenCalled();
});

it("uses native dialog showModal/close with focus restoration and fail-closed fallback in GuidedIntakeModal", async () => {
  const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(2) });
  const menuBtn = openBuilderMenu(host);
  const opener = findMenuItem(host, "Import Story & Art")!;
  opener.focus();
  opener.click();
  flushSync();
  const dialog = host.querySelector("dialog[open]") as HTMLDialogElement;
  expect(dialog).not.toBeNull();
  expect(dialog.getAttribute("aria-labelledby")).toBe("intake-modal-title");
  expect(document.activeElement?.id).toBe("intake-modal-title");

  // Single Cancel/Close action in Manuscript tab and single Done action in Art Tray tab
  const manuscriptCloseBtns = Array.from(dialog.querySelectorAll("button")).filter((b) =>
    /^(Cancel|Close)$/i.test(b.textContent?.trim() ?? ""),
  );
  expect(manuscriptCloseBtns).toHaveLength(1);
  expect(manuscriptCloseBtns[0].textContent?.trim()).toBe("Cancel");

  const artTab = Array.from(dialog.querySelectorAll('[role="tab"]')).find((b) =>
    b.textContent?.includes("Art Tray"),
  ) as HTMLButtonElement;
  artTab.click();
  flushSync();
  const artCloseBtns = Array.from(dialog.querySelectorAll("button")).filter((b) =>
    /^(Done|Cancel|Close)$/i.test(b.textContent?.trim() ?? ""),
  );
  expect(artCloseBtns).toHaveLength(1);
  expect(artCloseBtns[0].textContent?.trim()).toBe("Done");

  // Esc cancel restores Menu trigger focus
  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  flushSync();
  await vi.waitFor(() => {
    expect(host.querySelector("dialog[open]")).toBeNull();
    expect(document.activeElement).toBe(menuBtn);
  });

  // Fails closed if showModal throws
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: () => {
      throw new Error("Top layer unavailable");
    },
  });
  findMenuItem(host, "Import Story & Art")!.click();
  flushSync();
  await vi.waitFor(() => {
    expect(host.querySelector("dialog")).toBeNull();
  });
});

it("keeps the draft and one save row reachable across focused story, art and preview workspaces",async()=>{
  const pages=makePages(4);
  pages[0].image_file="source-art.png";
  mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,ART");
  const {host}=await mountStoryboard({book:makeBook(),pages});
  const workspace=host.querySelector<HTMLElement>(".builder-workspace")!;
  const controls=()=>Array.from(host.querySelectorAll<HTMLButtonElement>(".builder-focus-controls button"));
  const choose=(name:string)=>{controls().find(b=>b.textContent?.trim()===name)!.click();flushSync();};
  expect(host.querySelector(".spread-live-preview")).toBeNull();
  expect(host.querySelector<HTMLDetailsElement>(".art-description-details")!.open).toBe(false);
  expect(host.querySelector<HTMLDetailsElement>(".layout-details")!.open).toBe(false);
  const editor=host.querySelector<HTMLElement>('[contenteditable="true"]')!;
  editor.innerHTML="<p>Unsaved focused manuscript.</p>";
  editor.dispatchEvent(new Event("input",{bubbles:true}));flushSync();
  choose("Illustration");
  expect(workspace.dataset.editView).toBe("art");
  expect(host.querySelector(".editor-footer")?.parentElement?.id).toBe("builder-panel-spread");
  expect(host.querySelectorAll(".editor-footer").length).toBe(1);
  choose("Preview page");
  expect(host.querySelector(".spread-preview-sheet")?.textContent).toContain("Unsaved focused manuscript.");
  choose("Story");
  expect(workspace.dataset.editView).toBe("story");
  expect(host.querySelector(".spread-preview-sheet")).toBeNull();
  expect(host.querySelector('[contenteditable="true"]')).toBe(editor);
  expect(editor.textContent).toContain("Unsaved focused manuscript.");
  expect(host.textContent).toContain("Unsaved changes");
  expect(host.querySelector(".dock-page-label")?.textContent?.trim()).toBe("Page 1 of 4");
  expect(host.querySelector(".page-management-menu")).not.toBeNull();
  expect(mockedApi.savePage).not.toHaveBeenCalled();
});

it("keeps compact top bar <= 5 buttons, provides Menu actions, visual layout thumbnails, live spread preview, Preview voice, and preserves initialPageId", async () => {
  const pages = makePages(4);
  pages[0].image_file = "p1.png";
  pages[2].text = "Opened from reader page three.";
  mockedApi.readPageImage.mockResolvedValue("data:image/png;base64,ART");
  mockedApi.listOfflineVoices.mockResolvedValue([
    {
      name: "kokoro:af_heart",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Heart",
    },
  ]);
  mockedApi.generatePageTts.mockResolvedValue({ ...pages[2], audio_file: "p3-preview.wav" });
  mockedApi.readPageAudio.mockResolvedValue("data:audio/wav;base64,UklGRg==");

  const { host } = await mountStoryboard(
    { book: makeBook({ trim: "trade-6x9" }), pages },
    { initialPageId: "page-3" },
  );

  // initialPageId preserves Page 3 opened from Reader
  expect(host.textContent).toContain("Page 3 Illustration");
  const chips = Array.from(host.querySelectorAll('.page-strip [role="tab"]'));
  expect(chips[2].getAttribute("aria-selected")).toBe("true");

  // Compact Top Bar has <= 5 visible chrome buttons
  const topbarButtons = host.querySelectorAll(".builder-topbar button");
  expect(topbarButtons.length).toBeLessThanOrEqual(5);

  // Menu popover exposes all 7 required actions
  openBuilderMenu(host);
  const menuItems = Array.from(host.querySelectorAll('#builder-menu [role="menuitem"]')).map((b) =>
    b.textContent?.trim(),
  );
  expect(menuItems).toEqual([
    "Import Story & Art",
    "Import EPUB",
    "Cover & Settings",
    "Personalize Local Copy…",
    "Export PDF",
    "Export EPUB",
    "Backup",
    "Delete Page",
  ]);

  // Clicking Import EPUB opens EpubImportModal
  findMenuItem(host, "Import EPUB")!.click();
  flushSync();
  expect(host.querySelector("dialog.epub-import-modal[open]")).not.toBeNull();
  host.querySelector("dialog.epub-import-modal")!.dispatchEvent(
    new Event("cancel", { cancelable: true }),
  );
  flushSync();

  // Visual layout thumbnails update both #page-layout and .spread-live-preview
  const thumbs = Array.from(host.querySelectorAll(".layout-thumb-btn")) as HTMLButtonElement[];
  expect(thumbs).toHaveLength(4);
  const sideThumb = thumbs.find((b) => b.textContent?.includes("Side-by-Side"))!;
  sideThumb.click();
  flushSync();
  expect((host.querySelector("#page-layout") as HTMLSelectElement).value).toBe("side-by-side");
  expect(host.querySelector(".spread-preview-sheet")).toBeNull();
  const previewButton=Array.from(host.querySelectorAll<HTMLButtonElement>(".builder-focus-controls button")).find(b=>b.textContent?.trim()==="Preview page")!;
  previewButton.click();flushSync();
  const previewSheet = host.querySelector(".spread-preview-sheet")!;
  expect(host.querySelector(".spread-live-preview.is-fit-preview")).not.toBeNull();
  expect(host.querySelector(".spread-preview-stage.is-fit-stage")).not.toBeNull();
  const detail = Array.from(host.querySelectorAll<HTMLButtonElement>(".preview-view-controls button")).find(b=>b.textContent?.trim()==="Detail view")!;
  detail.click(); flushSync();
  expect(host.querySelector(".spread-live-preview.is-fit-preview")).toBeNull();
  expect(detail.getAttribute("aria-pressed")).toBe("true");
  const fit = Array.from(host.querySelectorAll<HTMLButtonElement>(".preview-view-controls button")).find(b=>b.textContent?.trim()==="Fit page")!;
  fit.click(); flushSync();
  expect(host.querySelector(".spread-preview-stage.is-fit-stage")).not.toBeNull();
  expect(previewSheet.classList.contains("reader-layout-side-by-side")).toBe(true);
  expect(previewSheet.getAttribute("style")).toContain("--trim-aspect: 6 / 9");
  expect(previewSheet.textContent).toContain("Opened from reader page three.");

  // Restore original layout so page is clean before testing Preview voice
  thumbs.find((b) => b.textContent?.includes("Art Top"))!.click();
  flushSync();

  // Preview voice button in Narration tab tests selected offline/Kokoro voice cleanly
  host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
  flushSync();
  await vi.waitFor(() => {
    flushSync();
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Preview voice",
      ),
    ).toBeDefined();
  });
  const previewVoiceBtn = Array.from(host.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Preview voice",
  ) as HTMLButtonElement;
  previewVoiceBtn.click();

  await vi.waitFor(() => {
    expect(mockedApi.previewOfflineVoice).toHaveBeenCalledWith("kokoro:af_heart", 0);
  });
  expect(mockedApi.generatePageTts).not.toHaveBeenCalled();
});

describe("private local personalized edition character profile", () => {
  function field(host: HTMLElement, id: string, value: string) {
    const el = host.querySelector(id) as HTMLInputElement;
    expect(el).not.toBeNull();
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
  }

  it("creates a private edition through one native transactional command without mutating the master", async () => {
    const masterPages = makePages(4);
    masterPages[0] = { ...masterPages[0], text: "Eli looked at the lantern.", image_file: "master.png", audio_file: "master.wav" };
    const master = { book: makeBook({ cover_image: "master-cover.png" }), pages: masterPages };
    const snapshot = JSON.stringify(master);
    const expectedRev = computeMasterRevision(master);
    const edition = { book: makeBook({ id: "gift-copy" }), pages: makePages(4).map((p) => ({ ...p, id: `gift-${p.id}`, text: "" })) };
    mockedApi.createPrivateEdition.mockResolvedValue({
      edition,
      master_book_id: master.book.id,
      master_revision: expectedRev,
      replaced_count: 0,
      slots_used: [],
      preserved_art_count: 1,
      held_art_count: 1,
      preserved_audio_count: 1,
      held_audio_count: 0,
      provider: "disabled",
      default_rights: "unverified-private",
      publication_allowed: false,
      scene_readiness: [],
    });
    const { host } = await mountStoryboard(master);
    findMenuItem(host, "Personalize Local Copy")!.click(); flushSync();
    field(host, "#personalize-visual-name", "Avery");
    field(host, "#personalize-appearance", "Round glasses");
    field(host, "#personalize-wardrobe", "Green scarf");
    field(host, "#personalize-theme", "Woodland");
    const affectPage1 = host.querySelector("#personalize-affect-page-1") as HTMLInputElement;
    expect(affectPage1).not.toBeNull();
    affectPage1.checked = true;
    affectPage1.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    const create = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Create Private Edition"))!;
    create.click();
    await vi.waitFor(() => expect(mockedApi.createPrivateEdition).toHaveBeenCalledTimes(1));
    expect(mockedApi.createPrivateEdition).toHaveBeenCalledWith({
      master_book_id: master.book.id,
      expected_master_revision: expectedRev,
      edition_title: `${master.book.title} (Gift Copy)`,
      slot_values: {},
      dedication_note: null,
      art_profile: {
        style_preset_id: "4-6",
        visual_name: "Avery",
        appearance: "Round glasses",
        wardrobe: "Green scarf",
        theme: "Woodland",
      },
      affected_scene_targets: [master.pages[0].id],
    });
    expect(mockedApi.createBook).not.toHaveBeenCalled();
    expect(mockedApi.updateBook).not.toHaveBeenCalled();
    expect(mockedApi.savePage).not.toHaveBeenCalled();
    expect(mockedApi.saveStudioConfig).not.toHaveBeenCalled();
    expect(mockedApi.deleteBook).not.toHaveBeenCalled();
    expect(JSON.stringify(master)).toBe(snapshot);
  });

  it("shows persisted creation hold decisions when a private edition is reopened",async()=>{
    mockedApi.getPrivateEditionReadiness.mockResolvedValue([{target_key:"cover",master_target_key:"cover",position:null,art_status:"held_needs_art",audio_status:"no_media",had_master_art:true,had_master_audio:false}]);
    const {host}=await mountStoryboard({book:makeBook(),pages:makePages()});
    await vi.waitFor(()=>expect(host.textContent).toContain("Private edition · 1 originally held illustrations"));
    expect(host.textContent).toContain("Private local backup available (not encrypted) · EPUB/JSON held · local PDF available");
    expect(findMenuItem(host,"Export EPUB")!.disabled).toBe(true);
    expect(findMenuItem(host,"Private backup (unencrypted)")!.disabled).toBe(false);
    expect(findMenuItem(host,"Export PDF")!.disabled).toBe(false);
  });

  it("allows explicit affected artwork hold in normal private personalization",async()=>{
    mockedApi.getRuntimeMode.mockResolvedValue(false);
    const master={book:makeBook({cover_image:"master-cover.png"}),pages:makePages(4)};
    mockedApi.createPrivateEdition.mockRejectedValueOnce(new Error("QA stops after request"));
    const {host}=await mountStoryboard(master);
    findMenuItem(host,"Personalize Local Copy")!.click();flushSync();
    const checkbox=host.querySelector("#personalize-affect-cover") as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    checkbox.checked=true;checkbox.dispatchEvent(new Event("change",{bubbles:true}));flushSync();
    [...host.querySelectorAll("button")].find(b=>b.textContent?.includes("Create Private Edition"))!.click();
    await vi.waitFor(()=>expect(mockedApi.createPrivateEdition).toHaveBeenCalledWith(expect.objectContaining({art_profile:null,affected_scene_targets:["cover"]})));
  });

  it("surfaces native transaction errors without sequential writes or deleteBook fallback", async () => {
    mockedApi.createPrivateEdition.mockRejectedValueOnce(new Error("master revision mismatch"));
    const master = { book: makeBook(), pages: makePages() };
    const snapshot = JSON.stringify(master);
    const { host } = await mountStoryboard(master);
    findMenuItem(host, "Personalize Local Copy")!.click(); flushSync();
    [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Create Private Edition"))!.click();
    await vi.waitFor(() => expect(host.querySelector('dialog[aria-labelledby="personalize-heading"] [role="alert"]')?.textContent).toContain("master revision mismatch"));
    expect(mockedApi.createPrivateEdition).toHaveBeenCalledTimes(1);
    expect(mockedApi.createBook).not.toHaveBeenCalled();
    expect(mockedApi.updateBook).not.toHaveBeenCalled();
    expect(mockedApi.savePage).not.toHaveBeenCalled();
    expect(mockedApi.saveStudioConfig).not.toHaveBeenCalled();
    expect(mockedApi.deleteBook).not.toHaveBeenCalled();
    expect(JSON.stringify(master)).toBe(snapshot);
  });
});

describe("explicit opt-in next-page Kokoro voice prefetch", () => {
  const kokoroVoices = [
    {
      name: "kokoro:af_heart",
      culture: "en-US",
      gender: "Female",
      engine: "kokoro-local",
      label: "Kokoro · Heart",
    },
  ];

  it("prepares next page only on explicit click, shows Prepared/Cached hit badges, and never autoplays", async () => {
    mockedApi.listOfflineVoices.mockResolvedValue(kokoroVoices);
    mockedApi.prepareNextPageNarration
      .mockResolvedValueOnce({
        status: "ready",
        book_id: "book-1",
        page_id: "page-2",
        cache_key: "k1",
        elapsed_ms: 350,
        timing_mode: "measured-segments",
        cache_hit: false,
        reason: null,
      })
      .mockResolvedValueOnce({
        status: "hit",
        book_id: "book-1",
        page_id: "page-2",
        cache_key: "k1",
        elapsed_ms: 2,
        timing_mode: "measured-segments",
        cache_hit: true,
        reason: null,
      });

    const { host } = await mountStoryboard({ book: makeBook(), pages: makePages(3) });
    host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Prepare next page voice");
    });
    expect(mockedApi.prepareNextPageNarration).not.toHaveBeenCalled();

    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll("#builder-panel-narration button")).find(
        (b) => b.textContent?.trim() === label,
      ) as HTMLButtonElement;

    findBtn("Prepare next page voice").click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".prefetch-badge")?.textContent?.trim()).toBe("Prepared");
    });
    expect(mockedApi.prepareNextPageNarration).toHaveBeenCalledWith(
      "book-1",
      "page-1",
      "kokoro:af_heart",
      0,
    );

    findBtn("Prepare next page voice").click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".prefetch-badge")?.textContent?.trim()).toBe("Cached hit");
    });
    expect(host.querySelector("#builder-panel-narration audio")).toBeNull();
  });

  it("shows Cancel while preparing, cancels on click, cancels on page switch, and skips already narrated next pages", async () => {
    mockedApi.listOfflineVoices.mockResolvedValue(kokoroVoices);
    let resolvePending!: (val: unknown) => void;
    mockedApi.prepareNextPageNarration.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }) as never,
    );
    mockedApi.cancelNarrationPrefetch.mockResolvedValue(1);

    const pages = makePages(3);
    pages[2] = { ...pages[2], audio_file: "saved-p3.wav" };
    const { host } = await mountStoryboard({ book: makeBook(), pages });
    host.querySelector<HTMLButtonElement>("#builder-tab-narration")!.click();
    flushSync();

    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Prepare next page voice");
    });

    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll("#builder-panel-narration button")).find(
        (b) => b.textContent?.trim() === label,
      ) as HTMLButtonElement | undefined;

    findBtn("Prepare next page voice")!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(findBtn("Cancel")).toBeDefined();
    });

    findBtn("Cancel")!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".prefetch-badge")?.textContent?.trim()).toBe("Cancelled");
    });
    expect(mockedApi.cancelNarrationPrefetch).toHaveBeenCalledTimes(1);

    resolvePending({
      status: "ready",
      book_id: "book-1",
      page_id: "page-2",
      cache_key: "late",
      elapsed_ms: 900,
      timing_mode: "unavailable",
      cache_hit: false,
      reason: null,
    });
    flushSync();
    expect(host.querySelector(".prefetch-badge")?.textContent?.trim()).toBe("Cancelled");

    // Switch to Page 2 whose next page (Page 3) already has saved audio -> Skipped.
    const page2Tab = Array.from(host.querySelectorAll('.page-strip [role="tab"]'))[1] as HTMLButtonElement;
    page2Tab.click();
    flushSync();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".prefetch-badge")).toBeNull();
    });

    findBtn("Prepare next page voice")!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".prefetch-badge")?.textContent?.trim()).toBe("Skipped");
    });
    expect(mockedApi.prepareNextPageNarration).toHaveBeenCalledTimes(1);
  });
});
