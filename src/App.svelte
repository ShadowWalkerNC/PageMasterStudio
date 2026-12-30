<script lang="ts">
  import { onMount } from "svelte";
  import wordmark from "../assets/brand/wordmark.svg";
  import * as api from "./lib/api";
  import {
    exportPdf,
    getBook,
    preflightPdf,
    undoEpubImport,
  } from "./lib/api";
  import { toastError, toastSuccess } from "./lib/toast.svelte";
  import ArtworkLibrary from "./lib/components/ArtworkLibrary.svelte";
  import EpubImportModal from "./lib/components/EpubImportModal.svelte";
  import PdfPreflightModal from "./lib/components/PdfPreflightModal.svelte";
  import Shelf from "./lib/components/Shelf.svelte";
  import Reader from "./lib/components/Reader.svelte";
  import LongformReader from "./lib/components/LongformReader.svelte";
  import Storyboard from "./lib/components/Storyboard.svelte";
  import NewBookForm from "./lib/components/NewBookForm.svelte";
  import ToastHost from "./lib/components/ToastHost.svelte";
  import { trimLabel, type Book, type BookWithPages, type PdfPreflightReport } from "./lib/types";

  type BuilderTab = "spread" | "studio" | "narration";
  type View =
    | { name: "shelf" }
    | { name: "reader"; bookId: string; initialPageId?: string | null }
    | { name: "storyboard"; bookId: string; initialPageId?: string | null; initialTab?: BuilderTab }
    | { name: "new" }
    | { name: "artwork"; returnTo?: { bookId: string; pageId: string | null; tab: BuilderTab }; initialReferenceMode?: boolean }
    | { name: "longform" };

  function readRuntimeModeFn(): (() => Promise<boolean>) | null {
    try {
      const fn = (api as unknown as { getRuntimeMode?: () => Promise<boolean> }).getRuntimeMode;
      return typeof fn === "function" ? fn : null;
    } catch {
      return null;
    }
  }

  let view = $state<View>({ name: "shelf" });
  let viewMode = $state<"spine" | "3d" | "list">("spine");
  let shelfKey = $state(0);
  let isReviewMode = $state(readRuntimeModeFn() === null);

  let showEpubImportModal = $state(false);
  let lastEpubImport = $state<{ bookId: string; title: string } | null>(null);
  let undoingEpub = $state(false);
  let epubUndoTimer: ReturnType<typeof setTimeout> | null = null;

  let preflightBook = $state<Book | null>(null);
  let preflightReport = $state<PdfPreflightReport | null>(null);
  let preflightIncludeBleed = $state(false);
  let preflightBusy = $state(false);
  let preflightExporting = $state(false);

  const REDUCE_MOTION_KEY="pagemaster.reduceMotion.v1";
  function loadMotionPreference():boolean {
    try {return localStorage.getItem(REDUCE_MOTION_KEY)==="true";}catch{return false;}
  }
  let reduceMotionPreference=$state(loadMotionPreference());
  let systemReduced=$state(false);
  let reduceMotion=$derived(reduceMotionPreference||systemReduced);
  onMount(()=>{
    const runtimeFn = readRuntimeModeFn();
    if (runtimeFn) {
      runtimeFn()
        .then((mode) => {
          isReviewMode = mode;
        })
        .catch(() => {
          isReviewMode = false;
        });
    }
    if(typeof window.matchMedia!=="function")return;
    const media=window.matchMedia("(prefers-reduced-motion: reduce)");
    const update=()=>{systemReduced=media.matches;};
    update();media.addEventListener?.("change",update);
    return ()=>media.removeEventListener?.("change",update);
  });
  function toggleMotion(){
    if(systemReduced)return;
    reduceMotionPreference=!reduceMotionPreference;
    try{localStorage.setItem(REDUCE_MOTION_KEY,String(reduceMotionPreference));}catch{/* use in-session preference */}
  }

  function openBook(book: Book) {
    view = { name: "reader", bookId: book.id };
  }

  function editBook(book: Book) {
    view = { name: "storyboard", bookId: book.id };
  }

  function goShelf() {
    shelfKey += 1;
    view = { name: "shelf" };
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && view.name === "new") goShelf();
  }

  function handleCreated(created: BookWithPages) {
    shelfKey += 1;
    view = { name: "storyboard", bookId: created.book.id };
  }

  function dismissEpubUndo() {
    if (epubUndoTimer) {
      clearTimeout(epubUndoTimer);
      epubUndoTimer = null;
    }
    lastEpubImport = null;
  }

  function handleEpubImported(imported: BookWithPages, openInBuilder = false) {
    showEpubImportModal = false;
    shelfKey += 1;
    if (epubUndoTimer) clearTimeout(epubUndoTimer);
    lastEpubImport = { bookId: imported.book.id, title: imported.book.title };
    epubUndoTimer = setTimeout(() => {
      lastEpubImport = null;
      epubUndoTimer = null;
    }, 15000);
    toastSuccess(`Imported EPUB “${imported.book.title}”.`);
    if (openInBuilder) {
      view = { name: "storyboard", bookId: imported.book.id };
    }
  }

  async function handleUndoEpubImport() {
    if (!lastEpubImport || undoingEpub) return;
    const target = lastEpubImport;
    undoingEpub = true;
    try {
      await undoEpubImport(target.bookId);
      dismissEpubUndo();
      shelfKey += 1;
      if (
        (view.name === "reader" || view.name === "storyboard") &&
        view.bookId === target.bookId
      ) {
        view = { name: "shelf" };
      }
      toastSuccess(`Undid EPUB import of “${target.title}”.`);
    } catch (e: unknown) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      undoingEpub = false;
    }
  }

  async function runShelfPdfPreflight(bookId: string, includeBleed: boolean) {
    preflightIncludeBleed = includeBleed;
    preflightBusy = true;
    try {
      preflightReport = await preflightPdf(bookId, includeBleed);
    } catch (e: unknown) {
      preflightReport = null;
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      preflightBusy = false;
    }
  }

  function openShelfPdfPreflight(book: Book) {
    preflightBook = book;
    preflightReport = null;
    preflightIncludeBleed = false;
    void runShelfPdfPreflight(book.id, false);
  }

  async function confirmShelfPdfExport() {
    if (!preflightBook || preflightBusy || preflightExporting || !preflightReport?.ok_to_export) {
      return;
    }
    preflightExporting = true;
    try {
      const fileName = await exportPdf(preflightBook.id, preflightIncludeBleed);
      if (fileName) {
        preflightBook = null;
        preflightReport = null;
        toastSuccess(`Exported PDF: ${fileName}`);
      }
    } catch (e: unknown) {
      toastError(e instanceof Error ? e.message : String(e));
    } finally {
      preflightExporting = false;
    }
  }

  async function jumpFromShelfPreflight(position: number) {
    const target = preflightBook;
    preflightBook = null;
    preflightReport = null;
    if (!target) return;
    let initialPageId: string | null = null;
    try {
      const loaded = await getBook(target.id);
      initialPageId = loaded.pages.find((p) => p.position === position)?.id ?? null;
    } catch {
      initialPageId = null;
    }
    view = { name: "storyboard", bookId: target.id, initialPageId };
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="app-shell" class:is-library={view.name === "shelf"} class:is-longform={view.name === "longform"} class:is-reader={view.name === "reader"} class:is-builder={view.name === "storyboard"} class:reduce-motion={reduceMotion}>
  <a class="skip-link" href="#main">Skip to main content</a>
  <header class="app-header">
    <div class="header-inner">
      <button type="button" class="brand-btn" onclick={goShelf} disabled={view.name==="storyboard"} title={view.name==="storyboard"?"Use Builder Back to leave safely":"Return to your library"} aria-label="PageMaster Studio home">
        <img class="brand-mark" src={wordmark} alt="" aria-hidden="true" />
        <span class="brand-text">
          <span class="brand-title">PageMaster Studio</span>
          <span class="brand-sub">Offline Book Studio</span>
        </span>
      </button>
      <div class="header-pill">Local &amp; Private &middot; No Cloud</div>
    </div>
  </header>

  <main id="main" class="app-main" class:app-main-wide={view.name === "storyboard"} class:reader-enter={view.name === "reader" || view.name === "longform"} tabindex="-1">
    {#if view.name === "artwork"}
      <ArtworkLibrary
        backLabel={view.returnTo ? "← Back to Builder" : "← Bookshelf"}
        initialBookId={view.returnTo?.bookId}
        initialPageId={view.returnTo?.pageId ?? null}
        initialReferenceMode={view.initialReferenceMode ?? false}
        onBack={() => {
          if (view.name === "artwork" && view.returnTo) {
            view = {
              name: "storyboard",
              bookId: view.returnTo.bookId,
              initialPageId: view.returnTo.pageId,
              initialTab: view.returnTo.tab,
            };
          } else {
            goShelf();
          }
        }}
      />
    {:else if view.name === "shelf"}
      {#key shelfKey}
        <Shelf
          {viewMode}
          {reduceMotion}
          {systemReduced}
          {isReviewMode}
          onToggleMotion={toggleMotion}
          onViewModeChange={(mode) => (viewMode = mode)}
          onOpen={openBook}
          onEdit={editBook}
          onNew={() => (view = { name: "new" })}
          onOpenLongform={() => (view = { name: "longform" })}
          onOpenArtwork={() => (view = { name: "artwork" })}
          onImportEpub={() => (showEpubImportModal = true)}
          onPreflightPdf={openShelfPdfPreflight}
        />
      {/key}
    {:else if view.name === "longform"}
      <LongformReader onBack={goShelf} {reduceMotion} />
    {:else if view.name === "reader"}
      <Reader
        bookId={view.bookId}
        initialPageId={view.initialPageId ?? null}
        onBack={goShelf}
        onEdit={(pageId) => {
          if (view.name === "reader") {
            view = { name: "storyboard", bookId: view.bookId, initialPageId: pageId ?? null };
          }
        }}
      />
    {:else if view.name === "storyboard"}
      <Storyboard
        bookId={view.bookId}
        initialPageId={view.initialPageId ?? null}
        initialTab={view.initialTab ?? "spread"}
        onOpenArtwork={({ pageId, referenceMode, tab }) => {
          if (view.name === "storyboard") {
            view = {
              name: "artwork",
              returnTo: { bookId: view.bookId, pageId, tab },
              initialReferenceMode: referenceMode,
            };
          }
        }}
        onEpubImported={(imported) => handleEpubImported(imported, true)}
        onBack={goShelf}
        onRead={(pageId) => {
          if (view.name === "storyboard") {
            view = { name: "reader", bookId: view.bookId, initialPageId: pageId ?? null };
          }
        }}
      />
    {:else}
      <NewBookForm onCreated={handleCreated} onCancel={goShelf} />
    {/if}
  </main>

  {#if showEpubImportModal}
    <EpubImportModal
      onImported={(imported) => handleEpubImported(imported, false)}
      onClose={() => (showEpubImportModal = false)}
    />
  {/if}

  {#if preflightBook}
    <PdfPreflightModal
      bookTitle={preflightBook.title}
      trimLabelText={trimLabel(preflightBook.trim)}
      report={preflightReport}
      busy={preflightBusy}
      exporting={preflightExporting}
      includeBleed={preflightIncludeBleed}
      onToggleBleed={(bleed) => {
        if (preflightBook) void runShelfPdfPreflight(preflightBook.id, bleed);
      }}
      onConfirm={confirmShelfPdfExport}
      onClose={() => {
        preflightBook = null;
        preflightReport = null;
      }}
      onJumpToPage={(pos) => {
        void jumpFromShelfPreflight(pos);
      }}
    />
  {/if}

  {#if lastEpubImport}
    <div class="toast-region toast-undo-region" aria-label="EPUB import undo">
      <div class="toast toast-success" role="status">
        <span class="toast-icon" aria-hidden="true">&#10003;</span>
        <span class="toast-message">Imported &ldquo;{lastEpubImport.title}&rdquo;.</span>
        <button
          type="button"
          class="btn btn-secondary btn-compact toast-undo-btn"
          onclick={handleUndoEpubImport}
          disabled={undoingEpub}
        >
          {undoingEpub ? "Undoing…" : "Undo Import"}
        </button>
        <button
          type="button"
          class="toast-dismiss"
          onclick={dismissEpubUndo}
          aria-label="Dismiss undo notification"
          disabled={undoingEpub}
        >
          &times;
        </button>
      </div>
    </div>
  {/if}

  <ToastHost />
</div>
