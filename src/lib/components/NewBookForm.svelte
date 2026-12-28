<script lang="ts">
  import { createBook } from "../api";
  import { toastError, toastSuccess } from "../toast.svelte";
  import {
    AGE_BANDS,
    DEFAULT_AGE_BAND,
    DEFAULT_COVER_COLOR,
    ageBandLabel,
    ageBandPreset,
    PAGE_COUNT_MAX,
    PAGE_COUNT_MIN,
    TRIM_OPTIONS,
    trimAspectRatio,
    trimLabel,
    type BookWithPages,
    type NewBookInput,
  } from "../types";
  import { validateBookInput, type BookInputErrors } from "../validation";

  interface Props {
    onCreated: (created: BookWithPages) => void;
    onCancel: () => void;
  }

  let { onCreated, onCancel }: Props = $props();

  let headingEl = $state<HTMLHeadingElement | null>(null);
  let title = $state("");
  let author = $state("");
  let age_band = $state<string>(DEFAULT_AGE_BAND);
  let page_count = $state(ageBandPreset(DEFAULT_AGE_BAND).pageCount);
  let trim = $state<string>(ageBandPreset(DEFAULT_AGE_BAND).trim);
  let trimTouched = $state(false);
  let pagesTouched = $state(false);
  let activePreset = $derived(ageBandPreset(age_band));
  let previewTitle = $derived(title.trim() || "Untitled Book");
  let previewAuthor = $derived(author.trim() || "Your Name");
  let previewAspect = $derived(trimAspectRatio(trim));
  let previewTrimLabel = $derived(trimLabel(trim));
  let previewLayout = $derived(activePreset.defaultLayout);
  let previewLayoutName = $derived(layoutLabel(activePreset.defaultLayout));
  let previewPages = $derived(
    Number.isFinite(page_count) && page_count > 0 ? page_count : activePreset.pageCount,
  );
  let errors = $state<BookInputErrors>({});
  let submitError = $state<string | null>(null);
  let saving = $state(false);

  function layoutLabel(layout: string): string {
    switch (layout) {
      case "side-by-side":
        return "Side-by-Side";
      case "text-only":
        return "Text-Only";
      case "full-bleed":
        return "Full-Bleed";
      default:
        return "Art Top";
    }
  }

  function handleAgeChange(event: Event) {
    const nextBand = (event.currentTarget as HTMLSelectElement).value;
    age_band = nextBand;
    const preset = ageBandPreset(nextBand);
    if (!trimTouched) {
      trim = preset.trim;
      if (errors.trim) errors = { ...errors, trim: undefined };
    }
    if (!pagesTouched) {
      page_count = preset.pageCount;
      if (errors.page_count) errors = { ...errors, page_count: undefined };
    }
  }

  $effect(() => {
    headingEl?.focus();
  });

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const input: NewBookInput = {
      title: title.trim(),
      author: author.trim(),
      age_band,
      page_count,
      trim,
    };
    errors = validateBookInput(input);
    if (Object.keys(errors).length > 0) {
      toastError("Please fix the highlighted fields before creating your book.");
      return;
    }
    saving = true;
    submitError = null;
    try {
      const created = await createBook(input);
      toastSuccess(`Created “${created.book.title}”.`);
      onCreated(created);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      submitError = msg;
      toastError(`Could not create book: ${msg}`);
    } finally {
      saving = false;
    }
  }
</script>

<div class="toolbar">
  <h2 tabindex="-1" bind:this={headingEl}>Create New Book</h2>
  <button type="button" class="btn btn-secondary" onclick={onCancel}>&larr; Library</button>
</div>

<div class="newbook-layout">
  <form class="book-form" onsubmit={handleSubmit} novalidate>
    {#if submitError}
      <div class="status status-error" role="alert">
        <p><strong>Could not save your book.</strong> {submitError}</p>
      </div>
    {/if}

    <div class="field">
      <label for="book-title">Title</label>
      <input
        id="book-title"
        name="title"
        type="text"
        autocomplete="off"
        bind:value={title}
        oninput={() => {
          if (errors.title) errors = { ...errors, title: undefined };
        }}
        aria-invalid={errors.title ? "true" : undefined}
        aria-describedby={errors.title ? "book-title-error" : undefined}
      />
      {#if errors.title}
        <p class="error" id="book-title-error" role="alert">{errors.title}</p>
      {/if}
    </div>

    <div class="field">
      <label for="book-author">Author</label>
      <input
        id="book-author"
        name="author"
        type="text"
        autocomplete="off"
        bind:value={author}
        oninput={() => {
          if (errors.author) errors = { ...errors, author: undefined };
        }}
        aria-invalid={errors.author ? "true" : undefined}
        aria-describedby={errors.author ? "book-author-error" : undefined}
      />
      {#if errors.author}
        <p class="error" id="book-author-error" role="alert">{errors.author}</p>
      {/if}
    </div>

    <div class="field">
      <label for="book-age">Age band</label>
      <select
        id="book-age"
        name="age_band"
        bind:value={age_band}
        onchange={handleAgeChange}
        aria-invalid={errors.age_band ? "true" : undefined}
        aria-describedby={errors.age_band ? "book-age-error" : "book-age-preset"}
      >
        {#each AGE_BANDS as band (band)}
          <option value={band}>{ageBandLabel(band)}</option>
        {/each}
      </select>
      <p class="hint" id="book-age-preset" role="status">
        Preset: {activePreset.kindLabel} &middot; starts pages as {previewLayoutName}, {activePreset.defaultFontSize.toUpperCase()} text.
      </p>
      {#if errors.age_band}
        <p class="error" id="book-age-error" role="alert">{errors.age_band}</p>
      {/if}
    </div>

    <div class="field">
      <label for="book-pages">Page count</label>
      <input
        id="book-pages"
        name="page_count"
        type="number"
        min={PAGE_COUNT_MIN}
        max={PAGE_COUNT_MAX}
        step="1"
        bind:value={page_count}
        oninput={() => {
          pagesTouched = true;
          if (errors.page_count) errors = { ...errors, page_count: undefined };
        }}
        aria-invalid={errors.page_count ? "true" : undefined}
        aria-describedby={errors.page_count ? "book-pages-error" : "book-pages-hint"}
      />
      <p class="hint" id="book-pages-hint">
        Between {PAGE_COUNT_MIN} and {PAGE_COUNT_MAX} pages. You can add or remove pages later.
      </p>
      {#if errors.page_count}
        <p class="error" id="book-pages-error" role="alert">{errors.page_count}</p>
      {/if}
    </div>

    <div class="field">
      <label for="book-trim">Trim size</label>
      <select
        id="book-trim"
        name="trim"
        bind:value={trim}
        onchange={() => {
          trimTouched = true;
          if (errors.trim) errors = { ...errors, trim: undefined };
        }}
        aria-invalid={errors.trim ? "true" : undefined}
        aria-describedby={errors.trim ? "book-trim-error" : "book-trim-hint"}
      >
        {#each TRIM_OPTIONS as opt (opt.id)}
          <option value={opt.id}>{opt.label}</option>
        {/each}
      </select>
      <p class="hint" id="book-trim-hint">Choose your page proportions for PDF and EPUB export.</p>
      {#if errors.trim}
        <p class="error" id="book-trim-error" role="alert">{errors.trim}</p>
      {/if}
    </div>

    <div class="form-actions">
      <button type="submit" class="btn btn-primary" disabled={saving}>
        {saving ? "Creating…" : "Create Book"}
      </button>
    </div>
  </form>

  <aside class="newbook-preview-card" aria-label="Live cover, spine, trim, and layout preview">
    <div class="newbook-preview-header">
      <h3>Live Book Preview</h3>
      <span class="badge badge-draft">{activePreset.kindLabel}</span>
    </div>

    <div class="newbook-preview-visuals">
      <div
        class="newbook-mini-spine"
        style={`--cover-color: ${DEFAULT_COVER_COLOR}`}
        aria-hidden="true"
      >
        <span class="newbook-mini-spine-band"></span>
        <span class="newbook-mini-spine-title">{previewTitle}</span>
        <span class="newbook-mini-spine-author">{previewAuthor}</span>
      </div>

      <div
        class="newbook-mini-cover"
        style={`--cover-color: ${DEFAULT_COVER_COLOR}; --trim-aspect: ${previewAspect}`}
      >
        <span class="newbook-mini-cover-band" aria-hidden="true"></span>
        <span class="newbook-mini-cover-title">{previewTitle}</span>
        <span class="newbook-mini-cover-author">by {previewAuthor}</span>
        <span class="newbook-mini-cover-age">{ageBandLabel(age_band)}</span>
      </div>
    </div>

    <div class="newbook-spread-preview">
      <p class="newbook-spread-label">
        Page layout: <strong>{previewLayoutName}</strong>
      </p>
      <div
        class={`newbook-spread-diagram layout-${previewLayout}`}
        style={`--trim-aspect: ${previewAspect}`}
        aria-hidden="true"
      >
        {#if previewLayout !== "text-only"}
          <div class="newbook-diagram-art">Art</div>
        {/if}
        <div class="newbook-diagram-text">
          <span></span>
          <span></span>
          <span></span>
        </div>
      </div>
    </div>

    <ul class="newbook-preview-specs">
      <li>{previewTrimLabel}</li>
      <li>{previewPages} pages</li>
      <li>{activePreset.defaultFontSize.toUpperCase()} text</li>
    </ul>
  </aside>
</div>
