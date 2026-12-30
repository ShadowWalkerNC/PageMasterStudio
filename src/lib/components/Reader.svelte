<script lang="ts">
  import { getBook } from "../api";
  import { toPublication } from "../publication";
  import type { BookWithPages } from "../types";
  import FlatReader from "./FlatReader.svelte";
  import Reader3D from "./Reader3D.svelte";

  interface Props {
    bookId: string;
    initialPageId?: string | null;
    onBack: () => void;
    onEdit?: (pageId?: string | null) => void;
  }

  let { bookId, initialPageId = null, onBack, onEdit }: Props = $props();

  let loaded = $state<BookWithPages | null>(null);
  let error = $state<string | null>(null);
  let readerMode = $state<"flat" | "3d">("flat");
  // Shared page position so switching Flat <-> 3D never resets to the cover.
  let pageIndex = $state(0);

  function resolveInitialPageIndex(
    book: BookWithPages,
    targetPageId: string | null | undefined,
  ): number {
    if (!targetPageId) return 0;
    const idx = book.pages.findIndex((p) => p.id === targetPageId);
    return idx >= 0 ? idx + 1 : 0;
  }

  $effect(() => {
    let active = true;
    const targetPageId = initialPageId;
    loaded = null;
    error = null;
    pageIndex = 0;
    getBook(bookId)
      .then((result) => {
        if (active) {
          loaded = result;
          pageIndex = resolveInitialPageIndex(result, targetPageId);
        }
      })
      .catch((e: unknown) => {
        if (active) error = e instanceof Error ? e.message : String(e);
      });
    return () => {
      active = false;
    };
  });

  let publication = $derived(loaded ? toPublication(loaded) : null);
  let canEdit = $derived(loaded ? !loaded.book.is_sample : false);
</script>

{#if error}
  <div class="toolbar">
    <button type="button" class="btn btn-secondary" onclick={onBack} aria-label="Back to shelf">
      &larr; Shelf
    </button>
  </div>
  <div class="status status-error" role="alert">
    <p><strong>Could not open this book.</strong> {error}</p>
  </div>
{:else if !publication}
  <p>Opening your book&hellip;</p>
{:else if readerMode === "3d"}
  <Reader3D
    {publication}
    {onBack}
    onEdit={canEdit ? (pageId) => onEdit?.(pageId ?? publication?.pages[pageIndex - 1]?.id ?? null) : undefined}
    onSwitchFlat={() => (readerMode = "flat")}
    initialIndex={pageIndex}
    onIndexChange={(i) => (pageIndex = i)}
  />
{:else}
  <FlatReader
    {publication}
    {onBack}
    {readerMode}
    onModeChange={(m) => (readerMode = m)}
    onEdit={canEdit ? (pageId) => onEdit?.(pageId ?? null) : undefined}
    initialIndex={pageIndex}
    onIndexChange={(i) => (pageIndex = i)}
  />
{/if}
