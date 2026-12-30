import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, type Component } from "svelte";
import type { Book, BookWithPages } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);

vi.mock("../api", () => ({
  listBooks: vi.fn(),
  getRuntimeMode: vi.fn(() => Promise.resolve(true)),
  readCoverImage: vi.fn(),
  deleteBook: vi.fn(),
  exportPdf: vi.fn(),
  exportEpub: vi.fn(),
  importBackup: vi.fn(),
  importOfflinePack: vi.fn(),
  pickAndInspectContentBundle: vi.fn(),
  commitContentBundle: vi.fn(),
  discardContentBundle: vi.fn(),
}));

import * as api from "../api";
import BookCard from "./BookCard.svelte";
import NewBookForm from "./NewBookForm.svelte";
import Shelf from "./Shelf.svelte";
import SpineShelf from "./SpineShelf.svelte";

const mockedApi = vi.mocked(api);
const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    id: "book-1",
    title: "Mossy Brook",
    author: "Nate",
    age_band: "4-7",
    page_count: 8,
    written_pages: 4,
    trim: "square-8x8",
    cover_color: "#334b76",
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

function mountComponent<Props extends Record<string, any>>(
  Comp: Component<Props, any, any>,
  props: Props,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = mount(Comp, { target: host, props });
  flushSync();
  mounted.push({ app, host });
  return host;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedApi.getRuntimeMode.mockResolvedValue(true);
});

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.app);
    entry.host.remove();
  }
});

describe("BookCard cover showcase and progress", () => {
  it("renders cloth-bound fallback with cover_color when coverUri is null, and completion progress bar", () => {
    const book = makeBook({ written_pages: 6, page_count: 8, cover_color: "#7a3647" });
    const host = mountComponent(BookCard, {
      book,
      coverUri: null,
      trimLabel: "Square 8×8 in",
      deleting: false,
      exporting: false,
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onExportPdf: vi.fn(),
      onExportEpub: vi.fn(),
      onDelete: vi.fn(),
    });

    const coverBox = host.querySelector(".book-card-cover") as HTMLElement;
    expect(coverBox.getAttribute("style")).toContain("--cover-color: #7a3647");
    expect(coverBox.querySelector("img")).toBeNull();
    expect(coverBox.querySelector(".cover-cloth-card")).not.toBeNull();

    const bar = host.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("6");
    expect(bar.getAttribute("aria-valuemax")).toBe("8");
    const fill = bar.querySelector(".progress-fill") as HTMLElement;
    expect(fill.getAttribute("style")).toContain("width: 75%");
  });

  it("renders cover thumbnail image when coverUri is provided", () => {
    const book = makeBook({ cover_image: "cover.png", cover_alt: "Blue brook cover" });
    const host = mountComponent(BookCard, {
      book,
      coverUri: "data:image/png;base64,BOOKCOVER",
      trimLabel: "Square 8×8 in",
      deleting: false,
      exporting: false,
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onExportPdf: vi.fn(),
      onExportEpub: vi.fn(),
      onDelete: vi.fn(),
    });

    const img = host.querySelector(".book-card-cover img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toBe("data:image/png;base64,BOOKCOVER");
    expect(img.alt).toBe("Blue brook cover");
    expect(host.querySelector(".cover-cloth-card")).toBeNull();
  });
});

describe("SpineShelf cover showcase", () => {
  it("applies book.cover_color to spines and switches between cloth fallback and cover thumbnail in details", () => {
    const books = [
      makeBook({ id: "b1", title: "Cloth Book", cover_color: "#2a5c4f", cover_image: null }),
      makeBook({
        id: "b2",
        title: "Illustrated Book",
        cover_color: "#4e3f6b",
        cover_image: "cover.png",
        cover_alt: "Purple sky cover",
        written_pages: 8,
        page_count: 8,
      }),
    ];

    const host = mountComponent(SpineShelf, {
      books,
      coverUris: { b2: "data:image/png;base64,SPINE2" },
      deletingId: null,
      exportingId: null,
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onExportPdf: vi.fn(),
      onExportEpub: vi.fn(),
      onDelete: vi.fn(),
    });

    const spines = host.querySelectorAll("button.book-spine");
    expect(spines.length).toBe(2);
    expect(spines[0].getAttribute("style")).toContain("--spine-color: #2a5c4f");
    expect(spines[1].getAttribute("style")).toContain("--spine-color: #4e3f6b");

    // No auto-select on mount: shows non-intrusive prompt bar
    expect(host.querySelector(".spine-prompt-bar")?.textContent).toContain(
      "Select a book on the shelf to read, edit, or export.",
    );
    expect(host.querySelector(".spine-cover-thumb")).toBeNull();

    // Select first book -> cloth mini fallback
    (spines[0] as HTMLButtonElement).click();
    flushSync();
    expect(host.querySelector(".spine-cover-thumb .cover-cloth-mini")).not.toBeNull();
    expect(host.querySelector(".spine-cover-thumb img")).toBeNull();

    // Select second book -> thumbnail image and 100% progress bar
    (spines[1] as HTMLButtonElement).click();
    flushSync();

    const img = host.querySelector(".spine-cover-thumb img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toBe("data:image/png;base64,SPINE2");
    expect(img.alt).toBe("Purple sky cover");
    expect(host.querySelector(".spine-details .progress-fill.is-complete")).not.toBeNull();
  });

  it("does not silently auto-select when filtering or sorting removes the active book, and keeps selection if still present", async () => {
    localStorage.clear();
    const books = [
      makeBook({ id: "b1", title: "Alpha Tale", author: "Alice" }),
      makeBook({ id: "b2", title: "Zebra Tale", author: "Zed" }),
    ];
    mockedApi.listBooks.mockResolvedValue(books);

    const host = mountComponent(Shelf, {
      viewMode: "spine",
      onViewModeChange: vi.fn(),
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onNew: vi.fn(),
    });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelectorAll("button.book-spine").length).toBe(2);
    });

    // Initially no book selected
    expect(host.querySelector(".spine-prompt-bar")).not.toBeNull();
    expect(host.querySelector(".spine-details h3")).toBeNull();

    // Click second spine (Zebra Tale)
    const spines = host.querySelectorAll<HTMLButtonElement>("button.book-spine");
    spines[1].click();
    flushSync();
    expect(host.querySelector(".spine-details h3")?.textContent?.trim()).toBe("Zebra Tale");

    // Sort by title: Zebra Tale stays selected even though Alpha Tale is first
    const sortSel = host.querySelector<HTMLSelectElement>('select[aria-label="Sort books"]')!;
    sortSel.value = "title";
    sortSel.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    expect(host.querySelector(".spine-details h3")?.textContent?.trim()).toBe("Zebra Tale");

    // Filter to Alpha only: Zebra Tale is filtered out -> shows prompt bar instead of auto-selecting Alpha Tale
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = "Alpha";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(host.querySelectorAll("button.book-spine").length).toBe(1);
    expect(host.querySelector(".spine-details h3")).toBeNull();
    expect(host.querySelector(".spine-prompt-bar")).not.toBeNull();
  });
});

it("imports one explicitly chosen verified offline pack and never calls ordinary backup or network",async()=>{
  localStorage.clear();mockedApi.listBooks.mockResolvedValue([makeBook()]);
  const downloaded=makeBook({id:"downloaded-id",title:"Downloaded fictional pack"});
  mockedApi.importOfflinePack.mockResolvedValueOnce({book:downloaded,pages:[]});
  const host=mountComponent(Shelf,{viewMode:"list",isReviewMode:false,onViewModeChange:vi.fn(),onOpen:vi.fn(),onEdit:vi.fn(),onNew:vi.fn()});
  await vi.waitFor(()=>{flushSync();expect(host.querySelectorAll(".book-card")).toHaveLength(1);});
  host.querySelector<HTMLButtonElement>('button[aria-controls="library-import-menu"]')!.click();flushSync();
  const action=[...host.querySelectorAll<HTMLButtonElement>('#library-import-menu [role="menuitem"]')].find(b=>b.textContent?.trim()==="Import Verified Offline Pack")!;
  expect(action.title).toContain("choose both");action.click();
  await vi.waitFor(()=>{flushSync();expect(host.querySelectorAll(".book-card")).toHaveLength(2);expect(host.textContent).toContain("Downloaded fictional pack");});
  expect(mockedApi.importOfflinePack).toHaveBeenCalledOnce();expect(mockedApi.importBackup).not.toHaveBeenCalled();
  mockedApi.importOfflinePack.mockRejectedValueOnce(new Error("This offline pack edition already exists."));
  host.querySelector<HTMLButtonElement>('button[aria-controls="library-import-menu"]')!.click();flushSync();
  [...host.querySelectorAll<HTMLButtonElement>('#library-import-menu [role="menuitem"]')].find(b=>b.textContent?.trim()==="Import Verified Offline Pack")!.click();
  await vi.waitFor(()=>{flushSync();expect(host.textContent).toContain("This offline pack edition already exists.");});
  expect(host.querySelectorAll(".book-card")).toHaveLength(2);
});

it("exposes local illustrations in normal library while leaving review bundle gate closed",async()=>{
  mockedApi.getRuntimeMode.mockResolvedValue(false);mockedApi.listBooks.mockResolvedValue([makeBook()]);
  const open=vi.fn();
  const host=mountComponent(Shelf,{viewMode:"list",isReviewMode:false,onViewModeChange:vi.fn(),onOpen:vi.fn(),onEdit:vi.fn(),onNew:vi.fn(),onOpenArtwork:open});
  await vi.waitFor(()=>{flushSync();expect(host.querySelector(".book-card")).not.toBeNull();});
  const menu=host.querySelector<HTMLButtonElement>('button[aria-controls="library-menu"]')!;menu.click();flushSync();
  const action=[...host.querySelectorAll<HTMLButtonElement>('#library-menu [role="menuitem"]')].find(b=>b.textContent?.trim()==="Illustrations");
  expect(action).toBeTruthy();action!.click();expect(open).toHaveBeenCalledOnce();
  host.querySelector<HTMLButtonElement>('button[aria-controls="library-import-menu"]')!.click();flushSync();
  expect(host.querySelector("#library-import-menu")?.textContent).not.toContain("Import Bundle");
});

describe("Shelf cover loading and Import Backup wiring", () => {
  it("fetches cover URIs for books with cover_image and wires Import Backup", async () => {
    const initialBooks = [
      makeBook({ id: "b1", title: "Book One", cover_image: "c1.png", cover_alt: "Cover one" }),
      makeBook({ id: "b2", title: "Book Two", cover_image: null }),
    ];
    const importedBookWithPages: BookWithPages = {
      book: makeBook({ id: "b3", title: "Imported Tale", cover_color: "#6b5825" }),
      pages: [],
    };

    mockedApi.listBooks.mockResolvedValue(initialBooks);
    mockedApi.readCoverImage.mockResolvedValue("data:image/png;base64,C1");
    mockedApi.importBackup.mockResolvedValue(importedBookWithPages);

    const host = mountComponent(Shelf, {
      viewMode: "list",
      onViewModeChange: vi.fn(),
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onNew: vi.fn(),
    });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelectorAll(".book-card").length).toBe(2);
      const firstImg = host.querySelector(".book-card-cover img") as HTMLImageElement | null;
      expect(firstImg?.src).toBe("data:image/png;base64,C1");
    });

    // Only fetched cover for b1 (where cover_image !== null)
    expect(mockedApi.readCoverImage).toHaveBeenCalledTimes(1);
    expect(mockedApi.readCoverImage).toHaveBeenCalledWith("b1");

    const importMenuBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Import Book"),
    )!;
    expect(importMenuBtn).toBeDefined();
    importMenuBtn.click();
    flushSync();
    const importBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("#library-import-menu button")).find((b) =>
      b.textContent?.includes("Import Backup (.pagemaster)"),
    )!;
    expect(importBtn).toBeDefined();
    importBtn.click();

    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.importBackup).toHaveBeenCalledTimes(1);
      expect(host.querySelectorAll(".book-card").length).toBe(3);
      expect(host.textContent).toContain("Imported Tale");
    });

    const menuBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Menu"),
    )!;
    menuBtn.click();
    flushSync();
    expect(
      Array.from(host.querySelectorAll("#library-menu button")).some((b) =>
        b.textContent?.includes("Import Backup"),
      ),
    ).toBe(false);
  });

  it("uses trim-accurate --trim-aspect, unified Text complete badge, and non-destructive QA filter", async () => {
    localStorage.clear();
    const books = [
      makeBook({
        id: "real",
        title: "Real Book",
        author: "Nate",
        trim: "portrait-8.5x11",
        written_pages: 8,
        page_count: 8,
      }),
      makeBook({ id: "qa1", title: "Muse QA", author: "muse", trim: "trade-6x9" }),
      makeBook({ id: "qa2", title: "V16 QA", author: "muse", trim: "square-8x8" }),
    ];

    const spineHost = mountComponent(SpineShelf, {
      books: [books[0]],
      coverUris: {},
      deletingId: null,
      exportingId: null,
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onExportPdf: vi.fn(),
      onExportEpub: vi.fn(),
      onDelete: vi.fn(),
    });
    (spineHost.querySelector("button.book-spine") as HTMLButtonElement).click();
    flushSync();
    expect(spineHost.querySelector(".spine-cover-thumb")?.getAttribute("style")).toContain(
      "--trim-aspect: 8.5 / 11",
    );
    expect(spineHost.querySelector(".badge-done")?.textContent?.trim()).toBe("Text complete");

    const cardHost = mountComponent(BookCard, {
      book: books[0],
      coverUri: null,
      trimLabel: "Portrait 8.5×11 in",
      deleting: false,
      exporting: false,
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onExportPdf: vi.fn(),
      onExportEpub: vi.fn(),
      onDelete: vi.fn(),
    });
    expect(cardHost.querySelector(".book-card-cover")?.getAttribute("style")).toContain(
      "--trim-aspect: 8.5 / 11",
    );
    expect(cardHost.querySelector(".badge-done")?.textContent?.trim()).toBe("Text complete");

    mockedApi.listBooks.mockResolvedValue(books);
    const shelfHost = mountComponent(Shelf, {
      viewMode: "list",
      onViewModeChange: vi.fn(),
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onNew: vi.fn(),
    });

    await vi.waitFor(() => {
      flushSync();
      expect(shelfHost.querySelectorAll(".book-card").length).toBe(1);
    });
    expect(mockedApi.deleteBook).not.toHaveBeenCalled();

    const menuBtn = Array.from(shelfHost.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Menu"),
    )!;
    menuBtn.click();
    flushSync();
    const showQaBtn = Array.from(shelfHost.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Show 2 QA test books"),
    ) as HTMLButtonElement;
    expect(showQaBtn).toBeDefined();
    showQaBtn.click();
    flushSync();

    expect(shelfHost.querySelectorAll(".book-card").length).toBe(3);
    expect(mockedApi.deleteBook).not.toHaveBeenCalled();
    localStorage.clear();
  });
});

describe("animated shelf changed interaction gates",()=>{
  it("shows existing cover on the shelf; tap selects, Enter opens once, repeat and deleting target do not open",()=>{
    const first=makeBook({id:"one",title:"First",cover_image:"actual.png",cover_alt:"Original cover"});
    const second=makeBook({id:"two",title:"Second"});
    const blocked=makeBook({id:"three",title:"Deleting"});
    const onOpen=vi.fn();
    const host=mountComponent(SpineShelf,{
      books:[first,second,blocked],coverUris:{one:"data:image/png;base64,QAURI"},
      deletingId:"three",exportingId:null,onOpen,onEdit:vi.fn(),onExportPdf:vi.fn(),onExportEpub:vi.fn(),onDelete:vi.fn(),
    });
    const buttons=host.querySelectorAll<HTMLButtonElement>("button.book-spine");
    expect(buttons[0].querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,QAURI");
    expect(buttons[1].textContent).toContain("No cover artwork");
    buttons[1].click();flushSync();
    expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
    expect(onOpen).not.toHaveBeenCalled();
    buttons[0].focus();
    const enter=new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true});
    buttons[0].dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);expect(onOpen).toHaveBeenCalledWith(first);
    buttons[0].dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",repeat:true,bubbles:true,cancelable:true}));
    buttons[2].dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
    expect(onOpen).toHaveBeenCalledTimes(1);expect(buttons[2].disabled).toBe(true);
  });

  it("recovers from a broken original-cover URI without inventing artwork and keeps Read available",()=>{
    const book=makeBook({id:"one",cover_image:"missing.png"});
    const onOpen=vi.fn();
    const host=mountComponent(SpineShelf,{
      books:[book],coverUris:{one:"data:image/png;base64,BROKEN"},deletingId:null,exportingId:null,onOpen,onEdit:vi.fn(),onExportPdf:vi.fn(),onExportEpub:vi.fn(),onDelete:vi.fn(),
    });
    (host.querySelector("button.book-spine") as HTMLButtonElement).click();
    flushSync();
    host.querySelector(".shelf-book-art img")!.dispatchEvent(new Event("error"));flushSync();
    expect(host.querySelector(".shelf-book-art img")).toBeNull();
    expect(host.querySelector(".spine-cover-thumb img")).toBeNull();
    expect(host.textContent).toContain("Cover unavailable");
    const read=Array.from(host.querySelectorAll("button")).find((b)=>b.textContent?.trim()==="Read")!;
    read.click();expect(onOpen).toHaveBeenCalledWith(book);
  });

  it("uses static accessible bookshelf for explicit reduced-motion 3D selection and has authored no-motion CSS",async()=>{
    mockedApi.listBooks.mockResolvedValue([makeBook()]);
    const toggle=vi.fn();
    const host=mountComponent(Shelf,{
      viewMode:"3d",reduceMotion:true,systemReduced:false,onToggleMotion:toggle,
      onViewModeChange:vi.fn(),onOpen:vi.fn(),onEdit:vi.fn(),onNew:vi.fn(),
    });
    await vi.waitFor(()=>{flushSync();expect(host.querySelector(".book-spine")).not.toBeNull();});
    expect(host.querySelector(".shelf3d-stage")).toBeNull();
    expect(host.textContent).toContain("Reduced motion is on");
    const menuBtn=Array.from(host.querySelectorAll("button")).find((b)=>b.textContent?.includes("Menu"))!;
    menuBtn.click();flushSync();
    const toggleBtn=Array.from(host.querySelectorAll("button")).find((b)=>b.textContent?.trim()==="Motion reduced")!;
    expect(toggleBtn.getAttribute("aria-checked")).toBe("true");
    toggleBtn.click();expect(toggle).toHaveBeenCalledTimes(1);
    const stylesheet=readFileSync("src/app.css","utf8");
    expect(stylesheet).toContain(".reduce-motion .reader-enter {animation:none;}");
    expect(stylesheet).toMatch(/@media \(prefers-reduced-motion:reduce\)\s*\{\s*\.reader-enter \{animation:none;/);
    expect(stylesheet).toContain(".reduce-motion .book-spine.is-active {transition:none!important;transform:none!important;}");
  });
});
describe("full multi-shelf bookcase and search/filter/sort",()=>{
 it("renders all 14 books across multiple wooden bookcase rows with More action menu",async()=>{
  localStorage.clear();
  mockedApi.listBooks.mockResolvedValue(Array.from({length:14},(_,i)=>makeBook({id:"p"+i,title:"Edition "+(i+1)})));
  const host=mountComponent(Shelf,{viewMode:"spine",onViewModeChange:vi.fn(),onOpen:vi.fn(),onEdit:vi.fn(),onNew:vi.fn()});
  await vi.waitFor(()=>{flushSync();expect(host.querySelectorAll(".book-spine").length).toBe(14);});
  expect(host.querySelectorAll(".bookcase-row").length).toBeGreaterThanOrEqual(2);
  expect(host.querySelector(".shelf-pagination")).toBeNull();
  (host.querySelector("button.book-spine") as HTMLButtonElement).click();
  flushSync();
  const moreBtn=Array.from(host.querySelectorAll<HTMLButtonElement>(".spine-details button")).find(b=>b.textContent?.includes("More"))!;
  moreBtn.click();flushSync();
  expect(host.querySelector(".spine-details .action-menu-popover")?.textContent).toContain("Delete");
 });

 it("filters 24 books by title, author, audience, sorts by title, and hides Import Bundle in normal mode", async () => {
  localStorage.clear();
  const twentyFour = Array.from({ length: 24 }, (_, i) =>
    makeBook({
      id: "b" + i,
      title: i === 23 ? "Lantern Fox" : i === 0 ? "Alpha Tale" : `Storybook ${i + 1}`,
      author: i === 17 ? "Beatrix Potter" : "Nate",
      age_band: i === 5 ? "14-18" : "4-7",
      written_pages: i === 0 ? 8 : 3,
      page_count: 8,
    }),
  );
  mockedApi.listBooks.mockResolvedValue(twentyFour);
  mockedApi.getRuntimeMode.mockResolvedValue(false);

  const host = mountComponent(Shelf, {
    viewMode: "list",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
  });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelectorAll(".book-card").length).toBe(24);
  });
  const importMenuBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Import Book"))!;
  importMenuBtn.click();
  flushSync();
  expect(Array.from(host.querySelectorAll("#library-import-menu button")).some((b) => b.textContent?.includes("Import Bundle"))).toBe(false);
  const menuBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Menu"))!;
  menuBtn.click();
  flushSync();
  expect(Array.from(host.querySelectorAll("#library-menu button")).some((b) => /Import (Backup|EPUB|Bundle)/.test(b.textContent ?? ""))).toBe(false);

  const badges = Array.from(host.querySelectorAll(".book-card .badge")).map((b) => b.textContent?.trim());
  expect(badges).toContain("Text complete");
  expect(badges).toContain("In progress");

  // Sort by title places Alpha Tale first
  const sortSel = host.querySelector<HTMLSelectElement>('select[aria-label="Sort books"]')!;
  sortSel.value = "title";
  sortSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelector(".book-card h3")?.textContent?.trim()).toBe("Alpha Tale");

  // Audience filter isolates Young Adult (14-18) separately from Adult & College
  const audSel = host.querySelector<HTMLSelectElement>('select[aria-label="Filter by audience"]')!;
  audSel.value = "young-adult";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll(".book-card").length).toBe(1);
  expect(host.textContent).toContain("Storybook 6");
  audSel.value = "adult";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll(".book-card").length).toBe(0);
  audSel.value = "all";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  const search = host.querySelector<HTMLInputElement>('input[type="search"][aria-label="Search books by title or author"]')!;
  search.value = "beatrix";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll(".book-card").length).toBe(1);
  expect(host.textContent).toContain("Storybook 18");

  search.value = "no-such-title";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll(".book-card").length).toBe(0);
  const clearBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Clear search")!;
  clearBtn.click();
  flushSync();
  expect(host.querySelectorAll(".book-card").length).toBe(24);
 });

 it("wires optional onImportEpub in Import Book popover next to + New Book, avoids duplicates in Menu, and keeps BookCard clean", async () => {
  localStorage.clear();
  const sampleBook = makeBook({ id: "b1", title: "Lantern Tale", author: "Clara Bell" });
  mockedApi.listBooks.mockResolvedValue([sampleBook]);
  const onImportEpub = vi.fn();
  const onPreflightPdf = vi.fn();

  const host = mountComponent(Shelf, {
    viewMode: "list",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
    onImportEpub,
    onPreflightPdf,
  });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelectorAll(".book-card").length).toBe(1);
  });

  // Author is shown once on BookCard and Delete is inside More menu, not top-level
  const card = host.querySelector(".book-card")!;
  expect(card.textContent?.match(/Clara Bell/g)?.length).toBe(1);
  const topButtons = Array.from(card.querySelectorAll(".card-actions > button")).map((b) =>
    b.textContent?.trim(),
  );
  expect(topButtons).toEqual(["Read", "Builder"]);

  // Import Book sits right beside + New Book in hero-actions
  const heroActions = host.querySelector(".hero-actions")!;
  const newBtn = Array.from(heroActions.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("+ New Book"),
  )!;
  const importMenuWrap = newBtn.nextElementSibling!;
  const importMenuBtn = importMenuWrap.querySelector("button")!;
  expect(importMenuBtn.textContent).toContain("Import Book");
  importMenuBtn.click();
  flushSync();
  const importEpubBtn = Array.from(host.querySelectorAll('#library-import-menu [role="menuitem"]')).find(
    (b) => b.textContent?.trim() === "Import EPUB (.epub)",
  ) as HTMLButtonElement;
  expect(importEpubBtn).toBeDefined();
  importEpubBtn.click();
  flushSync();
  expect(onImportEpub).toHaveBeenCalledTimes(1);

  // Menu popover does not duplicate Import EPUB or Import Backup
  const menuBtn = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Menu"),
  )!;
  menuBtn.click();
  flushSync();
  expect(
    Array.from(host.querySelectorAll('#library-menu [role="menuitem"]')).some((b) =>
      /Import (Backup|EPUB)/.test(b.textContent ?? ""),
    ),
  ).toBe(false);

  // BookCard More -> Export PDF calls onPreflightPdf instead of direct exportPdf
  const moreBtn = card.querySelector<HTMLButtonElement>('button[aria-label*="More actions"]')!;
  moreBtn.click();
  flushSync();
  const exportPdfBtn = Array.from(card.querySelectorAll('[role="menuitem"]')).find(
    (b) => b.textContent?.trim() === "Export PDF",
  ) as HTMLButtonElement;
  exportPdfBtn.click();
  flushSync();
  expect(onPreflightPdf).toHaveBeenCalledWith(sampleBook);
  expect(mockedApi.exportPdf).not.toHaveBeenCalled();
 });

 it("renders live cover, spine, trim, and layout preview in NewBookForm with one Back/Cancel button", () => {
  const onCancel = vi.fn();
  const host = mountComponent(NewBookForm, {
    onCreated: vi.fn(),
    onCancel,
  });

  // Single Back/Cancel button
  const cancelButtons = Array.from(host.querySelectorAll("button")).filter((b) =>
    /Library|Cancel/i.test(b.textContent ?? ""),
  );
  expect(cancelButtons.length).toBe(1);

  const preview = host.querySelector(".newbook-preview-card")!;
  expect(preview).not.toBeNull();
  expect(preview.textContent).toContain("Untitled Book");
  expect(preview.textContent).toContain("Art Top");
  expect(preview.textContent).toContain("Square 8×8 in");

  const titleInput = host.querySelector("#book-title") as HTMLInputElement;
  titleInput.value = "River Lantern";
  titleInput.dispatchEvent(new Event("input", { bubbles: true }));
  const authorInput = host.querySelector("#book-author") as HTMLInputElement;
  authorInput.value = "M. Fox";
  authorInput.dispatchEvent(new Event("input", { bubbles: true }));
  const ageSelect = host.querySelector("#book-age") as HTMLSelectElement;
  ageSelect.value = "7-9";
  ageSelect.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(preview.textContent).toContain("River Lantern");
  expect(preview.textContent).toContain("M. Fox");
  expect(preview.textContent).toContain("Side-by-Side");
  expect(preview.textContent).toContain("Trade 6×9 in");
  expect(preview.querySelector(".newbook-mini-cover")?.getAttribute("style")).toContain(
    "--trim-aspect: 6 / 9",
  );
  expect(preview.querySelector(".newbook-spread-diagram.layout-side-by-side")).not.toBeNull();
 });

 it("renders discoverable Create, Import Backup, and Import EPUB actions on the empty shelf", async () => {
  localStorage.clear();
  mockedApi.listBooks.mockResolvedValue([]);
  mockedApi.importBackup.mockResolvedValue(null);
  const onNew = vi.fn();
  const onImportEpub = vi.fn();

  const host = mountComponent(Shelf, {
    viewMode: "spine",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew,
    onImportEpub,
  });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelector(".empty-shelf-actions")).not.toBeNull();
  });

  const actionButtons = Array.from(host.querySelectorAll<HTMLButtonElement>(".empty-shelf-actions button"));
  expect(actionButtons.map((b) => b.textContent?.trim())).toEqual([
    "+ Create Your First Book",
    "Import Backup (.pagemaster)",
    "Import EPUB",
  ]);

  actionButtons[0].click();
  expect(onNew).toHaveBeenCalledTimes(1);

  actionButtons[2].click();
  expect(onImportEpub).toHaveBeenCalledTimes(1);

  actionButtons[1].click();
  await vi.waitFor(() => {
    expect(mockedApi.importBackup).toHaveBeenCalledTimes(1);
  });
  localStorage.clear();
 });

 it("auto-hides built-in sample book when real books exist, labels it clearly when shown, and keeps it visible when solo", async () => {
  localStorage.clear();
  const sample = makeBook({
    id: "sample-bramble",
    title: "Bramble the Brave Bunny",
    author: "Sample Storybook",
    is_sample: true,
    written_pages: 8,
    page_count: 8,
  });
  const realBooks = [
    makeBook({ id: "r1", title: "Real One" }),
    makeBook({ id: "r2", title: "Real Two" }),
    makeBook({ id: "r3", title: "Real Three" }),
    makeBook({ id: "r4", title: "Real Four" }),
  ];

  // Populated library: sample auto-hides non-destructively
  mockedApi.listBooks.mockResolvedValue([sample, ...realBooks]);
  const populatedHost = mountComponent(Shelf, {
    viewMode: "spine",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
  });

  await vi.waitFor(() => {
    flushSync();
    expect(populatedHost.querySelectorAll("button.book-spine").length).toBe(4);
  });
  expect(populatedHost.querySelector(".hero-sub")?.textContent).toContain("4 books");
  expect(mockedApi.deleteBook).not.toHaveBeenCalled();

  const menuBtn = Array.from(populatedHost.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes("Menu"),
  )!;
  menuBtn.click();
  flushSync();
  const showSampleBtn = Array.from(populatedHost.querySelectorAll<HTMLButtonElement>("#library-menu button")).find(
    (b) => b.textContent?.trim() === "Show built-in sample book",
  )!;
  expect(showSampleBtn).toBeDefined();
  showSampleBtn.click();
  flushSync();

  expect(populatedHost.querySelectorAll("button.book-spine").length).toBe(5);
  expect(populatedHost.querySelector(".hero-sub")?.textContent).toContain("4 books");
  expect(populatedHost.querySelector(".hero-sub")?.textContent).toContain("+ 1 optional sample");
  expect(populatedHost.querySelector(".hero-sub")?.textContent).not.toContain("5 books");
  const sampleShelf = populatedHost.querySelector(".bookcase-section.is-sample-shelf");
  expect(sampleShelf).not.toBeNull();
  expect(sampleShelf?.textContent).toContain("Optional Sample Shelf");
  const sampleBadge = sampleShelf?.querySelector(".spine-sample-badge");
  expect(sampleBadge?.textContent?.trim()).toBe("Sample");

  // Reopen Menu to verify label flipped to Hide built-in sample book
  menuBtn.click();
  flushSync();
  expect(
    Array.from(populatedHost.querySelectorAll("#library-menu button")).some(
      (b) => b.textContent?.trim() === "Hide built-in sample book",
    ),
  ).toBe(true);

  // Solo library with only sample book: remains visible and clearly labeled
  localStorage.clear();
  mockedApi.listBooks.mockResolvedValue([sample]);
  const soloHost = mountComponent(Shelf, {
    viewMode: "spine",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
  });
  await vi.waitFor(() => {
    flushSync();
    expect(soloHost.querySelectorAll("button.book-spine").length).toBe(1);
  });
  expect(soloHost.querySelector(".spine-sample-badge")?.textContent?.trim()).toBe("Sample");
  expect(soloHost.querySelector('button.book-spine')?.getAttribute("aria-label")).toContain("sample book");
  localStorage.clear();
 });

 it("matches en-dash age_band values like 7–9 under the kids audience filter without mutating stored labels", async () => {
  localStorage.clear();
  const enDashBook = makeBook({ id: "en-1", title: "En Dash Tale", age_band: "7\u20139" });
  const adultBook = makeBook({ id: "ad-1", title: "Adult Tale", age_band: "Adult" });
  mockedApi.listBooks.mockResolvedValue([enDashBook, adultBook]);

  const host = mountComponent(Shelf, {
    viewMode: "list",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
  });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelectorAll(".book-card").length).toBe(2);
  });

  const audSel = host.querySelector<HTMLSelectElement>('select[aria-label="Filter by audience"]')!;
  audSel.value = "kids";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();

  expect(host.querySelectorAll(".book-card").length).toBe(1);
  expect(host.textContent).toContain("En Dash Tale");
  expect(enDashBook.age_band).toBe("7\u20139");
  localStorage.clear();
 });

 it("groups books into unified R5.5 collection shelves (Faith & Family, Picture, Middle, Young Adult, Adult & College), renders upright full-bleed covers, and filters each section", async () => {
  localStorage.clear();
  const books = [
    makeBook({
      id: "cow-04",
      title: "Lantern Family Story",
      age_band: "4-6",
      trim: "square-8x8",
      cover_image: "seat.png",
      credits: "Scripture theme: Romans 12:10",
    }),
    makeBook({ id: "pic-1", title: "Peter Rabbit", age_band: "4-7", trim: "trade-6x9" }),
    makeBook({ id: "mid-1", title: "Basket of Flowers", age_band: "10-13", trim: "trade-6x9" }),
    makeBook({ id: "ya-1", title: "Young Adult Journey", age_band: "14-18", trim: "trade-6x9" }),
    makeBook({ id: "old-1", title: "Classic Essay", age_band: "Adult", trim: "portrait-8.5x11" }),
  ];
  mockedApi.listBooks.mockResolvedValue(books);
  mockedApi.readCoverImage.mockResolvedValue("data:image/png;base64,SEATCOVER");

  const host = mountComponent(Shelf, {
    viewMode: "spine",
    onViewModeChange: vi.fn(),
    onOpen: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
  });

  await vi.waitFor(() => {
    flushSync();
    expect(host.querySelectorAll("button.book-spine").length).toBe(5);
    expect(host.querySelector("button.book-spine.has-cover-art")).not.toBeNull();
  });

  const sectionLabels = Array.from(host.querySelectorAll(".bookcase-shelf-label")).map((el) =>
    el.textContent?.trim(),
  );
  expect(sectionLabels).toEqual([
    "Faith & Family",
    "Picture Books (Ages 4-7)",
    "Middle Grade & Classics (Ages 10-13)",
    "Young Adult (Ages 14–18)",
    "Adult & College",
  ]);

  const coverSpine = host.querySelector("button.book-spine.has-cover-art")!;
  expect(coverSpine.getAttribute("style")).toContain("--trim-aspect: 1 / 1");
  expect(coverSpine.querySelector(".spine-jacket-label .spine-title")?.textContent?.trim()).toBe(
    "Lantern Family Story",
  );

  const audSel = host.querySelector<HTMLSelectElement>('select[aria-label="Filter by audience"]')!;
  audSel.value = "faith-family";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll("button.book-spine").length).toBe(1);
  expect(host.querySelector(".bookcase-shelf-label")?.textContent?.trim()).toBe("Faith & Family");

  audSel.value = "young-adult";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll("button.book-spine").length).toBe(1);
  expect(host.querySelector(".bookcase-shelf-label")?.textContent?.trim()).toBe("Young Adult (Ages 14–18)");

  audSel.value = "adult";
  audSel.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  expect(host.querySelectorAll("button.book-spine").length).toBe(1);
  expect(host.querySelector(".bookcase-shelf-label")?.textContent?.trim()).toBe("Adult & College");
  localStorage.clear();
 });
});
