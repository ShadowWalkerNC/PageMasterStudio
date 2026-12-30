import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { Book, BookWithPages, Page, SceneReferenceBoard } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("../api", () => ({
  getBook: vi.fn(),
  getPrivateEditionReadiness: vi.fn(() => Promise.resolve(null)),
  savePage: vi.fn(),
  updateBook: vi.fn(),
  pickCoverImage: vi.fn(),
  removeCoverImage: vi.fn(),
  readCoverImage: vi.fn(() => Promise.resolve(null)),
  pickPageImage: vi.fn(),
  removePageImage: vi.fn(),
  readPageImage: vi.fn(() => Promise.resolve(null)),
  pickPageAudio: vi.fn(),
  savePageAudioBytes: vi.fn(),
  removePageAudio: vi.fn(),
  readPageAudio: vi.fn(() => Promise.resolve(null)),
  listOfflineVoices: vi.fn(() => Promise.resolve([])),
  generatePageTts: vi.fn(),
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
  reviewSceneReferenceBoard: vi.fn(),
  exportEpub: vi.fn(),
  exportBackup: vi.fn(),
  setDirtyState: vi.fn(() => Promise.resolve()),
  confirmClose: vi.fn(() => Promise.resolve()),
}));

import { invoke } from "@tauri-apps/api/core";
import * as api from "../api";
import ArtworkLibrary from "./ArtworkLibrary.svelte";
import Storyboard from "./Storyboard.svelte";

const mockedInvoke = vi.mocked(invoke);
const mockedApi = vi.mocked(api);

const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

const charAssetId = "ast_" + "a".repeat(64);
const charAsset = {
  id: charAssetId,
  role: "character",
  label: "Lantern Fox",
  metadata: "Synthetic generic fixture note",
  provenance: "unverified/private",
  bytes_len: 128,
};

function makeBook(): Book {
  return {
    id: "book-1",
    title: "Garden Lantern Fixture",
    author: "QA Author",
    age_band: "7-9",
    page_count: 4,
    written_pages: 4,
    trim: "square-8x8",
    cover_color: "#2a5c4f",
    cover_image: null,
    cover_alt: "",
    dedication: "",
    credits: "",
    is_sample: false,
    created_at: "100",
    updated_at: "200",
  };
}

function makePages(): Page[] {
  return Array.from({ length: 4 }, (_, idx) => ({
    id: `page-${idx + 1}`,
    position: idx + 1,
    text: `Synthetic fixture page ${idx + 1}.`,
    text_align: "left" as const,
    font_size: "md" as const,
    layout: "art-top" as const,
    image_file: null,
    image_alt: "",
    caption: "",
    image_fit: "contain" as const,
    audio_file: null,
  }));
}

function makeBoard(pageId: string | null, revision: string, withSlot: boolean): SceneReferenceBoard {
  return {
    target: {
      book_id: "book-1",
      page_id: pageId,
      revision: `target-${revision}`,
      current_image: null,
    },
    revision,
    slots: withSlot
      ? [
          {
            asset_id: charAssetId,
            sha256: charAssetId.slice(4),
            role: "character",
            label: "Lantern Fox",
            source_note: "Synthetic generic fixture note",
            provenance: "unverified/private",
          },
        ]
      : [],
  };
}

function buttonByText(host: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}

function mountInto<P extends Record<string, unknown>>(Component: any, props: P) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = mount(Component, { target: host, props });
  flushSync();
  mounted.push({ app, host });
  return { app, host };
}

beforeEach(() => {
  vi.clearAllMocks();
  if(!HTMLElement.prototype.scrollIntoView)HTMLElement.prototype.scrollIntoView=vi.fn();
});

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    unmount(entry.app);
    entry.host.remove();
  }
});

describe("Builder <-> Artwork Library & Scene References round-trip", () => {
  it("opens pre-selected page references from Studio, preserves selection on Use as reference, saves, and returns to same page/tab", async () => {
    const fullBook: BookWithPages = { book: makeBook(), pages: makePages() };
    let currentBoard = makeBoard("page-2", "rev-1", false);

    mockedApi.getBook.mockResolvedValue(fullBook);
    mockedApi.reviewSceneReferenceBoard.mockImplementation(async (_bookId, pageId) => {
      return pageId === "page-2" ? currentBoard : makeBoard(pageId, "rev-other", false);
    });

    const onOpenArtwork = vi.fn();
    const sb1 = mountInto(Storyboard, {
      bookId: "book-1",
      initialPageId: "page-2",
      initialTab: "studio",
      onBack: vi.fn(),
      onRead: vi.fn(),
      onOpenArtwork,
    });

    await vi.waitFor(() => {
      flushSync();
      expect(sb1.host.textContent).toContain("No character, avatar, scenery, or scene references attached to Page 2 yet.");
    });

    buttonByText(sb1.host, "Manage references").click();
    expect(onOpenArtwork).toHaveBeenCalledWith({
      pageId: "page-2",
      referenceMode: true,
      tab: "studio",
    });

    // Open ArtworkLibrary with round-trip target
    mockedInvoke.mockImplementation((async (cmd: string, args: any) => {
      switch (cmd) {
        case "list_review_artwork":
          return [charAsset];
        case "thumbnail_review_artwork":
          return "data:image/png;base64,MOCK_URI_ONLY";
        case "list_books":
          return [fullBook.book];
        case "get_book":
          return fullBook;
        case "review_scene_reference_board":
          return currentBoard;
        case "save_scene_reference":
          currentBoard = makeBoard(args.expected.target.page_id, "rev-2", true);
          return currentBoard;
        default:
          throw new Error(`Unexpected invoke: ${cmd}`);
      }
    }) as typeof invoke);

    const onReturnToBuilder = vi.fn();
    const art = mountInto(ArtworkLibrary, {
      onBack: onReturnToBuilder,
      backLabel: "← Back to Builder",
      initialBookId: "book-1",
      initialPageId: "page-2",
      initialReferenceMode: true,
    });

    await vi.waitFor(() => {
      flushSync();
      expect(art.host.textContent).toContain("Saved scene references (0/4)");
      expect(mockedInvoke).toHaveBeenCalledWith("review_scene_reference_board", {
        bookId: "book-1",
        pageId: "page-2",
      });
    });

    // Clicking "Use as reference" must preserve book-1 / page-2 instead of resetting
    buttonByText(art.host, "Use as reference").click();
    await vi.waitFor(() => {
      flushSync();
      expect(art.host.textContent).toContain("Selected asset: Lantern Fox (character)");
      expect(art.host.textContent).toContain("Saved scene references (0/4)");
    });

    buttonByText(art.host, "Save selected scene reference").click();
    await vi.waitFor(() => {
      flushSync();
      expect(mockedInvoke).toHaveBeenCalledWith(
        "save_scene_reference",
        expect.objectContaining({
          assetId: charAssetId,
          expected: expect.objectContaining({
            target: expect.objectContaining({ book_id: "book-1", page_id: "page-2" }),
          }),
        }),
      );
      expect(art.host.textContent).toContain("Saved scene references (1/4)");
    });

    buttonByText(art.host, "← Back to Builder").click();
    expect(onReturnToBuilder).toHaveBeenCalledTimes(1);

    // Returning to Storyboard restores Page 2 / Studio tab with saved reference visible
    const sb2 = mountInto(Storyboard, {
      bookId: "book-1",
      initialPageId: "page-2",
      initialTab: "studio",
      onBack: vi.fn(),
      onRead: vi.fn(),
      onOpenArtwork: vi.fn(),
    });
    await vi.waitFor(() => {
      flushSync();
      expect(sb2.host.textContent).toContain("Lantern Fox");
      expect(sb2.host.textContent).toContain("Attached Character & Scene References (1)");
      expect(sb2.host.querySelector("#builder-tab-studio")?.getAttribute("aria-selected")).toBe("true");
    });
  });

  it("blocks navigating to Artwork Library while edits are unsaved and allows saving first", async () => {
    const fullBook: BookWithPages = { book: makeBook(), pages: makePages() };
    mockedApi.getBook.mockResolvedValue(fullBook);
    mockedApi.reviewSceneReferenceBoard.mockResolvedValue(makeBoard("page-2", "rev-1", false));
    mockedApi.savePage.mockResolvedValue({
      ...fullBook.pages[1],
      text: "Updated garden lantern text.",
    });

    const onOpenArtwork = vi.fn();
    const { host } = mountInto(Storyboard, {
      bookId: "book-1",
      initialPageId: "page-2",
      initialTab: "spread",
      onBack: vi.fn(),
      onRead: vi.fn(),
      onOpenArtwork,
    });

    await vi.waitFor(() => {
      flushSync();
      expect(host.querySelector('[contenteditable="true"]')).not.toBeNull();
    });

    const editor = host.querySelector('[contenteditable="true"]') as HTMLElement;
    editor.innerHTML = "<p>Updated garden lantern text.</p>";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    buttonByText(host, "Artwork Library").click();
    flushSync();
    expect(onOpenArtwork).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Unsaved changes on Page 2");

    buttonByText(host, "Keep editing").click();
    flushSync();
    expect(editor.textContent).toContain("Updated garden lantern text.");

    buttonByText(host, "Save page").click();
    await vi.waitFor(() => {
      flushSync();
      expect(mockedApi.savePage).toHaveBeenCalledTimes(1);
      expect(buttonByText(host, "Artwork Library").disabled).toBe(false);
    });

    buttonByText(host, "Artwork Library").click();
    expect(onOpenArtwork).toHaveBeenCalledWith({
      pageId: "page-2",
      referenceMode: false,
      tab: "spread",
    });
  });

  it("recovers safely when initialBookId is missing or initialPageId no longer exists", async () => {
    const fullBook: BookWithPages = { book: makeBook(), pages: makePages() };
    mockedInvoke.mockImplementation((async (cmd: string, args: any) => {
      switch (cmd) {
        case "list_review_artwork":
          return [charAsset];
        case "thumbnail_review_artwork":
          return "data:image/png;base64,MOCK_URI_ONLY";
        case "list_books":
          return [fullBook.book];
        case "get_book":
          return fullBook;
        case "review_scene_reference_board":
          return makeBoard(args.pageId ?? null, "rev-cover", false);
        default:
          throw new Error(`Unexpected invoke: ${cmd}`);
      }
    }) as typeof invoke);

    // 1. Missing book shows explicit alert instead of crashing
    const missingBookView = mountInto(ArtworkLibrary, {
      onBack: vi.fn(),
      backLabel: "← Back to Builder",
      initialBookId: "missing-book",
      initialPageId: "page-2",
      initialReferenceMode: true,
    });
    await vi.waitFor(() => {
      flushSync();
      expect(missingBookView.host.querySelector('[role="alert"]')?.textContent).toContain(
        "Could not pre-select that book",
      );
    });

    // 2. Deleted page requires an explicit new destination, including cover
    const deletedPageView = mountInto(ArtworkLibrary, {
      onBack: vi.fn(),
      backLabel: "← Back to Builder",
      initialBookId: "book-1",
      initialPageId: "deleted-page",
      initialReferenceMode: true,
    });
    await vi.waitFor(() => {
      flushSync();
      expect(deletedPageView.host.querySelector('[role="status"]')?.textContent).toContain(
        "Selected page was not found; choose a destination explicitly.",
      );
      expect(mockedInvoke).not.toHaveBeenCalledWith("review_scene_reference_board", {
        bookId: "book-1",
        pageId: null,
      });
    });
    const destination=Array.from(deletedPageView.host.querySelectorAll("select")).find(el=>el.textContent?.includes("Book cover"))!;
    expect(destination.value).not.toBe("");
    destination.value="";
    destination.dispatchEvent(new Event("change",{bubbles:true}));
    await vi.waitFor(()=>{
      flushSync();
      expect(mockedInvoke).toHaveBeenCalledWith("review_scene_reference_board",{bookId:"book-1",pageId:null});
    });
  });

  it("does not reuse a deleted cached page or silently select its cover after choosing an asset",async()=>{
    const initial:BookWithPages={book:makeBook(),pages:makePages()};
    let fresh=initial;
    mockedInvoke.mockImplementation((async(cmd:string,args:any)=>{
      switch(cmd){
        case "list_review_artwork":return [charAsset];
        case "thumbnail_review_artwork":return "data:image/png;base64,MOCK_URI_ONLY";
        case "list_books":return [initial.book];
        case "get_book":return fresh;
        case "review_scene_reference_board":return makeBoard(args.pageId,"rev",false);
        default:throw new Error("Unexpected invoke: "+cmd);
      }
    }) as typeof invoke);
    const {host}=mountInto(ArtworkLibrary,{onBack:vi.fn(),initialBookId:"book-1",initialPageId:"page-2",initialReferenceMode:true});
    await vi.waitFor(()=>{flushSync();expect(host.textContent).toContain("Saved scene references (0/4)");});
    fresh={...initial,pages:initial.pages.filter(p=>p.id!=="page-2")};
    mockedInvoke.mockClear();
    buttonByText(host,"Use as reference").click();
    await vi.waitFor(()=>{
      flushSync();expect(host.textContent).toContain("Selected page was not found; choose a destination explicitly.");
      expect(mockedInvoke).toHaveBeenCalledWith("get_book",{id:"book-1"});
      expect(mockedInvoke).not.toHaveBeenCalledWith("review_scene_reference_board",expect.anything());
      expect(Array.from(host.querySelectorAll("button")).some(x=>x.textContent?.trim()==="Save selected scene reference")).toBe(false);
    });
  });

  it("does not execute detached thumbnail IPC when a pending board fetch completes after navigation",async()=>{
    const fullBook:BookWithPages={book:makeBook(),pages:makePages()};
    let resolveBoard!:(value:SceneReferenceBoard)=>void;
    const pendingBoard=new Promise<SceneReferenceBoard>(r=>{resolveBoard=r;});
    mockedInvoke.mockImplementation((async(cmd:string)=>{
      switch(cmd){
        case "list_review_artwork":return [charAsset];
        case "thumbnail_review_artwork":return "data:image/png;base64,MOCK_URI_ONLY";
        case "list_books":return [fullBook.book];
        case "get_book":return fullBook;
        case "review_scene_reference_board":return pendingBoard;
        default:throw new Error("Unexpected invoke: "+cmd);
      }
    }) as typeof invoke);
    const entry=mountInto(ArtworkLibrary,{onBack:vi.fn(),initialBookId:"book-1",initialPageId:"page-2",initialReferenceMode:true});
    await vi.waitFor(()=>expect(mockedInvoke).toHaveBeenCalledWith("review_scene_reference_board",{bookId:"book-1",pageId:"page-2"}));
    const item=mounted.pop()!;expect(item.app).toBe(entry.app);
    await unmount(item.app);item.host.remove();mockedInvoke.mockClear();
    resolveBoard(makeBoard("page-2","late",true));
    await Promise.resolve();await Promise.resolve();await new Promise(r=>setTimeout(r,0));
    expect(mockedInvoke).not.toHaveBeenCalledWith("thumbnail_review_artwork",expect.anything());
  });
});
