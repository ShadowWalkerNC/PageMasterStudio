<script lang="ts">
  import { ageBandLabel, trimLabel, type Publication } from "../types";

  interface Props {
    publication: Publication;
    isCover: boolean;
    pageIndex: number;
    pageCount: number;
    layoutLabel: string;
    artworkNote: string;
    narrationSummary: string;
    hasRecorded: boolean;
    hasPageArt: boolean;
    wordCount: number;
    sentenceCount: number;
    avgWords: number;
    notesText: string;
    onNotesInput: (value: string) => void;
    onClose: () => void;
  }

  let {
    publication,
    isCover,
    pageIndex,
    pageCount,
    layoutLabel,
    artworkNote,
    narrationSummary,
    hasRecorded,
    hasPageArt,
    wordCount,
    sentenceCount,
    avgWords,
    notesText,
    onNotesInput,
    onClose,
  }: Props = $props();
</script>

<aside
  id="quiet-study-panel"
  class="quiet-notes quiet-notes-docked"
  aria-label="Study and author notes"
>
  <div class="quiet-notes-header">
    <h3>Study notes</h3>
    <button
      type="button"
      class="btn btn-secondary btn-compact"
      aria-label="Close notes"
      onclick={onClose}
    >
      Close
    </button>
  </div>

  <section aria-label="Private notes">
    <h4><label for="quiet-notes-input">My notes for this page</label></h4>
    <p class="quiet-private-note">Private local notes, saved on this device only.</p>
    <textarea
      id="quiet-notes-input"
      class="quiet-notes-input"
      rows="6"
      value={notesText}
      oninput={(e) => onNotesInput(e.currentTarget.value)}
      placeholder="Write what you noticed on this page."
    ></textarea>
  </section>

  <details class="quiet-notes-details">
    <summary>Book details</summary>
    <dl class="quiet-facts">
      <div><dt>Title</dt><dd>{publication.title}</dd></div>
      <div><dt>Author</dt><dd>{publication.author}</dd></div>
      <div><dt>Audience</dt><dd>{ageBandLabel(publication.age_band)}</dd></div>
      <div><dt>Trim</dt><dd>{trimLabel(publication.trim)}</dd></div>
      {#if publication.dedication.trim()}
        <div><dt>Dedication</dt><dd>{publication.dedication}</dd></div>
      {/if}
      {#if publication.credits.trim()}
        <div><dt>Credits</dt><dd>{publication.credits}</dd></div>
      {/if}
    </dl>
  </details>

  <details class="quiet-notes-details">
    <summary>Page &amp; sources</summary>
    <dl class="quiet-facts">
      <div>
        <dt>Position</dt>
        <dd>{isCover ? "Cover" : `Page ${pageIndex} of ${pageCount}`}</dd>
      </div>
      <div><dt>Layout</dt><dd>{layoutLabel}</dd></div>
      <div><dt>Artwork</dt><dd>{artworkNote}</dd></div>
      <div><dt>Narration</dt><dd>{narrationSummary}</dd></div>
    </dl>
    <ul class="quiet-sources">
      <li>Story text: the author's original text</li>
      <li>
        Artwork: {isCover
          ? publication.cover_image
            ? "cover image"
            : "no image"
          : hasPageArt
            ? "page image"
            : "no image on this page"}
      </li>
      <li>Narration: {hasRecorded ? "recorded audio" : "device voice"}</li>
    </ul>
  </details>

  {#if !isCover && wordCount > 0}
    <details class="quiet-notes-details">
      <summary>Reading help</summary>
      <dl class="quiet-facts">
        <div><dt>Words</dt><dd>{wordCount}</dd></div>
        <div><dt>Sentences</dt><dd>{sentenceCount}</dd></div>
        <div><dt>Avg words per sentence</dt><dd>{avgWords}</dd></div>
      </dl>
    </details>
  {/if}
</aside>
