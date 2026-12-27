<script lang="ts">
  import { onMount } from "svelte";
  import type { PdfPreflightReport } from "../types";

  interface Props {
    bookTitle: string;
    trimLabelText: string;
    report: PdfPreflightReport | null;
    busy: boolean;
    exporting: boolean;
    includeBleed: boolean;
    onToggleBleed: (includeBleed: boolean) => void;
    onConfirm: () => void;
    onClose: () => void;
    onJumpToPage?: (position: number) => void;
  }

  let {
    bookTitle,
    trimLabelText,
    report,
    busy,
    exporting,
    includeBleed,
    onToggleBleed,
    onConfirm,
    onClose,
    onJumpToPage,
  }: Props = $props();

  let dialogEl: HTMLDialogElement;
  let headingEl = $state<HTMLHeadingElement | null>(null);
  let opener: HTMLElement | null = null;
  let closed = false;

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
      leaveDialog();
    };
  });

  function handleClose() {
    if (exporting || closed) return;
    closed = true;
    leaveDialog();
    onClose();
  }

  function handleCancel(event: Event) {
    event.preventDefault();
    handleClose();
  }

  function handleJump(position: number) {
    if (exporting) return;
    closed = true;
    leaveDialog();
    onClose();
    onJumpToPage?.(position);
  }

  function dpiStatusLabel(dpi: number): string {
    if (dpi >= 300) return "Print-ready (300+ DPI)";
    if (dpi >= 150) return "Acceptable (150-299 DPI)";
    return "Low resolution (<150 DPI)";
  }
</script>

<dialog
  class="bundle-modal preflight-modal"
  aria-labelledby="pdf-preflight-title"
  bind:this={dialogEl}
  oncancel={handleCancel}
>
  <div class="bundle-modal-header">
    <div>
      <h2 id="pdf-preflight-title" tabindex="-1" bind:this={headingEl}>
        Print PDF Preflight
      </h2>
      <p class="preflight-book-subtitle">{bookTitle}</p>
    </div>
  </div>

  <div class="bundle-modal-body">
    <section class="preflight-specs-card" aria-label="Print layout specifications">
      <div class="preflight-specs-row">
        <span><strong>Trim size:</strong> {trimLabelText}</span>
        <span>
          <strong>Safe margin:</strong>
          {(report?.safe_margin_in ?? 0.75).toFixed(2)} in
        </span>
        <span>
          <strong>Bleed:</strong>
          {includeBleed ? `${(report?.bleed_in ?? 0.125).toFixed(3)} in` : "None"}
        </span>
      </div>

      <label class="preflight-bleed-toggle">
        <input
          type="checkbox"
          data-testid="preflight-bleed-checkbox"
          checked={includeBleed}
          disabled={busy || exporting}
          onchange={(e) => onToggleBleed(e.currentTarget.checked)}
        />
        <span>Include 0.125 in print bleed (adds TrimBox &amp; BleedBox)</span>
      </label>
    </section>

    {#if busy}
      <div class="status" role="status">
        <p>Checking text overflow, margins, and image DPI&hellip;</p>
      </div>
    {:else if report}
      {#if report.overflow_errors.length > 0}
        <div class="status status-error" role="alert">
          <p><strong>Overflow errors — fix before saving PDF:</strong></p>
          <ul class="preflight-issue-list">
            {#each report.overflow_errors as issue}
              <li class="preflight-issue-row">
                <span><strong>{issue.section}:</strong> {issue.message}</span>
                {#if issue.page_position !== null && onJumpToPage}
                  <button
                    type="button"
                    class="btn btn-secondary btn-compact"
                    onclick={() => handleJump(issue.page_position!)}
                    disabled={exporting}
                  >
                    Go to Page {issue.page_position}
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if report.warnings.length > 0}
        <div class="bundle-warnings" role="status">
          <p><strong>Preflight Warnings ({report.warnings.length}):</strong></p>
          <ul class="preflight-issue-list">
            {#each report.warnings as warn}
              <li>
                <strong>{warn.section}:</strong> {warn.message}
              </li>
            {/each}
          </ul>
        </div>
      {:else if report.ok_to_export}
        <p class="preflight-status preflight-ok" role="status">
          Ready for print: 300 DPI check and 0.75 in safe margins passed.
        </p>
      {/if}

      {#if report.images.length > 0}
        <section class="preflight-dpi-section" aria-label="Per-image effective DPI">
          <h3>Image Resolution Check</h3>
          <div class="preflight-table-wrap">
            <table class="preflight-dpi-table">
              <thead>
                <tr>
                  <th scope="col">Section</th>
                  <th scope="col">Source Pixels</th>
                  <th scope="col">Placed Size</th>
                  <th scope="col">Effective DPI</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {#each report.images as img}
                  <tr>
                    <td>{img.section}</td>
                    <td>{img.source_width_px}&times;{img.source_height_px} px</td>
                    <td>{img.placed_width_in.toFixed(2)}&times;{img.placed_height_in.toFixed(2)} in</td>
                    <td><strong>{img.effective_dpi} DPI</strong></td>
                    <td>
                      <span
                        class="badge"
                        class:badge-done={img.effective_dpi >= 300}
                        class:badge-draft={img.effective_dpi < 300 && img.effective_dpi >= 150}
                        class:badge-low={img.effective_dpi < 150}
                      >
                        {dpiStatusLabel(img.effective_dpi)}
                      </span>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </section>
      {/if}
    {:else}
      <div class="status" role="status">
        <p>No preflight report available yet.</p>
      </div>
    {/if}
  </div>

  <footer class="bundle-modal-footer">
    <div class="bundle-confirm-actions">
      <button
        type="button"
        class="btn btn-secondary"
        onclick={handleClose}
        disabled={exporting}
      >
        Cancel
      </button>
      <button
        type="button"
        class="btn btn-primary"
        onclick={onConfirm}
        disabled={busy || exporting || !report?.ok_to_export}
      >
        {exporting ? "Exporting…" : "Save Print PDF"}
      </button>
    </div>
  </footer>
</dialog>

<style>
  .preflight-book-subtitle {
    margin: 0.15rem 0 0;
    font-size: 0.88rem;
    color: var(--ink-soft);
  }

  .preflight-specs-card {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.75rem 0.9rem;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--cream);
  }

  .preflight-specs-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem 1.25rem;
    font-size: 0.92rem;
  }

  .preflight-issue-list {
    margin: 0.35rem 0 0;
    padding-left: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .preflight-issue-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .preflight-dpi-section h3 {
    margin: 0 0 0.45rem;
    font-size: 0.98rem;
  }

  .preflight-table-wrap {
    width: 100%;
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: 8px;
  }

  .preflight-dpi-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
    background: var(--card);
  }

  .preflight-dpi-table th,
  .preflight-dpi-table td {
    padding: 0.45rem 0.65rem;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }

  .preflight-dpi-table th {
    background: var(--cream);
    font-weight: 700;
  }

  .preflight-dpi-table tbody tr:last-child td {
    border-bottom: none;
  }

  .badge-low {
    background: var(--danger-soft);
    color: var(--danger);
  }
</style>
