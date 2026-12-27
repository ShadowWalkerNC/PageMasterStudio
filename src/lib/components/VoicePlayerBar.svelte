<script lang="ts">
  interface Props {
    hasRecordedAudio: boolean;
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
    voiceSourceLabel: string;
    disabled?: boolean;
    onTogglePlay: () => void;
    onStop: () => void;
    onSeek: (seconds: number) => void;
    onToggleDeviceVoice: () => void;
    onSpeedChange: (speed: number) => void;
    onToggleFollowAlong: () => void;
    onToggleAutoAdvance: () => void;
  }

  let {
    hasRecordedAudio,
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
    voiceSourceLabel,
    disabled = false,
    onTogglePlay,
    onStop,
    onSeek,
    onToggleDeviceVoice,
    onSpeedChange,
    onToggleFollowAlong,
    onToggleAutoAdvance,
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
  let canShowPlayer = $derived(hasRecordedAudio || hasWords);
  let syncBadgeText = $derived.by(() => {
    if (!hasRecordedAudio || !followAlong) return null;
    if (timingMode === "exact") return "Word sync";
    return "Word timing unavailable";
  });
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

      {#if isActive}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-stop-btn"
          {disabled}
          onclick={onStop}
        >
          Stop
        </button>
      {/if}

      {#if voiceSourceLabel}
        <span class="voice-source-pill">{voiceSourceLabel}</span>
      {/if}

      {#if syncBadgeText}
        <span class="narration-sync-badge" role="status">{syncBadgeText}</span>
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
          class:is-pressed={followAlong}
          aria-pressed={followAlong}
          {disabled}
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
    {:else}
      <button
        type="button"
        class="btn btn-secondary btn-compact voice-play-btn"
        aria-label={speaking ? "Pause device voice" : "Play with device voice"}
        aria-pressed={speaking}
        {disabled}
        onclick={onToggleDeviceVoice}
      >
        {speaking ? "Pause" : "Play"}
      </button>

      {#if speaking}
        <button
          type="button"
          class="btn btn-secondary btn-compact voice-stop-btn"
          {disabled}
          onclick={onStop}
        >
          Stop
        </button>
      {/if}

      {#if voiceSourceLabel}
        <span class="voice-source-pill">{voiceSourceLabel}</span>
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
