/**
 * Pure helpers for select-a-word narration in the quiet reader.
 * Words keep a global page index so a tap can speak from that word
 * to the end of the page with the device voice.
 */
import type { StoryBlock } from "./richtext";

export interface WordToken {
  word: string;
  index: number;
}

/** Split one run of text into word tokens starting at startIndex. */
export function tokenizeText(text: string, startIndex = 0): WordToken[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  return words.map((word, i) => ({ word, index: startIndex + i }));
}

/** Split one run while preserving whitespace gaps for faithful rendering. */
export type RunPart =
  | { kind: "word"; word: string; index: number }
  | { kind: "space"; text: string };

export function splitRunPreservingSpaces(text: string, startIndex = 0): RunPart[] {
  const parts: RunPart[] = [];
  const chunks = text.split(/(\s+)/);
  let next = startIndex;
  for (const chunk of chunks) {
    if (chunk === "") continue;
    if (/^\s+$/.test(chunk)) {
      parts.push({ kind: "space", text: chunk });
    } else {
      parts.push({ kind: "word", word: chunk, index: next });
      next += 1;
    }
  }
  return parts;
}

/** Flat reading-order word list for a page. */
export function collectPageWords(blocks: StoryBlock[]): string[] {
  const words: string[] = [];
  for (const block of blocks) {
    for (const run of block.runs) {
      for (const token of tokenizeText(run.text, 0)) {
        words.push(token.word);
      }
    }
  }
  return words;
}

/** Spoken text from a word index to the end of the page. */
export function spokenTextFrom(words: string[], fromIndex: number): string {
  if (!Array.isArray(words) || words.length === 0) return "";
  const start = Math.min(Math.max(0, Math.floor(fromIndex)), words.length);
  return words.slice(start).join(" ");
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export function countSentences(text: string): number {
  const matches = text.match(/[^.!?]+[.!?]+/g);
  if (!matches) return text.trim() ? 1 : 0;
  return matches.length;
}

export interface SpokenWordSpan {
  wordIndex: number;
  startChar: number;
  endChar: number;
}

export interface SpokenWindow {
  text: string;
  spans: SpokenWordSpan[];
}

const CLOSING_PUNCT_RE = /^[.,!?;:)\]]+$/;

/**
 * Build natural spoken text from `fromIndex` while tracking exact character spans
 * back to global page word indices so SpeechSynthesis `onboundary` events can
 * highlight the right word without duplicating spacing bugs around punctuation.
 */
export function buildSpokenWindow(words: string[], fromIndex: number): SpokenWindow {
  if (!Array.isArray(words) || words.length === 0) {
    return { text: "", spans: [] };
  }
  const start = Math.min(Math.max(0, Math.floor(fromIndex)), words.length);
  const spans: SpokenWordSpan[] = [];
  let text = "";

  for (let i = start; i < words.length; i += 1) {
    const token = words[i];
    if (token.length === 0) continue;
    const attach = text.length > 0 && CLOSING_PUNCT_RE.test(token);
    if (text.length > 0 && !attach) {
      text += " ";
    }
    const startChar = text.length;
    text += token;
    spans.push({ wordIndex: i, startChar, endChar: text.length });
  }

  return { text, spans };
}

/** Resolve a SpeechSynthesis `charIndex` back to the global page word index. */
export function resolveWordIndexAtCharOffset(
  window: SpokenWindow,
  charIndex: number,
): number | null {
  if (!window || window.spans.length === 0 || !Number.isFinite(charIndex) || charIndex < 0) {
    return null;
  }
  const off = Math.floor(charIndex);
  if (off >= window.text.length) return null;

  for (const span of window.spans) {
    if (off >= span.startChar && off < span.endChar) {
      return span.wordIndex;
    }
  }
  // If charIndex falls on an inter-word space, pick the next upcoming word if within text.
  for (const span of window.spans) {
    if (span.startChar >= off) {
      return span.wordIndex;
    }
  }
  return null;
}

export type NarrationTimingMode = "exact" | "sentence-aligned" | "estimated";

export interface WordTimingCue {
  i: number;
  s: number;
  e: number;
}

export interface NarrationTimings {
  mode: NarrationTimingMode;
  durationMs: number;
  cues: WordTimingCue[];
}

export function parseNarrationTimings(raw: string | null | undefined): NarrationTimings | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      mode?: unknown;
      durationMs?: unknown;
      cues?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cues)) {
      return null;
    }
    const mode: NarrationTimingMode =
      parsed.mode === "exact" || parsed.mode === "sentence-aligned" || parsed.mode === "estimated"
        ? parsed.mode
        : "sentence-aligned";
    const cues: WordTimingCue[] = [];
    for (const item of parsed.cues) {
      if (!item || typeof item !== "object") return null;
      const obj = item as { i?: unknown; s?: unknown; e?: unknown };
      if (
        typeof obj.i !== "number" ||
        !Number.isFinite(obj.i) ||
        typeof obj.s !== "number" ||
        !Number.isFinite(obj.s) ||
        typeof obj.e !== "number" ||
        !Number.isFinite(obj.e) ||
        obj.i < 0 ||
        obj.s < 0 ||
        obj.e < obj.s
      ) {
        return null;
      }
      cues.push({ i: Math.floor(obj.i), s: Math.floor(obj.s), e: Math.floor(obj.e) });
    }
    if (cues.length === 0) return null;
    cues.sort((a, b) => a.s - b.s || a.i - b.i);
    const durationMs =
      typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) && parsed.durationMs > 0
        ? Math.round(parsed.durationMs)
        : cues[cues.length - 1].e;
    return { mode, durationMs, cues };
  } catch {
    return null;
  }
}

export function buildEstimatedWordTimings(words: string[], durationMs: number): NarrationTimings | null {
  if (!Array.isArray(words) || words.length === 0 || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  const totalMs = Math.max(100, Math.round(durationMs));
  const weights = words.map((w) => {
    const alnum = w.replace(/[^a-zA-Z0-9]/g, "").length;
    const bonus = /[.!?]$/.test(w) ? 2.0 : /[,;:]$/.test(w) ? 1.2 : 0.0;
    return Math.max(1.5, alnum + bonus);
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const cues: WordTimingCue[] = [];
  let cursor = 0;
  for (let i = 0; i < words.length; i += 1) {
    const s = Math.round(cursor);
    cursor += (weights[i] / totalWeight) * totalMs;
    const e = i === words.length - 1 ? totalMs : Math.max(s + 1, Math.round(cursor));
    cues.push({ i, s, e });
  }
  return { mode: "estimated", durationMs: totalMs, cues };
}

export function resolveWordIndexAtTimeMs(cues: WordTimingCue[], timeMs: number): number | null {
  if (!Array.isArray(cues) || cues.length === 0 || !Number.isFinite(timeMs) || timeMs < 0) {
    return null;
  }
  const t = Math.floor(timeMs);
  for (let idx = 0; idx < cues.length; idx += 1) {
    const cue = cues[idx];
    if (t >= cue.s && t < cue.e) {
      return cue.i;
    }
    if (t < cue.s) {
      return idx > 0 ? cues[idx - 1].i : cue.i;
    }
  }
  const last = cues[cues.length - 1];
  return t <= last.e + 250 ? last.i : null;
}
