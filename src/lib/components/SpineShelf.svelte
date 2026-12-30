<script lang="ts">
  import { groupBooksIntoShelves } from "../shelfGroups";
  import { ageBandLabel, trimAspectRatio, trimLabel, type Book } from "../types";

  interface Props {
    books: Book[];
    coverUris?: Record<string, string | null>;
    deletingId: string | null;
    exportingId: string | null;
    onOpen: (book: Book) => void;
    onEdit: (book: Book) => void;
    onExportPdf: (book: Book) => void;
    onExportEpub: (book: Book) => void;
    onDelete: (book: Book) => void;
  }

  let {
    books,
    coverUris = {},
    deletingId,
    exportingId,
    onOpen,
    onEdit,
    onExportPdf,
    onExportEpub,
    onDelete,
  }: Props = $props();
  let selectedId = $state<string | null>(null);
  let moreOpen = $state(false);
  let confirmingDeleteId = $state<string | null>(null);
  let failedCoverUris = $state<Record<string, string>>({});
  let viewportWidth = $state(1280);

  const SPINE_COLORS = [
    "#8c3f1d",
    "#2a5c4f",
    "#334b76",
    "#7a3647",
    "#6b5825",
    "#4e3f6b",
  ];

  function spineColor(id: string): string {
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) {
      hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    }
    return SPINE_COLORS[hash % SPINE_COLORS.length];
  }

  function actualCover(book: Book): string | null {
    const uri = coverUris[book.id] ?? null;
    return uri && failedCoverUris[book.id] !== uri ? uri : null;
  }
  function coverFailed(book: Book, uri: string) {
    failedCoverUris = { ...failedCoverUris, [book.id]: uri };
  }
  function selectBook(book: Book) {
    if (deletingId === book.id) return;
    selectedId = book.id;
    moreOpen = false;
    confirmingDeleteId = null;
  }
  function openBook(book: Book) {
    if (deletingId === book.id) return;
    moreOpen = false;
    confirmingDeleteId = null;
    onOpen(book);
  }
  function bookKey(event: KeyboardEvent, book: Book) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) openBook(book);
    }
  }

  function pct(book: Book): number {
    return book.page_count > 0
      ? Math.round((book.written_pages / book.page_count) * 100)
      : 0;
  }

  let rowSize = $derived(
    viewportWidth < 500 ? 3 : viewportWidth < 760 ? 5 : viewportWidth < 1024 ? 6 : 8,
  );
  function chunkRows(list: Book[]): Book[][] {
    const rows: Book[][] = [];
    for (let i = 0; i < list.length; i += rowSize) {
      rows.push(list.slice(i, i + rowSize));
    }
    return rows;
  }
  let shelfGroups = $derived(
    groupBooksIntoShelves(books).map((group) => ({
      ...group,
      rows: chunkRows(group.books),
    })),
  );

  let selectedBook = $derived(
    books.find((b) => b.id === selectedId) ?? null,
  );
</script>

<svelte:window bind:innerWidth={viewportWidth} />

<div class="spine-shelf-wrap bookcase-frame">
  <p class="shelf-interaction-hint">Tap a book to inspect. Double-click or press Enter to read.</p>
  <div class="bookcase-sections-grid">
  {#each shelfGroups as group (group.id)}
    <section
      class="bookcase-section"
      class:is-sample-shelf={group.isSampleShelf}
      class:is-wide-shelf={group.isSampleShelf || group.books.length >= 4}
      aria-label={group.label}
    >
      <div class="bookcase-shelf-header">
        <h3 class="bookcase-shelf-label">{group.label}</h3>
        <span class="bookcase-shelf-meta">
          {group.isSampleShelf
            ? group.subtitle
            : `${group.books.length} ${group.books.length === 1 ? "book" : "books"}`}
        </span>
      </div>
      {#each group.rows as row, rowIdx (rowIdx)}
        <div class="bookcase-row">
          <ul
            class="spine-shelf"
            aria-label={group.rows.length > 1 ? `${group.label} row ${rowIdx + 1}` : group.label}
          >
            {#each row as book (book.id)}
              {@const uri = actualCover(book)}
              {@const percent = pct(book)}
              <li>
                <button
                  type="button"
                  class="book-spine"
                  class:is-active={selectedBook?.id === book.id}
                  class:has-cover-art={uri !== null}
                  style={`--spine-color: ${book.cover_color || spineColor(book.id)}; --trim-aspect: ${trimAspectRatio(book.trim)}`}
                  onclick={() => selectBook(book)}
                  ondblclick={() => openBook(book)}
                  onkeydown={(event) => bookKey(event, book)}
                  disabled={deletingId === book.id}
                  aria-pressed={selectedBook?.id === book.id}
                  aria-label={`${book.title} by ${book.author}, ${book.written_pages} of ${book.page_count} pages written, ${uri ? "cover artwork" : book.cover_image ? "cover unavailable" : "no cover artwork"}${book.is_sample ? ", sample book" : ""}`}
                >
                  <span class="spine-binding-stripe" aria-hidden="true"></span>
                  {#if uri}
                    <span class="shelf-book-art">
                      <img src={uri} alt="" draggable="false" onerror={() => coverFailed(book, uri)} />
                    </span>
                    <span class="spine-jacket-label">
                      {#if book.is_sample}
                        <span class="spine-sample-badge">Sample</span>
                      {/if}
                      <span class="spine-title">{book.title}</span>
                      <span class="spine-footer">
                        <span class="spine-author">{book.author}</span>
                        <span class="spine-progress" class:is-complete={percent === 100}>{book.written_pages}/{book.page_count}</span>
                      </span>
                    </span>
                  {:else}
                    {#if book.is_sample}
                      <span class="spine-sample-badge">Sample</span>
                    {/if}
                    <span class="spine-title">{book.title}</span>
                    <span class="shelf-no-cover">{book.cover_image ? "Cover unavailable" : "No cover artwork"}</span>
                    <span class="spine-footer">
                      <span class="spine-author">{book.author}</span>
                      <span class="spine-progress" class:is-complete={percent === 100}>{book.written_pages}/{book.page_count}</span>
                    </span>
                  {/if}
                </button>
              </li>
            {/each}
          </ul>
          <div class="shelf-ledge" aria-hidden="true"></div>
        </div>
      {/each}
    </section>
  {/each}
  </div>
</div>

{#if selectedBook}
  {@const book = selectedBook}
  {@const percent = pct(book)}
  {@const selectedCoverUri = actualCover(book)}
  <section class="spine-details" aria-labelledby={`selected-${book.id}`}>
    <div class="spine-details-main">
      <div
        class="spine-cover-thumb"
        style={`--cover-color: ${book.cover_color || spineColor(book.id)}; --trim-aspect: ${trimAspectRatio(book.trim)}`}
      >
        {#if selectedCoverUri}
          <img src={selectedCoverUri} alt={book.cover_alt || `${book.title} cover`} onerror={() => coverFailed(book, selectedCoverUri)} />
        {:else}
          <span class="cover-cloth-mini">
            <span class="cover-cloth-mini-band"></span>
            <span class="cover-cloth-mini-title">{book.cover_image ? "Cover unavailable" : "No cover artwork"}</span>
          </span>
        {/if}
      </div>

      <div class="spine-info">
        <div class="spine-title-row">
          <h3 id={`selected-${book.id}`}>{book.title}</h3>
          {#if book.is_sample}
            <span class="badge">Sample &middot; Read-only</span>
          {:else if percent === 100}
            <span class="badge badge-done" title="All text pages written; illustration, narration and publishing rights are not verified by this badge.">Text complete</span>
          {:else}
            <span class="badge badge-draft">In progress</span>
          {/if}
        </div>
        <p class="byline">
          by {book.author} &middot; {ageBandLabel(book.age_band)} &middot; {book.page_count} pages &middot; <span class="nowrap">{trimLabel(book.trim)}</span>
        </p>
        <div class="book-progress-row">
          <div
            class="progress-track"
            role="progressbar"
            aria-valuenow={book.written_pages}
            aria-valuemin={0}
            aria-valuemax={book.page_count}
            aria-label="Pages written"
          >
            <div class="progress-fill" class:is-complete={percent === 100} style={`width: ${percent}%`}></div>
          </div>
          <span class="progress-label">{book.written_pages} / {book.page_count} written ({percent}%)</span>
        </div>
      </div>
    </div>

    <div class="card-actions">
      <button
        type="button"
        class="btn btn-primary btn-compact"
        onclick={() => openBook(book)}
        disabled={deletingId === book.id}
      >
        Read
      </button>
      {#if !book.is_sample}
        <button
          type="button"
          class="btn btn-secondary btn-compact"
          onclick={() => onEdit(book)}
          disabled={deletingId === book.id}
        >
          Edit
        </button>
      {/if}
      <div class="action-menu-wrap">
        <button
          type="button"
          class="btn btn-secondary btn-compact"
          aria-expanded={moreOpen}
          onclick={() => {
            moreOpen = !moreOpen;
            if (!moreOpen) confirmingDeleteId = null;
          }}
          disabled={deletingId === book.id}
        >
          More &#9662;
        </button>
        {#if moreOpen}
          <div class="action-menu-popover is-upward" role="menu">
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                moreOpen = false;
                onExportPdf(book);
              }}
              disabled={exportingId === book.id || deletingId === book.id}
            >
              {exportingId === book.id ? "Exporting…" : "Export PDF"}
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => {
                moreOpen = false;
                onExportEpub(book);
              }}
              disabled={exportingId === book.id || deletingId === book.id}
            >
              Export EPUB
            </button>
            {#if confirmingDeleteId === book.id}
              <button
                type="button"
                class="btn btn-danger btn-compact"
                role="menuitem"
                onclick={() => {
                  confirmingDeleteId = null;
                  moreOpen = false;
                  onDelete(book);
                }}
                disabled={deletingId === book.id}
              >
                Confirm delete
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-compact"
                role="menuitem"
                onclick={() => (confirmingDeleteId = null)}
              >
                Cancel
              </button>
            {:else}
              <button
                type="button"
                class="btn btn-danger btn-compact"
                role="menuitem"
                onclick={() => (confirmingDeleteId = book.id)}
                disabled={deletingId === book.id}
              >
                {deletingId === book.id ? "Deleting…" : "Delete"}
              </button>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </section>
{:else if books.length > 0}
  <section class="spine-details spine-prompt-bar" aria-live="polite">
    <p class="spine-prompt-text">Select a book on the shelf to read, edit, or export.</p>
  </section>
{/if}
