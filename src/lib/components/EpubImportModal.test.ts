import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { BookWithPages, PdfPreflightReport } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/internal/init-operations.js"),
);

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import EpubImportModal, {
  type EpubFidelityReport,
} from "./EpubImportModal.svelte";
import PdfPreflightModal from "./PdfPreflightModal.svelte";

const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

function makeEpubReport(overrides: Partial<EpubFidelityReport> = {}): EpubFidelityReport {
  return {
    import_token: "epub-tok-1",
    archive_sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    title: "The Lantern Bridge",
    author: "Clara Vance",
    language: "en-US",
    rights_statement: "CC BY-NC 4.0",
    trim: "trade-6x9",
    age_band: "7-9",
    is_fixed_layout: true,
    checklist: {
      has_cover: true,
      toc_entries: 3,
      chapters: 2,
      headings: 2,
      bold_runs: 4,
      italic_runs: 5,
      inline_images: 1,
      captions: 1,
      footnotes: 1,
      page_breaks: 2,
      fixed_layout: true,
    },
    warnings: ["Fixed-layout EPUB detected (rendition:layout=pre-paginated)."],
    pages: [
      {
        position: 1,
        chapter_title: "Chapter One",
        original_excerpt: "She held the bright lantern beside the whispering reeds[1].",
        pagemaster_text: "# Chapter One\n\nShe held the **bright** lantern beside the *whispering* reeds[1].\n\nNotes:\n[1] North bank reeds.",
        layout: "side-by-side",
        wrap_hint: true,
        caption: "Stone crossing at dusk.",
        image_alt: "A stone bridge over a brook",
        image_thumbnail_data_uri: "data:image/png;base64,iVBORw0KGgo=",
        has_footnotes: true,
      },
    ],
    can_commit: true,
    ...overrides,
  };
}

function makePdfReport(overrides: Partial<PdfPreflightReport> = {}): PdfPreflightReport {
  return {
    ok_to_export: true,
    trim: "square-8x8",
    trim_width_in: 8,
    trim_height_in: 8,
    include_bleed: false,
    bleed_in: 0,
    safe_margin_in: 0.75,
    overflow_errors: [],
    warnings: [],
    images: [
      {
        section: "Cover",
        page_position: null,
        source_width_px: 2400,
        source_height_px: 2400,
        placed_width_px: 2400,
        placed_height_px: 2400,
        placed_width_in: 6.2,
        placed_height_in: 3.04,
        effective_dpi: 387,
      },
      {
        section: "Page 1",
        page_position: 1,
        source_width_px: 800,
        source_height_px: 600,
        placed_width_px: 800,
        placed_height_px: 600,
        placed_width_in: 6.5,
        placed_height_in: 4.88,
        effective_dpi: 123,
      },
    ],
    ...overrides,
  };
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
});

afterEach(() => {
  for (const item of mounted.splice(0)) {
    unmount(item.app);
    item.host.remove();
  }
});

describe("EpubImportModal", () => {
  it("opens native dialog, exposes a single Cancel control, and restores focus on close", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    try {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const onClose = vi.fn();
      const onImported = vi.fn();
      const app = mount(EpubImportModal, {
        target: host,
        props: { onImported, onClose },
      });
      flushSync();
      mounted.push({ app, host });

      const dialog = host.querySelector("dialog[open]") as HTMLDialogElement;
      expect(dialog).not.toBeNull();
      expect(dialog.getAttribute("aria-labelledby")).toBe("epub-import-title");
      expect(document.activeElement?.id).toBe("epub-import-title");

      const cancelCloseBtns = Array.from(host.querySelectorAll("button")).filter((b) =>
        /^(Cancel|Close)$/i.test(b.textContent?.trim() ?? ""),
      );
      expect(cancelCloseBtns).toHaveLength(1);
      expect(cancelCloseBtns[0].textContent?.trim()).toBe("Cancel");

      cancelCloseBtns[0].click();
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it("renders fidelity checklist, warnings, side-by-side preview, and commits with edited overrides", async () => {
    const rep = makeEpubReport();
    const fakeBook: BookWithPages = {
      book: {
        id: "epub-book-1",
        title: "Custom Lantern Title",
        author: "Clara Vance",
        age_band: "8-12",
        page_count: 4,
        written_pages: 1,
        trim: "square-8x8",
        cover_color: "#8c3f1d",
        cover_image: "cover.png",
        cover_alt: "Cover",
        dedication: "",
        credits: "",
        is_sample: false,
        created_at: "1",
        updated_at: "1",
      },
      pages: [],
    };
    const onChooseEpub = vi.fn().mockResolvedValue(rep);
    const onCommitEpub = vi.fn().mockResolvedValue(fakeBook);
    const onImported = vi.fn();
    const onClose = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(EpubImportModal, {
      target: host,
      props: { onImported, onClose, onChooseEpub, onCommitEpub },
    });
    flushSync();
    mounted.push({ app, host });

    const chooseBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Choose EPUB File"),
    ) as HTMLButtonElement;
    chooseBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector(".epub-checklist-card")).not.toBeNull();
    });

    const text = host.textContent ?? "";
    expect(text).toContain("Cover found");
    expect(text).toContain("3 TOC entries");
    expect(text).toContain("2 chapters");
    expect(text).toContain("2 headings");
    expect(text).toContain("4 bold runs");
    expect(text).toContain("5 italic runs");
    expect(text).toContain("1 inline images");
    expect(text).toContain("1 captions");
    expect(text).toContain("1 footnotes");
    expect(text).toContain("2 page breaks");
    expect(text).toContain("Fixed layout (pre-paginated)");
    expect(text).toContain("Fixed-layout EPUB detected");
    expect(text).toContain("Original · Section 1");
    expect(text).toContain("PageMaster Spread · Page 1");
    expect(text).toContain("Stone crossing at dusk.");
    expect(text).toContain("Wrap art");
    expect(text).toContain("Footnotes");
    expect(host.querySelector("img.epub-mini-img")?.getAttribute("src")).toContain("data:image/png");

    // Override title, age band, and trim
    const titleInput = host.querySelector("#epub-override-title") as HTMLInputElement;
    titleInput.value = "Custom Lantern Title";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));

    const ageSelect = host.querySelector("#epub-override-age") as HTMLSelectElement;
    ageSelect.value = "8-12";
    ageSelect.dispatchEvent(new Event("change", { bubbles: true }));

    const trimSelect = host.querySelector("#epub-override-trim") as HTMLSelectElement;
    trimSelect.value = "square-8x8";
    trimSelect.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();

    const importBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Import Book"),
    ) as HTMLButtonElement;
    importBtn.click();

    await vi.waitFor(() => {
      expect(onCommitEpub).toHaveBeenCalledWith("epub-tok-1", rep.archive_sha256, {
        title: "Custom Lantern Title",
        author: "Clara Vance",
        age_band: "8-12",
        trim: "square-8x8",
      });
      expect(onImported).toHaveBeenCalledWith(fakeBook);
    });
  });

  it("handles dropped .epub file bytes and rejects non-epub drops", async () => {
    const rep = makeEpubReport({ import_token: "drop-tok-2" });
    const onInspectEpubBytes = vi.fn().mockResolvedValue(rep);
    const onDiscardEpub = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(EpubImportModal, {
      target: host,
      props: {
        onImported: vi.fn(),
        onClose,
        onInspectEpubBytes,
        onDiscardEpub,
      },
    });
    flushSync();
    mounted.push({ app, host });

    const dropzone = host.querySelector(".epub-dropzone") as HTMLElement;

    // Non-epub drop shows error
    const badFile = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
    const badEvt = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(badEvt, "dataTransfer", {
      value: { files: [badFile], getData: () => "" },
    });
    dropzone.dispatchEvent(badEvt);
    flushSync();
    expect(host.textContent).toContain("Only .epub files");

    // Valid .epub drop triggers inspect
    const epubBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const goodFile = new File([epubBytes], "story.epub", { type: "application/epub+zip" });
    if (!goodFile.arrayBuffer) {
      goodFile.arrayBuffer = async () => epubBytes.buffer;
    }
    const goodEvt = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(goodEvt, "dataTransfer", {
      value: { files: [goodFile], getData: () => "" },
    });
    dropzone.dispatchEvent(goodEvt);

    await vi.waitFor(() => {
      flushSync();
      expect(onInspectEpubBytes).toHaveBeenCalledWith("story.epub", expect.any(Uint8Array));
      const titleInput = host.querySelector("#epub-override-title") as HTMLInputElement;
      expect(titleInput?.value).toBe("The Lantern Bridge");
    });

    // Cancel discards staged token
    const cancelBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    ) as HTMLButtonElement;
    cancelBtn.click();
    await vi.waitFor(() => {
      expect(onDiscardEpub).toHaveBeenCalledWith("drop-tok-2");
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects oversized and empty EPUB drops before reading bytes without losing a valid preview", async () => {
    const existing = makeEpubReport({ import_token: "existing-preview" });
    const replacement = makeEpubReport({ import_token: "replacement-preview", title: "New Story" });
    const onChooseEpub = vi.fn().mockResolvedValue(existing);
    const onInspectEpubBytes = vi.fn().mockResolvedValue(replacement);
    const onDiscardEpub = vi.fn().mockResolvedValue(undefined);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(EpubImportModal, {
      target: host,
      props: { onImported: vi.fn(), onClose: vi.fn(), onChooseEpub, onInspectEpubBytes, onDiscardEpub },
    });
    flushSync();
    mounted.push({ app, host });
    const choose = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Choose EPUB File"),
    )!;
    choose.click();
    await vi.waitFor(() => expect(host.querySelector(".epub-checklist-card")).not.toBeNull());
    const dropzone = host.querySelector(".epub-dropzone") as HTMLElement;
    function drop(file: File) {
      const event = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(event, "dataTransfer", { value: { files: [file], getData: () => "" } });
      dropzone.dispatchEvent(event);
      flushSync();
    }
    const tooLarge = new File([], "huge.epub");
    Object.defineProperty(tooLarge, "size", { value: 72 * 1024 * 1024 + 1 });
    const oversizedRead = vi.fn().mockResolvedValue(new ArrayBuffer(1));
    tooLarge.arrayBuffer = oversizedRead;
    drop(tooLarge);
    expect(host.textContent).toContain("EPUB archive exceeds the 72 MiB safety limit.");
    expect(oversizedRead).not.toHaveBeenCalled();
    expect(onInspectEpubBytes).not.toHaveBeenCalled();
    expect(onDiscardEpub).not.toHaveBeenCalled();
    expect(host.querySelector(".epub-checklist-card")).not.toBeNull();

    const empty = new File([], "empty.epub");
    const emptyRead = vi.fn().mockResolvedValue(new ArrayBuffer(0));
    empty.arrayBuffer = emptyRead;
    drop(empty);
    expect(host.textContent).toContain("The selected EPUB file is empty.");
    expect(emptyRead).not.toHaveBeenCalled();
    expect(onInspectEpubBytes).not.toHaveBeenCalled();
    expect(onDiscardEpub).not.toHaveBeenCalled();
    expect(host.querySelector(".epub-checklist-card")).not.toBeNull();

    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const valid = new File([bytes], "valid.epub");
    valid.arrayBuffer = vi.fn().mockResolvedValue(bytes.buffer);
    drop(valid);
    await vi.waitFor(() => {
      flushSync();
      expect(onDiscardEpub).toHaveBeenCalledExactlyOnceWith("existing-preview");
      expect(onInspectEpubBytes).toHaveBeenCalledExactlyOnceWith("valid.epub", bytes);
      expect((host.querySelector("#epub-override-title") as HTMLInputElement)?.value).toBe("New Story");
      expect(host.textContent).not.toContain("The selected EPUB file is empty.");
    });
  });

  it("blocks commit when can_commit is false and prevents Esc while commit is in flight", async () => {
    const blocked = makeEpubReport({ can_commit: false, warnings: ["Page 1 exceeds 32 KiB."] });
    const onChooseEpub = vi.fn().mockResolvedValueOnce(blocked).mockResolvedValueOnce(makeEpubReport());
    let finishCommit!: (book: BookWithPages) => void;
    const onCommitEpub = vi.fn().mockReturnValue(new Promise((r) => (finishCommit = r)));
    const onClose = vi.fn();
    const onImported = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(EpubImportModal, {
      target: host,
      props: { onImported, onClose, onChooseEpub, onCommitEpub },
    });
    flushSync();
    mounted.push({ app, host });

    const chooseBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Choose EPUB File"),
    ) as HTMLButtonElement;
    chooseBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain("Page 1 exceeds 32 KiB.");
    });
    expect(
      Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Import Book"),
      ),
    ).toBeUndefined();

    // Load committable report and verify in-flight lock
    chooseBtn.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        Array.from(host.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("Import Book"),
        ),
      ).toBeDefined();
    });

    const importBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Import Book"),
    ) as HTMLButtonElement;
    importBtn.click();
    flushSync();

    const dialog = host.querySelector("dialog")!;
    const cancelEvt = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancelEvt);
    expect(cancelEvt.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    finishCommit({ book: { id: "done" } as BookWithPages["book"], pages: [] });
    await vi.waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
  });
});

describe("PdfPreflightModal", () => {
  it("displays trim, safe margin, bleed toggle, per-image DPI table, and triggers confirm", async () => {
    const onToggleBleed = vi.fn();
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const report = makePdfReport({
      warnings: [
        {
          section: "Page 1",
          page_position: 1,
          code: "very_low_dpi",
          message: "Page 1 artwork is 123 DPI (below 150 DPI).",
        },
      ],
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(PdfPreflightModal, {
      target: host,
      props: {
        bookTitle: "Bramble the Brave Bunny",
        trimLabelText: "Square 8×8 in",
        report,
        busy: false,
        exporting: false,
        includeBleed: false,
        onToggleBleed,
        onConfirm,
        onClose,
      },
    });
    flushSync();
    mounted.push({ app, host });

    const dialog = host.querySelector("dialog[open]") as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("aria-labelledby")).toBe("pdf-preflight-title");

    // Only one Cancel/Close button
    const cancelBtns = Array.from(host.querySelectorAll("button")).filter((b) =>
      /^(Cancel|Close)$/i.test(b.textContent?.trim() ?? ""),
    );
    expect(cancelBtns).toHaveLength(1);
    expect(cancelBtns[0].textContent?.trim()).toBe("Cancel");

    const text = host.textContent ?? "";
    expect(text).toContain("Bramble the Brave Bunny");
    expect(text).toContain("Square 8×8 in");
    expect(text).toContain("0.75 in");
    expect(text).toContain("387 DPI");
    expect(text).toContain("123 DPI");
    expect(text).toContain("Page 1 artwork is 123 DPI");

    const bleedBox = host.querySelector('[data-testid="preflight-bleed-checkbox"]') as HTMLInputElement;
    bleedBox.click();
    expect(onToggleBleed).toHaveBeenCalledWith(true);

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save Print PDF"),
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("blocks Save Print PDF on overflow errors and wires Go to Page N", async () => {
    const onJumpToPage = vi.fn();
    const onClose = vi.fn();
    const report = makePdfReport({
      ok_to_export: false,
      overflow_errors: [
        {
          section: "Page 3",
          page_position: 3,
          code: "text_overflow",
          message: "Page 3 overflows by 2 line(s).",
        },
      ],
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = mount(PdfPreflightModal, {
      target: host,
      props: {
        bookTitle: "Long Story",
        trimLabelText: "Trade 6×9 in",
        report,
        busy: false,
        exporting: false,
        includeBleed: true,
        onToggleBleed: vi.fn(),
        onConfirm: vi.fn(),
        onClose,
        onJumpToPage,
      },
    });
    flushSync();
    mounted.push({ app, host });

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Save Print PDF"),
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    const jumpBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Go to Page 3"),
    ) as HTMLButtonElement;
    expect(jumpBtn).toBeDefined();
    jumpBtn.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJumpToPage).toHaveBeenCalledWith(3);
  });
});
