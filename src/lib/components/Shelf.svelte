<script lang="ts">
  import * as api from "../api";
  import {
    deleteBook,
    exportEpub,
    exportPdf,
    importBackup,
    importOfflinePack,
    listBooks,
    readCoverImage,
  } from "../api";
  import { isKidsAgeBand } from "../readerSettings";
  import { isFaithFamilyBook } from "../shelfGroups";
  import { toastError, toastSuccess } from "../toast.svelte";
  import { trimLabel, type Book, type BookWithPages } from "../types";
  import BookCard from "./BookCard.svelte";
  import ContentBundleModal from "./ContentBundleModal.svelte";
  import Shelf3D from "./Shelf3D.svelte";
  import SpineShelf from "./SpineShelf.svelte";

  type SortMode = "updated" | "title" | "author";
  type AudienceFilter = "all" | "faith-family" | "kids" | "middle" | "young-adult" | "adult";

  interface Props {
    viewMode: "spine" | "3d" | "list";
    onViewModeChange: (mode: "spine" | "3d" | "list") => void;
    onOpen: (book: Book) => void;
    onEdit: (book: Book) => void;
    onNew: () => void;
    onOpenLongform?: () => void;
    onOpenArtwork?: () => void;
    onImportEpub?: () => void;
    onPreflightPdf?: (book: Book) => void;
    isReviewMode?: boolean;
    reduceMotion?: boolean;
    systemReduced?: boolean;
    onToggleMotion?: () => void;
  }

  let {
    viewMode,
    onViewModeChange,
    onOpen,
    onEdit,
    onNew,
    onOpenLongform,
    onOpenArtwork,
    onImportEpub,
    onPreflightPdf,
    isReviewMode: reviewProp,
    reduceMotion = false,
    systemReduced = false,
    onToggleMotion,
  }: Props = $props();

  const HIDE_QA_KEY = "pagemaster.hideQaBooks.v1";
  const HIDE_SAMPLE_KEY = "pagemaster.hideSampleBook.v1";

  function isSyntheticQaBook(book: Book): boolean {
    return (
      !book.is_sample &&
      book.author.trim().toLowerCase() === "muse" &&
      /^(muse\s+qa|v\d+\s*qa)\b/i.test(book.title.trim())
    );
  }

  function loadHideQaPref(): boolean {
    try {
      const raw = localStorage.getItem(HIDE_QA_KEY);
      if (raw === "false") return false;
    } catch {
      // Ignore storage failures and keep default non-destructive filter.
    }
    return true;
  }

  function loadHideSamplePref(): boolean {
    try {
      const raw = localStorage.getItem(HIDE_SAMPLE_KEY);
      if (raw === "false") return false;
    } catch {
      // Ignore storage failures and keep default non-destructive filter.
    }
    return true;
  }

  function readRuntimeModeFn(): (() => Promise<boolean>) | null {
    try {
      const fn = (api as unknown as { getRuntimeMode?: () => Promise<boolean> }).getRuntimeMode;
      return typeof fn === "function" ? fn : null;
    } catch {
      return null;
    }
  }

  let headingEl = $state<HTMLHeadingElement | null>(null);
  let books = $state<Book[] | null>(null);
  let runtimeReviewMode = $state(readRuntimeModeFn() === null);
  let isReviewMode = $derived(reviewProp !== undefined ? reviewProp : runtimeReviewMode);
  let searchQuery = $state("");
  let sortMode = $state<SortMode>("updated");
  let audienceFilter = $state<AudienceFilter>("all");
  let menuOpen = $state(false);
  let importMenuOpen = $state(false);
  let hideQaBooks = $state(loadHideQaPref());
  let hideSampleBook = $state(loadHideSamplePref());
  let loadError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let deletingId = $state<string | null>(null);
  let importing = $state(false);
  let showBundleModal = $state(false);
  let exportingId = $state<string | null>(null);
  let coverUris = $state<Record<string, string | null>>({});

  $effect(() => {
    headingEl?.focus();
  });

  $effect(() => {
    const runtimeFn = readRuntimeModeFn();
    if (!runtimeFn || reviewProp !== undefined) return;
    let active = true;
    runtimeFn()
      .then((mode) => {
        if (active) runtimeReviewMode = mode;
      })
      .catch(() => {
        if (active) runtimeReviewMode = false;
      });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    let active = true;
    listBooks()
      .then((loaded) => {
        if (active) books = loaded;
      })
      .catch((e: unknown) => {
        if (active) loadError = e instanceof Error ? e.message : String(e);
      });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    const list = books;
    if (!list) return;
    let active = true;
    const withCover = list.filter((b) => b.cover_image !== null);
    if (withCover.length === 0) {
      coverUris = {};
      return;
    }
    Promise.all(
      withCover.map(async (b) => {
        try {
          const uri = await readCoverImage(b.id);
          return [b.id, uri] as const;
        } catch {
          return [b.id, null] as const;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      const next: Record<string, string | null> = {};
      for (const [id, uri] of entries) {
        next[id] = uri;
      }
      coverUris = next;
    });
    return () => {
      active = false;
    };
  });

  function matchesAudience(book: Book, filter: AudienceFilter): boolean {
    if (filter === "all") return true;
    if (filter === "faith-family") return isFaithFamilyBook(book);
    if (book.is_sample) return false;
    const band = book.age_band.replace(/[–—]/g, "-");
    if (filter === "kids") return isKidsAgeBand(band);
    if (filter === "middle") return band === "8-12" || band === "10-13";
    if (filter === "young-adult") return band === "14-18";
    return band === "Adult" || band === "College";
  }

  let hiddenQaCount = $derived(
    (books ?? []).filter((b) => isSyntheticQaBook(b)).length,
  );
  let realBookCount = $derived(
    (books ?? []).filter((b) => !b.is_sample && !isSyntheticQaBook(b)).length,
  );
  let sampleBookCount = $derived(
    (books ?? []).filter((b) => b.is_sample).length,
  );
  let autoHideSample = $derived(
    hideSampleBook && realBookCount > 0 && sampleBookCount > 0,
  );
  let baseVisibleBooks = $derived(
    (books ?? []).filter((b) => {
      if (hideQaBooks && isSyntheticQaBook(b)) return false;
      if (autoHideSample && b.is_sample) return false;
      return true;
    }),
  );
  let normalizedQuery = $derived(searchQuery.trim().toLowerCase());
  let visibleBooks = $derived.by(() => {
    const filtered = baseVisibleBooks.filter((b) => {
      if (!matchesAudience(b, audienceFilter)) return false;
      if (!normalizedQuery) return true;
      return (
        b.title.toLowerCase().includes(normalizedQuery) ||
        b.author.toLowerCase().includes(normalizedQuery)
      );
    });
    if (sortMode === "title") {
      return [...filtered].sort((a, b) => a.title.localeCompare(b.title));
    }
    if (sortMode === "author") {
      return [...filtered].sort(
        (a, b) => a.author.localeCompare(b.author) || a.title.localeCompare(b.title),
      );
    }
    return filtered;
  });

  let shelfPage = $state(0);
  let viewportWidth = $state(1024);
  let viewportHeight = $state(700);
  const shelfSize3d = 4;
  let shelfPages = $derived(
    viewMode === "3d" ? Math.max(1, Math.ceil(visibleBooks.length / shelfSize3d)) : 1,
  );
  let currentShelfPage = $derived(Math.min(shelfPage, shelfPages - 1));
  let displayedBooks = $derived(
    viewMode === "3d"
      ? visibleBooks.slice(currentShelfPage * shelfSize3d, (currentShelfPage + 1) * shelfSize3d)
      : visibleBooks,
  );
  let useStaticShelf = $derived(
    viewMode === "3d" && (reduceMotion || viewportWidth < 650 || viewportHeight < 580),
  );
  function moveShelfPage(delta: number) {
    shelfPage = Math.max(0, Math.min(shelfPages - 1, currentShelfPage + delta));
  }
  let realVisibleBooks = $derived(visibleBooks.filter((b) => !b.is_sample));
  let sampleVisibleCount = $derived(visibleBooks.filter((b) => b.is_sample).length);
  let totalWritten = $derived(
    realVisibleBooks.reduce((sum, b) => sum + b.written_pages, 0),
  );
  let totalPages = $derived(
    realVisibleBooks.reduce((sum, b) => sum + b.page_count, 0),
  );

  function toggleHideQaBooks() {
    hideQaBooks = !hideQaBooks;
    shelfPage = 0;
    try {
      localStorage.setItem(HIDE_QA_KEY, hideQaBooks ? "true" : "false");
    } catch {
      // Keep choice in memory if storage is unavailable.
    }
  }

  function toggleHideSampleBook() {
    hideSampleBook = !hideSampleBook;
    shelfPage = 0;
    try {
      localStorage.setItem(HIDE_SAMPLE_KEY, hideSampleBook ? "true" : "false");
    } catch {
      // Keep choice in memory if storage is unavailable.
    }
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      importMenuOpen = false;
      menuOpen = false;
    }
  }

  async function handleDelete(book: Book) {
    deletingId = book.id;
    actionError = null;
    try {
      await deleteBook(book.id);
      books = (books ?? []).filter((b) => b.id !== book.id);
      toastSuccess(`Deleted “${book.title}”.`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      actionError = msg;
      toastError(`Could not delete book: ${msg}`);
    } finally {
      deletingId = null;
    }
  }

  async function handleImport(kind:"backup"|"offline-pack"="backup") {
    if (importing) return;
    importing = true;
    actionError = null;
    menuOpen = false;
    importMenuOpen = false;
    try {
      const imported = kind==="offline-pack" ? await importOfflinePack() : await importBackup();
      if (imported) {
        books = [...(books ?? []), imported.book];
        toastSuccess(kind==="offline-pack"
          ? `Saved “${imported.book.title}” for local reading. Keep the original descriptor and archive; no publication clearance is granted.`
          : `Imported “${imported.book.title}”.`);
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      actionError = msg;
      toastError(`Import failed: ${msg}`);
    } finally {
      importing = false;
    }
  }

  async function handleQuickExport(book: Book, kind: "pdf" | "epub") {
    if (kind === "pdf" && onPreflightPdf) {
      onPreflightPdf(book);
      return;
    }
    if (exportingId) return;
    exportingId = book.id;
    actionError = null;
    try {
      const fileName =
        kind === "pdf" ? await exportPdf(book.id) : await exportEpub(book.id);
      if (fileName) {
        toastSuccess(`Exported ${kind.toUpperCase()}: ${fileName}`);
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      actionError = msg;
      toastError(msg);
    } finally {
      exportingId = null;
    }
  }
</script>

<svelte:window bind:innerWidth={viewportWidth} bind:innerHeight={viewportHeight} onkeydown={handleWindowKeydown} />
<section class="studio-hero" aria-labelledby="library-heading">
  <div>
    <h2 id="library-heading" tabindex="-1" bind:this={headingEl}>Your Library</h2>
    <p class="hero-sub">
      {#if books !== null}
        {#if realVisibleBooks.length > 0}
          {realVisibleBooks.length} {realVisibleBooks.length === 1 ? "book" : "books"} &middot; {totalWritten} of {totalPages} pages written {#if sampleVisibleCount > 0}&middot; + {sampleVisibleCount} optional sample{/if}
        {:else if sampleVisibleCount > 0}
          0 books in your library &middot; {sampleVisibleCount} optional sample available
        {:else}
          0 books &middot; 0 of 0 pages written
        {/if}
      {:else}
        Loading your books&hellip;
      {/if}
    </p>
  </div>
  <div class="hero-actions">
    <div class="view-toggle" role="group" aria-label="Library display mode">
      <button
        type="button"
        class="btn btn-secondary btn-compact"
        class:is-pressed={viewMode === "spine"}
        aria-pressed={viewMode === "spine"}
        onclick={() => {
          shelfPage = 0;
          onViewModeChange("spine");
        }}
      >
        Bookcase
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-compact"
        class:is-pressed={viewMode === "list"}
        aria-pressed={viewMode === "list"}
        onclick={() => {
          shelfPage = 0;
          onViewModeChange("list");
        }}
      >
        Grid
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-compact"
        class:is-pressed={viewMode === "3d"}
        aria-pressed={viewMode === "3d"}
        title="Optional 3D shelf preview"
        onclick={() => {
          shelfPage = 0;
          onViewModeChange("3d");
        }}
      >
        3D
      </button>
    </div>
    <button type="button" class="btn btn-primary btn-compact" onclick={onNew}>+ New Book</button>
    <div class="action-menu-wrap">
      <button
        type="button"
        class="btn btn-secondary btn-compact"
        aria-expanded={importMenuOpen}
        aria-controls="library-import-menu"
        onclick={() => {
          importMenuOpen = !importMenuOpen;
          if (importMenuOpen) menuOpen = false;
        }}
      >
        Import Book &#9662;
      </button>
      {#if importMenuOpen}
        <div id="library-import-menu" class="action-menu-popover library-menu-popover" role="menu">
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            role="menuitem"
            onclick={()=>handleImport("backup")}
            disabled={importing}
          >
            {importing ? "Importing…" : "Import Backup (.pagemaster)"}
          </button>
          <button type="button" class="btn btn-secondary btn-compact" role="menuitem"
            onclick={()=>handleImport("offline-pack")} disabled={importing}
            title="Download the descriptor and matching .pagemaster from PageMaster in your browser, then choose both. This saves one verified local reading copy; no automatic network or sharing.">
            Import Verified Offline Pack
          </button>
          {#if onImportEpub}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                importMenuOpen = false;
                onImportEpub();
              }}
              disabled={importing}
            >
              Import EPUB (.epub)
            </button>
          {/if}
          {#if isReviewMode}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                importMenuOpen = false;
                showBundleModal = true;
              }}
              disabled={importing}
            >
              Import Bundle
            </button>
          {/if}
        </div>
      {/if}
    </div>
    <div class="action-menu-wrap">
      <button
        type="button"
        class="btn btn-secondary btn-compact"
        aria-expanded={menuOpen}
        aria-controls="library-menu"
        onclick={() => {
          menuOpen = !menuOpen;
          if (menuOpen) importMenuOpen = false;
        }}
      >
        Menu &#9662;
      </button>
      {#if menuOpen}
        <div id="library-menu" class="action-menu-popover library-menu-popover" role="menu">
          {#if onOpenLongform}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                menuOpen = false;
                onOpenLongform();
              }}
            >
              Long-form EPUB
            </button>
          {/if}
          {#if onOpenArtwork}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                menuOpen = false;
                onOpenArtwork();
              }}
            >
              Illustrations
            </button>
          {/if}
          {#if onToggleMotion}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitemcheckbox"
              aria-checked={reduceMotion}
              disabled={systemReduced}
              onclick={() => {
                menuOpen = false;
                onToggleMotion();
              }}
            >
              {systemReduced ? "Motion reduced by system" : reduceMotion ? "Motion reduced" : "Reduce motion"}
            </button>
          {/if}
          {#if sampleBookCount > 0 && realBookCount > 0}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                menuOpen = false;
                toggleHideSampleBook();
              }}
            >
              {hideSampleBook ? "Show built-in sample book" : "Hide built-in sample book"}
            </button>
          {/if}
          {#if hiddenQaCount > 0}
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                menuOpen = false;
                toggleHideQaBooks();
              }}
            >
              {hideQaBooks
                ? `Show ${hiddenQaCount} QA test ${hiddenQaCount === 1 ? "book" : "books"}`
                : `Hide QA test ${hiddenQaCount === 1 ? "book" : "books"}`}
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </div>
</section>

{#if books !== null && (baseVisibleBooks.length > 0 || normalizedQuery.length > 0 || audienceFilter !== "all")}
  <div class="shelf-controls-row">
    <div class="shelf-search-box">
      <input
        type="search"
        class="shelf-search-input"
        aria-label="Search books by title or author"
        placeholder="Search title or author…"
        bind:value={searchQuery}
        oninput={() => {
          shelfPage = 0;
        }}
      />
    </div>
    <select
      class="layout-select shelf-filter-select"
      aria-label="Filter by audience"
      bind:value={audienceFilter}
      onchange={() => {
        shelfPage = 0;
      }}
    >
      <option value="all">All shelves</option>
      <option value="faith-family">Faith &amp; Family</option>
      <option value="kids">Picture Books (0–9)</option>
      <option value="middle">Middle Grade (8–13)</option>
      <option value="young-adult">Young Adult (14–18)</option>
      <option value="adult">Adult &amp; College</option>
    </select>
    <select
      class="layout-select shelf-filter-select"
      aria-label="Sort books"
      bind:value={sortMode}
      onchange={() => {
        shelfPage = 0;
      }}
    >
      <option value="updated">Sort: Recent</option>
      <option value="title">Sort: Title</option>
      <option value="author">Sort: Author</option>
    </select>
    {#if viewMode === "3d" && shelfPages > 1}
      <nav class="shelf-pagination" aria-label="Shelf pages">
        <button type="button" class="btn btn-secondary btn-compact" aria-label="Previous shelf page" onclick={() => moveShelfPage(-1)} disabled={currentShelfPage === 0}>Previous</button>
        <span role="status" aria-live="polite">Shelf {currentShelfPage + 1} of {shelfPages}</span>
        <button type="button" class="btn btn-secondary btn-compact" aria-label="Next shelf page" onclick={() => moveShelfPage(1)} disabled={currentShelfPage + 1 === shelfPages}>Next</button>
      </nav>
    {/if}
  </div>
{/if}

{#if actionError}
  <div class="status status-error" role="alert">
    <p>{actionError}</p>
  </div>
{/if}

{#if loadError}
  <div class="status status-error" role="alert">
    <p><strong>Could not load your library.</strong> {loadError}</p>
  </div>
{:else if books === null}
  <p>Loading your shelf&hellip;</p>
{:else if visibleBooks.length === 0 && (normalizedQuery.length > 0 || audienceFilter !== "all")}
  <div class="empty-shelf">
    <p><strong>No books match your current filter.</strong></p>
    <p>
      <button
        type="button"
        class="btn btn-secondary"
        onclick={() => {
          searchQuery = "";
          audienceFilter = "all";
          shelfPage = 0;
        }}
      >
        Clear search
      </button>
    </p>
  </div>
{:else if visibleBooks.length === 0 && hiddenQaCount === 0}
  <div class="empty-shelf">
    <p><strong>Your shelf is empty.</strong></p>
    <p>Import a real book backup or create a book from your own manuscript. Everything stays private on this computer.</p>
    <div class="empty-shelf-actions">
      <button type="button" class="btn btn-primary" onclick={onNew}>+ Create Your First Book</button>
      <button type="button" class="btn btn-secondary" onclick={()=>handleImport("backup")} disabled={importing}>
        {importing ? "Importing…" : "Import Backup (.pagemaster)"}
      </button>
      {#if onImportEpub}
        <button type="button" class="btn btn-secondary" onclick={onImportEpub} disabled={importing}>
          Import EPUB
        </button>
      {/if}
    </div>
  </div>
{:else if visibleBooks.length === 0}
  <div class="empty-shelf">
    <p><strong>Only hidden QA test {hiddenQaCount === 1 ? "book is" : "books are"} in this library.</strong></p>
    <div class="empty-shelf-actions">
      <button type="button" class="btn btn-secondary" onclick={toggleHideQaBooks}>
        Show {hiddenQaCount} QA test {hiddenQaCount === 1 ? "book" : "books"}
      </button>
      <button type="button" class="btn btn-primary" onclick={onNew}>+ Create Your First Book</button>
      <button type="button" class="btn btn-secondary" onclick={()=>handleImport("backup")} disabled={importing}>
        {importing ? "Importing…" : "Import Backup (.pagemaster)"}
      </button>
      {#if onImportEpub}
        <button type="button" class="btn btn-secondary" onclick={onImportEpub} disabled={importing}>
          Import EPUB
        </button>
      {/if}
    </div>
  </div>
{:else if viewMode === "spine" || useStaticShelf}
  {#if useStaticShelf}<p role="status" class="shelf3d-fallback-note">{reduceMotion ? "Reduced motion is on." : "A compact display is active."} Showing the accessible bookcase without 3D motion.</p>{/if}
  <SpineShelf
    books={displayedBooks}
    {coverUris}
    {deletingId}
    {exportingId}
    {onOpen}
    {onEdit}
    onExportPdf={(book) => handleQuickExport(book, "pdf")}
    onExportEpub={(book) => handleQuickExport(book, "epub")}
    onDelete={handleDelete}
  />
{:else if viewMode === "3d"}
  <Shelf3D
    books={displayedBooks}
    {coverUris}
    {deletingId}
    {exportingId}
    {onOpen}
    {onEdit}
    onExportPdf={(book) => handleQuickExport(book, "pdf")}
    onExportEpub={(book) => handleQuickExport(book, "epub")}
    onDelete={handleDelete}
  />
{:else}
  <ul class="shelf-grid">
    {#each displayedBooks as book (book.id)}
      <li>
        <BookCard
          {book}
          coverUri={coverUris[book.id] ?? null}
          trimLabel={trimLabel(book.trim)}
          deleting={deletingId === book.id}
          exporting={exportingId === book.id}
          onOpen={() => onOpen(book)}
          onEdit={() => onEdit(book)}
          onExportPdf={() => handleQuickExport(book, "pdf")}
          onExportEpub={() => handleQuickExport(book, "epub")}
          onDelete={() => handleDelete(book)}
        />
      </li>
    {/each}
  </ul>
{/if}

{#if showBundleModal}
  <ContentBundleModal
    onImported={(imported: BookWithPages) => {
      showBundleModal = false;
      books = [...(books ?? []), imported.book];
      toastSuccess(`Imported bundle “${imported.book.title}”.`);
    }}
    onClose={() => {
      showBundleModal = false;
    }}
  />
{/if}
