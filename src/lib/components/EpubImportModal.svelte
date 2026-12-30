<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { onMount } from "svelte";
  import {
    AGE_BANDS,
    AUTHOR_MAX_CHARS,
    TITLE_MAX_CHARS,
    TRIM_OPTIONS,
    ageBandLabel,
    trimLabel,
    type BookWithPages,
  } from "../types";

  export interface EpubFidelityChecklist {
    has_cover: boolean;
    toc_entries: number;
    chapters: number;
    headings: number;
    bold_runs: number;
    italic_runs: number;
    inline_images: number;
    captions: number;
    footnotes: number;
    page_breaks: number;
    fixed_layout: boolean;
  }

  export interface EpubPreviewPage {
    position: number;
    chapter_title: string | null;
    original_excerpt: string;
    pagemaster_text: string;
    layout: string;
    wrap_hint: boolean;
    caption: string;
    image_alt: string;
    image_thumbnail_data_uri: string | null;
    has_footnotes: boolean;
  }

  export interface EpubFidelityReport {
    import_token: string;
    archive_sha256: string;
    title: string;
    author: string;
    language: string | null;
    rights_statement: string | null;
    trim: string;
    age_band: string;
    is_fixed_layout: boolean;
    checklist: EpubFidelityChecklist;
    warnings: string[];
    pages: EpubPreviewPage[];
    can_commit: boolean;
  }

  export interface EpubCommitOverrides {
    title?: string | null;
    author?: string | null;
    age_band?: string | null;
    trim?: string | null;
  }

  interface Props {
    onImported: (book: BookWithPages) => void;
    onClose: () => void;
    onChooseEpub?: () => Promise<EpubFidelityReport | null>;
    onInspectEpubPath?: (path: string) => Promise<EpubFidelityReport | null>;
    onInspectEpubBytes?: (fileName: string, bytes: Uint8Array) => Promise<EpubFidelityReport | null>;
    onCommitEpub?: (
      importToken: string,
      archiveSha256: string,
      overrides: EpubCommitOverrides,
    ) => Promise<BookWithPages>;
    onDiscardEpub?: (importToken: string) => Promise<void>;
  }

  let {
    onImported,
    onClose,
    onChooseEpub,
    onInspectEpubPath,
    onInspectEpubBytes,
    onCommitEpub,
    onDiscardEpub,
  }: Props = $props();

  let dialogEl: HTMLDialogElement;
  let headingEl = $state<HTMLHeadingElement | null>(null);
  let opener: HTMLElement | null = null;

  let scanning = $state(false);
  let committing = $state(false);
  let closing = $state(false);
  let closed = false;
  let dragActive = $state(false);
  let inspectGen = 0;

  let errorMsg = $state<string | null>(null);
  let report = $state<EpubFidelityReport | null>(null);

  let editTitle = $state("");
  let editAuthor = $state("");
  let editAgeBand = $state("7-9");
  let editTrim = $state("trade-6x9");

  function leaveDialog() {
    if (dialogEl?.open) dialogEl.close();
    if (opener?.isConnected) opener.focus();
  }

  onMount(() => {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      dialogEl.showModal();
      headingEl?.focus();
    } catch {
      closed = true;
      onClose();
    }
    return () => {
      closed = true;
      inspectGen += 1;
      leaveDialog();
    };
  });

  function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function releaseTokenIfAny(tokenToRelease?: string) {
    const token = tokenToRelease ?? report?.import_token;
    if (!token) return;
    try {
      if (onDiscardEpub) {
        await onDiscardEpub(token);
      } else {
        await invoke<void>("discard_epub_import", { importToken: token });
      }
    } catch {
      // Best-effort cleanup of staged import tokens.
    }
  }

  function applyReport(next: EpubFidelityReport) {
    report = next;
    editTitle = next.title;
    editAuthor = next.author;
    editAgeBand = next.age_band;
    editTrim = next.trim;
  }

  async function runInspection(loader: () => Promise<EpubFidelityReport | null>) {
    if (scanning || committing || closing || closed) return;
    scanning = true;
    errorMsg = null;
    const myGen = ++inspectGen;
    try {
      const prevToken = report?.import_token;
      report = null;
      await releaseTokenIfAny(prevToken);
      const next = await loader();
      if (closed || myGen !== inspectGen) {
        if (next?.import_token) {
          await releaseTokenIfAny(next.import_token);
        }
        return;
      }
      if (next) {
        applyReport(next);
      }
    } catch (e: unknown) {
      if (!closed && myGen === inspectGen) {
        errorMsg = e instanceof Error ? e.message : String(e);
      }
    } finally {
      if (myGen === inspectGen) {
        scanning = false;
      }
    }
  }

  async function handleChooseFile() {
    await runInspection(async () => {
      if (onChooseEpub) return onChooseEpub();
      return invoke<EpubFidelityReport | null>("pick_and_inspect_epub_for_import");
    });
  }

  async function handleDroppedFile(file: File) {
    if (!file.name.toLowerCase().endsWith(".epub")) {
      errorMsg = "Only .epub files can be imported here.";
      return;
    }
    // Match the native MAX_EPUB_IMPORT_BYTES guard before copying or Base64-encoding
    // a dropped archive. Rejecting it here also preserves the current preview.
    if (file.size === 0) {
      errorMsg = "The selected EPUB file is empty.";
      return;
    }
    if (file.size > 72 * 1024 * 1024) {
      errorMsg = "EPUB archive exceeds the 72 MiB safety limit.";
      return;
    }
    await runInspection(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (onInspectEpubBytes) return onInspectEpubBytes(file.name, bytes);
      return invoke<EpubFidelityReport | null>("inspect_epub_bytes_for_import", {
        fileName: file.name,
        bytesBase64: bytesToBase64(bytes),
      });
    });
  }

  async function handleDrop(event: DragEvent) {
    event.preventDefault();
    dragActive = false;
    if (scanning || committing || closing || closed) return;
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      await handleDroppedFile(file);
      return;
    }
    const rawText = event.dataTransfer?.getData("text/plain")?.trim();
    if (rawText && rawText.toLowerCase().endsWith(".epub")) {
      await runInspection(async () => {
        if (onInspectEpubPath) return onInspectEpubPath(rawText);
        return invoke<EpubFidelityReport | null>("inspect_epub_for_import", {
          path: rawText,
        });
      });
      return;
    }
    errorMsg = "Drop a valid .epub file to inspect its fidelity preview.";
  }

  function handleDragOver(event: DragEvent) {
    event.preventDefault();
    if (!scanning && !committing && !closing) {
      dragActive = true;
    }
  }

  function handleDragLeave(event: DragEvent) {
    if (event.currentTarget === event.target) {
      dragActive = false;
    }
  }

  async function handleClose() {
    if (committing || closing || closed) return;
    closing = true;
    closed = true;
    inspectGen += 1;
    const token = report?.import_token;
    report = null;
    await releaseTokenIfAny(token);
    leaveDialog();
    onClose();
  }

  function handleCancel(event: Event) {
    event.preventDefault();
    void handleClose();
  }

  async function handleCommit() {
    if (!report || !report.can_commit || committing || closing || closed) return;
    const trimmedTitle = editTitle.trim();
    const trimmedAuthor = editAuthor.trim();
    if (!trimmedTitle || !trimmedAuthor) {
      errorMsg = "Title and author are required before importing.";
      return;
    }

    committing = true;
    errorMsg = null;
    const token = report.import_token;
    const sha = report.archive_sha256;
    const overrides: EpubCommitOverrides = {
      title: trimmedTitle,
      author: trimmedAuthor,
      age_band: editAgeBand,
      trim: editTrim,
    };

    try {
      const imported = onCommitEpub
        ? await onCommitEpub(token, sha, overrides)
        : await invoke<BookWithPages>("commit_epub_import", {
            importToken: token,
            expectedSha256: sha,
            overrides,
          });
      report = null;
      closed = true;
      leaveDialog();
      onImported(imported);
    } catch (e: unknown) {
      report = null;
      const msg = e instanceof Error ? e.message : String(e);
      errorMsg = `${msg} Re-inspect the EPUB before trying again.`;
    } finally {
      committing = false;
    }
  }

  function layoutLabel(layout: string): string {
    switch (layout) {
      case "side-by-side":
        return "Side-by-Side (wrapped)";
      case "art-top":
        return "Art Top";
      case "full-bleed":
        return "Full-Bleed";
      default:
        return "Text Only";
    }
  }
</script>

<dialog
  class="bundle-modal epub-import-modal"
  aria-labelledby="epub-import-title"
  bind:this={dialogEl}
  oncancel={handleCancel}
>
  <div class="bundle-modal-header">
    <h2 id="epub-import-title" tabindex="-1" bind:this={headingEl}>
      Import EPUB eBook
    </h2>
  </div>

  <div class="bundle-modal-body">
    <p class="bundle-intro">
      Offline fidelity preview first: inspect chapters, headings, emphasis, captions, footnotes,
      and illustrations side-by-side before saving to your local library. Source <code>.epub</code>
      files are never modified.
    </p>

    <div
      class="epub-dropzone"
      class:is-drag-active={dragActive}
      role="region"
      aria-label="EPUB file picker and drop zone"
      ondragover={handleDragOver}
      ondragleave={handleDragLeave}
      ondrop={handleDrop}
    >
      <p class="epub-dropzone-text">
        {scanning ? "Inspecting EPUB archive…" : "Drop an .epub file here, or choose one from disk."}
      </p>
      <button
        type="button"
        class="btn btn-secondary"
        onclick={handleChooseFile}
        disabled={scanning || committing || closing}
      >
        {scanning ? "Inspecting…" : "Choose EPUB File"}
      </button>
    </div>

    {#if errorMsg}
      <div class="status status-error" role="alert">
        <p>{errorMsg}</p>
      </div>
    {/if}

    {#if report}
      <section class="epub-report-section" aria-label="EPUB fidelity report">
        <div class="epub-overrides-grid">
          <div class="field">
            <label for="epub-override-title">Book title</label>
            <input
              id="epub-override-title"
              type="text"
              maxlength={TITLE_MAX_CHARS}
              bind:value={editTitle}
              disabled={committing || closing}
            />
          </div>
          <div class="field">
            <label for="epub-override-author">Author</label>
            <input
              id="epub-override-author"
              type="text"
              maxlength={AUTHOR_MAX_CHARS}
              bind:value={editAuthor}
              disabled={committing || closing}
            />
          </div>
          <div class="field">
            <label for="epub-override-age">Age band</label>
            <select
              id="epub-override-age"
              bind:value={editAgeBand}
              disabled={committing || closing}
            >
              {#each AGE_BANDS as band}
                <option value={band}>{ageBandLabel(band)}</option>
              {/each}
            </select>
          </div>
          <div class="field">
            <label for="epub-override-trim">Trim size</label>
            <select
              id="epub-override-trim"
              bind:value={editTrim}
              disabled={committing || closing}
            >
              {#each TRIM_OPTIONS as opt}
                <option value={opt.id}>{opt.label}</option>
              {/each}
            </select>
          </div>
        </div>

        <p class="bundle-meta-note">
          <strong>Fingerprint:</strong> <code>{report.archive_sha256.slice(0, 16)}&hellip;</code>
          {#if report.language}
            &middot; <strong>Language:</strong> {report.language}
          {/if}
          {#if report.rights_statement}
            &middot; <strong>Rights:</strong> {report.rights_statement}
          {/if}
          &middot; <strong>Trim:</strong> {trimLabel(editTrim)}
        </p>

        <div class="epub-checklist-card" aria-label="Fidelity checklist">
          <h3>Fidelity Checklist</h3>
          <ul class="epub-checklist-grid">
            <li>
              <span class="badge" class:badge-done={report.checklist.has_cover}>
                {report.checklist.has_cover ? "Cover found" : "No cover"}
              </span>
            </li>
            <li><strong>{report.checklist.toc_entries}</strong> TOC entries</li>
            <li><strong>{report.checklist.chapters}</strong> chapters</li>
            <li><strong>{report.checklist.headings}</strong> headings</li>
            <li><strong>{report.checklist.bold_runs}</strong> bold runs</li>
            <li><strong>{report.checklist.italic_runs}</strong> italic runs</li>
            <li><strong>{report.checklist.inline_images}</strong> inline images</li>
            <li><strong>{report.checklist.captions}</strong> captions</li>
            <li><strong>{report.checklist.footnotes}</strong> footnotes</li>
            <li><strong>{report.checklist.page_breaks}</strong> page breaks</li>
            <li>
              <span class="badge" class:badge-draft={report.checklist.fixed_layout}>
                {report.checklist.fixed_layout ? "Fixed layout (pre-paginated)" : "Reflowable EPUB"}
              </span>
            </li>
          </ul>
        </div>

        {#if report.warnings.length > 0}
          <div
            class={report.can_commit ? "bundle-warnings" : "status status-error"}
            role={report.can_commit ? "status" : "alert"}
          >
            <p><strong>Fidelity Warnings ({report.warnings.length}):</strong></p>
            <ul class="epub-warning-list">
              {#each report.warnings as warn}
                <li>{warn}</li>
              {/each}
            </ul>
          </div>
        {/if}

        <div class="epub-preview-list" aria-label="Side-by-side spread preview">
          {#each report.pages as pg (pg.position)}
            <article class="epub-compare-row">
              <div class="epub-compare-col">
                <header class="epub-compare-head">
                  <strong>Original &middot; Section {pg.position}</strong>
                  {#if pg.chapter_title}
                    <span class="badge">{pg.chapter_title}</span>
                  {/if}
                  {#if pg.has_footnotes}
                    <span class="badge badge-draft">Footnotes</span>
                  {/if}
                </header>
                <p class="epub-excerpt">{pg.original_excerpt || "Illustration-only section."}</p>
              </div>

              <div class="epub-compare-col epub-pagemaster-col">
                <header class="epub-compare-head">
                  <strong>PageMaster Spread &middot; Page {pg.position}</strong>
                  <span class="badge">{layoutLabel(pg.layout)}</span>
                  {#if pg.wrap_hint}
                    <span class="badge badge-done">Wrap art</span>
                  {/if}
                </header>
                <div class="epub-spread-mini" class:has-wrap={pg.wrap_hint && !!pg.image_thumbnail_data_uri}>
                  {#if pg.image_thumbnail_data_uri}
                    <figure class="epub-mini-figure">
                      <img
                        class="bundle-thumb epub-mini-img"
                        src={pg.image_thumbnail_data_uri}
                        alt={pg.image_alt || `Page ${pg.position} illustration preview`}
                      />
                      {#if pg.caption}
                        <figcaption class="epub-mini-caption">{pg.caption}</figcaption>
                      {/if}
                    </figure>
                  {/if}
                  <p class="epub-pagemaster-text">{pg.pagemaster_text}</p>
                </div>
              </div>
            </article>
          {/each}
        </div>
      </section>
    {/if}
  </div>

  <footer class="bundle-modal-footer">
    <div class="bundle-confirm-actions">
      <button
        type="button"
        class="btn btn-secondary"
        onclick={handleClose}
        disabled={committing || closing}
      >
        Cancel
      </button>
      {#if report?.can_commit}
        <button
          type="button"
          class="btn btn-primary"
          onclick={handleCommit}
          disabled={committing || closing || scanning || !editTitle.trim() || !editAuthor.trim()}
        >
          {committing ? "Importing…" : "Import Book"}
        </button>
      {/if}
    </div>
  </footer>
</dialog>

<style>
  .epub-import-modal {
    width: min(60rem, calc(100% - 2rem));
  }

  .epub-dropzone {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    border: 2px dashed var(--border);
    border-radius: 10px;
    background: var(--cream);
    transition: border-color 0.15s ease, background 0.15s ease;
  }

  .epub-dropzone.is-drag-active {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .epub-dropzone-text {
    margin: 0;
    font-size: 0.92rem;
  }

  .epub-report-section {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }

  .epub-overrides-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 0.65rem;
  }

  .epub-checklist-card {
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--cream);
  }

  .epub-checklist-card h3 {
    margin: 0 0 0.45rem;
    font-size: 0.96rem;
  }

  .epub-checklist-grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem 0.9rem;
    font-size: 0.86rem;
    align-items: center;
  }

  .epub-warning-list {
    margin: 0.25rem 0 0;
    padding-left: 1.25rem;
  }

  .epub-preview-list {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }

  .epub-compare-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 0.75rem;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--card);
  }

  .epub-compare-col {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    min-width: 0;
  }

  .epub-pagemaster-col {
    border-left: 1px solid var(--border);
    padding-left: 0.75rem;
  }

  .epub-compare-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.86rem;
  }

  .epub-excerpt,
  .epub-pagemaster-text {
    margin: 0;
    font-size: 0.88rem;
    line-height: 1.5;
    white-space: pre-line;
    overflow-wrap: anywhere;
  }

  .epub-spread-mini.has-wrap::after {
    content: "";
    display: block;
    clear: both;
  }

  .epub-mini-figure {
    margin: 0 0 0.45rem;
    max-width: 8.5rem;
  }

  .epub-spread-mini.has-wrap .epub-mini-figure {
    float: left;
    margin: 0 0.75rem 0.35rem 0;
  }

  .epub-mini-img {
    max-height: 6.5rem;
    width: auto;
  }

  .epub-mini-caption {
    margin-top: 0.2rem;
    font-size: 0.76rem;
    font-style: italic;
    color: var(--ink-soft);
  }

  @media (max-width: 40rem) {
    .epub-compare-row {
      grid-template-columns: 1fr;
    }

    .epub-pagemaster-col {
      border-left: none;
      border-top: 1px solid var(--border);
      padding-left: 0;
      padding-top: 0.65rem;
    }
  }
</style>
