<script lang="ts">
  import type { AudioLoadState } from "../narrationController";

  interface Props {
    hasRecordedAudio: boolean;
    audioAttached?: boolean;
    audioLoadState?: AudioLoadState;
    audioErrorMessage?: string | null;
    onRetryAudio?: () => void;
    hasWords: boolean;
    isPlaying: boolean;
    isPausedRecorded: boolean;
    speaking: boolean;
    currentTime: number;
    duration: number;
    playbackSpeed: number;
    followAlong: boolean;
    autoAdvance: boolean;
    timingMode: string | null;
    measuredPhrase?: string | null;
    voiceSourceLabel: string;
    disabled?: boolean;
    onTogglePlay: () => void;
    onStop: () => void;
    onSeek: (seconds: number) => void;
    onToggleDeviceVoice: () => void;
    onSpeedChange: (speed: number) => void;
    onToggleFollowAlong: () => void;
    onToggleAutoAdvance: () => void;
    onOpenNarration?: () => void;
  }

  let {
    hasRecordedAudio,
    audioAttached,
    audioLoadState,
    audioErrorMessage = null,
    onRetryAudio,
    hasWords,
    isPlaying,
    isPausedRecorded,
    speaking,
    currentTime,
    duration,
    playbackSpeed,
    followAlong,
    autoAdvance,
    timingMode,
    measuredPhrase = null,
    voiceSourceLabel,
    disabled = false,
    onTogglePlay,
    onStop,
    onSeek,
    onToggleDeviceVoice,
    onSpeedChange,
    onToggleFollowAlong,
    onToggleAutoAdvance,
    onOpenNarration,
  }: Props = $props();

  function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
    const total = Math.floor(seconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  let safeDuration = $derived(Number.isFinite(duration) && duration > 0 ? duration : 0);
  let safeCurrentTime = $derived(
    Number.isFinite(currentTime) && currentTime > 0
      ? safeDuration > 0
        ? Math.min(currentTime, safeDuration)
        : currentTime
      : 0,
  );
  let isActive = $derived(isPlaying || isPausedRecorded || speaking);
  let resolvedAudioAttached = $derived(audioAttached ?? hasRecordedAudio);
  let resolvedLoadState = $derived<AudioLoadState>(
    audioLoadState ?? (hasRecordedAudio ? "ready" : resolvedAudioAttached ? "loading" : "idle"),
  );
  let canShowPlayer = $derived(
    hasRecordedAudio || resolvedAudioAttached || resolvedLoadState !== "idle" || hasWords,
  );
  let hasExactTiming = $derived(timingMode === "exact" && hasWords);
  let hasMeasuredTiming = $derived(timingMode === "measured-segments" && hasWords);
  let syncAvailable = $derived(hasExactTiming || hasMeasuredTiming);
  let manualListening = $derived(hasRecordedAudio && !syncAvailable);
  let syncBadgeText = $derived.by(() => {
    if (!hasRecordedAudio) return null;
    if (manualListening) return "Manual listening: word timing unavailable";
    return hasExactTiming ? (followAlong ? "Word sync" : "Word sync off") : (followAlong ? "Measured phrase sync" : "Measured phrase sync off");
  });

  function skipSeconds(delta: number) {
    if (disabled || safeDuration <= 0) return;
    onSeek(Math.max(0, Math.min(safeDuration, safeCurrentTime + delta)));
  }
</script>

{#if canShowPlayer}
  <div class="voice-player-bar reader-voice-compact" role="region" aria-label="Read-aloud narration">
    {#if hasRecordedAudio}
      <button
        type="button"
        class="btn btn-primary btn-compact voice-play-btn"
        aria-label={isPlaying ? "Pause narration" : "Play narration"}
        aria-pressed={isPlaying}
        {disabled}
        onclick={onTogglePlay}
      >
        {isPlaying ? "Pause" : "Play"}
      </button>

      <div class="voice-scrubber-group">
        <input
          type="range"
          class="reader-seek-slider voice-player-scrubber"
          min="0"
          max={safeDuration > 0 ? safeDuration : 1}
          step="0.1"
          value={safeCurrentTime}
          aria-label="Narration position"
          disabled={disabled || safeDuration <= 0}
          oninput={(e) => onSeek(Number(e.currentTarget.value))}
        />
        <span class="voice-player-time" aria-label="Narration time">
          {formatTime(safeCurrentTime)} / {formatTime(safeDuration)}
        </span>
      </div>

      {#if manualListening}
        <div class="voice-manual-seek" role="group" aria-label="Manual narration position">
          <button type="button" class="btn btn-secondary btn-compact" aria-label="Rewind 5 seconds" disabled={disabled || safeDuration <= 0 || safeCurrentTime <= 0} onclick={() => skipSeconds(-5)}>−5s</button>
          <button type="button" class="btn btn-secondary btn-compact" aria-label="Forward 5 seconds" disabled={disabled || safeDuration <= 0 || safeCurrentTime >= safeDuration} onclick={() => skipSeconds(5)}>+5s</button>
        </div>
      {/if}

      <button
        type="button"
        class="btn btn-secondary btn-compact voice-stop-btn"
        disabled={disabled || !isActive}
        onclick={onStop}
      >
        Stop
      </button>

      {#if voiceSourceLabel}
        <span class="voice-source-pill">{voiceSourceLabel}</span>
      {/if}

      {#if syncBadgeText}
        <span class="narration-sync-badge" class:measured-mode={hasMeasuredTiming} role="status">{syncBadgeText}</span>
      {/if}

      <div class="voice-controls-group">
        <select
          class="layout-select reader-speed-select voice-speed-select"
          aria-label="Playback speed"
          value={String(playbackSpeed)}
          {disabled}
          onchange={(e) => onSpeedChange(Number(e.currentTarget.value))}
        >
          <option value="0.85">0.85x</option>
          <option value="1">1.0x</option>
          <option value="1.15">1.15x</option>
        </select>

        <button
          type="button"
          class="btn btn-secondary btn-compact voice-toggle-btn"
          class:is-pressed={syncAvailable && followAlong}
          aria-pressed={syncAvailable && followAlong}
          disabled={disabled || !syncAvailable}
          title={hasExactTiming ? "Toggle synchronized word highlighting" : hasMeasuredTiming ? "Toggle measured phrase follow-along" : "Word timing is unavailable for this recording"}
          onclick={onToggleFollowAlong}
        >
          Follow-along
        </button>

        <button
          type="button"
          class="btn btn-secondary btn-compact voice-toggle-btn"
          class:is-pressed={autoAdvance}
          aria-pressed={autoAdvance}
          {disabled}
          onclick={onToggleAutoAdvance}
        >
          Auto-turn
        </button>
      </div>
      {#if hasMeasuredTiming}
        <div class="voice-segment-slot">
          {#if followAlong && measuredPhrase}
            <div class="voice-segment-readalong" aria-label="Current narrated phrase">{measuredPhrase}</div>
          {/if}
        </div>
      {/if}
    {:else if resolvedLoadState === "loading"}
      <span class="voice-source-pill voice-source-loading" role="status" aria-live="polite">Loading narration&hellip;</span>
    {:else if resolvedLoadState === "error"}
      <span
        class="voice-source-pill voice-source-error"
        role="alert"
        title={audioErrorMessage ?? undefined}
      >
        Narration load failed
      </span>
      {#if onRetryAudio}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-retry-btn"
          aria-label="Retry loading narration"
          {disabled}
          onclick={onRetryAudio}
        >
          Retry
        </button>
      {/if}
    {:else if resolvedLoadState === "missing"}
      <span
        class="voice-source-pill voice-source-missing-file"
        role="alert"
        title={audioErrorMessage ?? undefined}
      >
        Narration file missing
      </span>
      {#if onRetryAudio}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-retry-btn"
          aria-label="Retry loading narration"
          {disabled}
          onclick={onRetryAudio}
        >
          Retry
        </button>
      {/if}
      {#if onOpenNarration}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-add-btn"
          {disabled}
          onclick={onOpenNarration}
        >
          Add narration
        </button>
      {/if}
    {:else}
      <span class="voice-source-pill voice-source-missing" role="status">No recorded narration</span>
      {#if onOpenNarration}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-add-btn"
          {disabled}
          onclick={onOpenNarration}
        >
          Add narration
        </button>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .voice-player-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    max-width: 100%;
    overflow-x: hidden;
  }

  .voice-scrubber-group {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    flex: 1 1 9.5rem;
    max-width: 16rem;
  }

  .voice-player-scrubber {
    flex: 1 1 4.5rem;
    min-width: 4rem;
    max-width: 100%;
    margin: 0;
    accent-color: var(--accent, #9c4a1f);
    cursor: pointer;
  }

  .voice-player-time {
    font-size: 0.76rem;
    font-variant-numeric: tabular-nums;
    color: var(--reader-chrome-ink, inherit);
    white-space: nowrap;
    flex-shrink: 0;
  }

  .voice-source-pill,
  .narration-sync-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    border: 1px solid var(--reader-chrome-border, #d8ccb8);
    background: rgba(156, 74, 31, 0.1);
    color: var(--reader-chrome-ink, inherit);
    font-size: 0.74rem;
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .voice-source-loading {
    background: rgba(51, 75, 118, 0.12);
    border-color: rgba(51, 75, 118, 0.35);
  }

  .voice-source-error,
  .voice-source-missing-file {
    background: rgba(156, 40, 31, 0.12);
    border-color: rgba(156, 40, 31, 0.45);
    color: #7c1f18;
  }

  .voice-retry-btn:focus-visible {
    outline: 3px solid var(--accent, #9c4a1f);
    outline-offset: 2px;
  }

  .narration-sync-badge { white-space: normal; max-width: 100%; overflow-wrap: anywhere; }
  /* Reserve the measured-phrase area before playback, and retain Stop's
     footprint when idle. Playback never adds a third row to the book stage. */
  .voice-play-btn { min-inline-size: 4.5rem; }
  .narration-sync-badge.measured-mode { inline-size: 12rem; min-block-size: 2.1em; box-sizing: border-box; }
  .voice-segment-slot { flex: 1 0 100%; min-width: 0; max-width: 100%; block-size: 3.25em; box-sizing: border-box; overflow: hidden; }
  .voice-segment-readalong { min-width: 0; max-width: 100%; block-size: 100%; box-sizing: border-box; overflow-wrap: anywhere; background: var(--reader-overlay-bg, #fffdf8); color: var(--reader-page-ink, #1f1a15); border: 1px solid var(--reader-chrome-border, #d8ccb8); padding: 0.3rem 0.55rem; border-radius: 0.4rem; font-weight: 600; overflow-y: auto; }
  .voice-manual-seek { display: inline-flex; align-items: center; gap: 0.2rem; }
  .voice-manual-seek .btn { min-width: 2.5rem; }

  .voice-controls-group {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem;
    min-width: 0;
    max-width: 100%;
  }

  .voice-speed-select {
    min-height: 32px;
    padding: 0.18rem 0.4rem;
    border-radius: 8px;
    border: 1px solid var(--reader-chrome-border, #d8ccb8);
    background: var(--reader-chrome-bg, #fffdf8);
    color: var(--reader-chrome-ink, #1f1a15);
    font: inherit;
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .voice-toggle-btn.is-pressed {
    background: var(--accent, #9c4a1f);
    border-color: var(--accent-dark, #7a3814);
    color: #fffdf8;
  }

  @media (max-width: 48rem) {
    .voice-player-bar {
      width: 100%;
      justify-content: flex-start;
      gap: 0.3rem;
    }

    .voice-scrubber-group {
      flex: 1 1 8rem;
      max-width: 100%;
    }
  }
</style>
