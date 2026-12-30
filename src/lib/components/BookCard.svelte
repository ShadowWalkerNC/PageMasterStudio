<script lang="ts">
  import { ageBandLabel, trimAspectRatio, type Book } from "../types";

  interface Props {
    book: Book;
    coverUri?: string | null;
    trimLabel: string;
    deleting: boolean;
    exporting: boolean;
    onOpen: () => void;
    onEdit: () => void;
    onExportPdf: () => void;
    onExportEpub: () => void;
    onDelete: () => void;
  }

  let {
    book,
    coverUri = null,
    trimLabel,
    deleting,
    exporting,
    onOpen,
    onEdit,
    onExportPdf,
    onExportEpub,
    onDelete,
  }: Props = $props();
  let menuOpen = $state(false);
  let openUpward = $state(false);
  let moreBtnEl = $state<HTMLButtonElement | null>(null);
  let confirmingDelete = $state(false);
  let failedCoverUri = $state<string | null>(null);
  let visibleCover = $derived(coverUri && failedCoverUri !== coverUri ? coverUri : null);

  let percent = $derived(
    book.page_count > 0
      ? Math.round((book.written_pages / book.page_count) * 100)
      : 0,
  );
</script>

<article class="book-card" aria-labelledby={`book-${book.id}`}>
  <div
    class="book-card-cover"
    style={`--cover-color: ${book.cover_color || "#8c3f1d"}; --trim-aspect: ${trimAspectRatio(book.trim)}`}
  >
    {#if visibleCover}
      <img
        src={visibleCover}
        alt={book.cover_alt || `${book.title} cover`}
        onerror={() => {
          failedCoverUri = visibleCover;
        }}
      />
    {:else}
      <div class="cover-cloth-card">
        <span class="cover-cloth-card-band"></span>
        <span class="cover-cloth-card-title">{book.cover_image ? "Cover unavailable" : "No cover artwork"}</span>
      </div>
    {/if}
  </div>
  <div class="spine-title-row">
    <h3 id={`book-${book.id}`}>{book.title}</h3>
    {#if book.is_sample}
      <span class="badge">Sample</span>
    {:else if percent === 100}
      <span class="badge badge-done" title="All text pages written; illustration, narration and publishing rights are not verified by this badge.">Text complete</span>
    {:else}
      <span class="badge badge-draft">In progress</span>
    {/if}
  </div>
  <p class="byline">by {book.author}</p>
  <ul class="book-meta">
    <li>{ageBandLabel(book.age_band)}</li>
    <li>{book.page_count} pages</li>
    <li>{trimLabel}</li>
  </ul>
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
    <span class="progress-label">{book.written_pages}/{book.page_count}</span>
  </div>
  <div class="card-actions">
    <button type="button" class="btn btn-primary btn-compact" onclick={onOpen} disabled={deleting}>
      Read
    </button>
    {#if !book.is_sample}
      <button type="button" class="btn btn-secondary btn-compact" onclick={onEdit} disabled={deleting}>
        Builder
      </button>
    {/if}
    <div class="action-menu-wrap">
      <button
        bind:this={moreBtnEl}
        type="button"
        class="btn btn-secondary btn-compact"
        aria-expanded={menuOpen}
        aria-controls={`book-menu-${book.id}`}
        aria-label={`More actions for ${book.title}`}
        onclick={() => {
          const nextOpen = !menuOpen;
          if (nextOpen && moreBtnEl && typeof window !== "undefined") {
            const rect = moreBtnEl.getBoundingClientRect();
            openUpward = window.innerHeight - rect.bottom < 220;
          }
          menuOpen = nextOpen;
          if (!menuOpen) confirmingDelete = false;
        }}
        disabled={deleting}
      >
        More &#9662;
      </button>
      {#if menuOpen}
        <div
          id={`book-menu-${book.id}`}
          class="action-menu-popover"
          class:is-upward={openUpward}
          role="menu"
        >
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            role="menuitem"
            onclick={() => {
              menuOpen = false;
              onExportPdf();
            }}
            disabled={exporting || deleting}
          >
            Export PDF
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-compact"
            role="menuitem"
            onclick={() => {
              menuOpen = false;
              onExportEpub();
            }}
            disabled={exporting || deleting}
          >
            Export EPUB
          </button>
          {#if confirmingDelete}
            <button
              type="button"
              class="btn btn-danger btn-compact"
              role="menuitem"
              onclick={() => {
                confirmingDelete = false;
                menuOpen = false;
                onDelete();
              }}
              disabled={deleting}
              aria-label={`Confirm delete ${book.title}`}
            >
              Confirm delete
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-compact"
              role="menuitem"
              onclick={() => (confirmingDelete = false)}
              disabled={deleting}
            >
              Cancel
            </button>
          {:else}
            <button
              type="button"
              class="btn btn-danger btn-compact"
              role="menuitem"
              onclick={() => (confirmingDelete = true)}
              disabled={deleting}
              aria-label={`Delete ${book.title}`}
            >
              {deleting ? "Deleting…" : "Delete"}
            </button>
          {/if}
        </div>
      {/if}
    </div>
  </div>
</article>
