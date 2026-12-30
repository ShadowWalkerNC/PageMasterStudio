/**
 * Pure helpers for select-a-word narration in the quiet reader.
 * Words keep a global page index so a tap can speak from that word
 * to the end of the page with the device voice.
 */
import { parseStoryBlocks, type StoryBlock } from "./richtext";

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

export type NarrationTimingMode = "exact" | "unavailable";

export interface WordTimingCue {
  i: number;
  s: number;
  e: number;
  word?: string;
  sourceStart?: number;
  sourceEnd?: number;
}

export interface NarrationTimings {
  mode: "exact";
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
    if (!parsed || typeof parsed !== "object" || parsed.mode !== "exact" || !Array.isArray(parsed.cues)) {
      return null;
    }
    const durationMs =
      typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) && parsed.durationMs > 0
        ? Math.round(parsed.durationMs)
        : 0;
    if (durationMs <= 0) return null;
    const cues: WordTimingCue[] = [];
    let prevEnd = 0;
    for (const item of parsed.cues) {
      if (!item || typeof item !== "object") return null;
      const obj = item as {
        i?: unknown;
        s?: unknown;
        e?: unknown;
        word?: unknown;
        sourceStart?: unknown;
        sourceEnd?: unknown;
      };
      if (
        typeof obj.i !== "number" ||
        !Number.isFinite(obj.i) ||
        typeof obj.s !== "number" ||
        !Number.isFinite(obj.s) ||
        typeof obj.e !== "number" ||
        !Number.isFinite(obj.e) ||
        obj.i < 0 ||
        obj.s < prevEnd ||
        obj.e <= obj.s ||
        obj.e > durationMs + 2
      ) {
        return null;
      }
      const cue: WordTimingCue = {
        i: Math.floor(obj.i),
        s: Math.floor(obj.s),
        e: Math.floor(obj.e),
      };
      if (typeof obj.sourceStart === "number" && typeof obj.sourceEnd === "number") {
        if (
          !Number.isFinite(obj.sourceStart) ||
          !Number.isFinite(obj.sourceEnd) ||
          obj.sourceStart < 0 ||
          obj.sourceEnd <= obj.sourceStart
        ) {
          return null;
        }
        cue.sourceStart = Math.floor(obj.sourceStart);
        cue.sourceEnd = Math.floor(obj.sourceEnd);
      }
      if (typeof obj.word === "string") {
        cue.word = obj.word;
      }
      cues.push(cue);
      prevEnd = cue.e;
    }
    if (cues.length === 0) return null;
    return { mode: "exact", durationMs, cues };
  } catch {
    return null;
  }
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

// This mode is deliberately separate from exact word synchronization. Source and
// WAV hashes are verified by Rust; the client additionally validates the actual
// displayed full-page text, frame ranges and media duration before showing a phrase.
export interface MeasuredNarrationSegment {
  i: number;
  text: string;
  startSample: number;
  endSample: number;
  sourceStart: number;
  sourceEnd: number;
}
export interface MeasuredNarration {
  mode: "measured-segments";
  sampleRate: 24000;
  durationMs: number;
  segments: MeasuredNarrationSegment[];
}
export function parseMeasuredNarration(raw: string | undefined, pageText: string): MeasuredNarration | null {
  if (!raw || raw.length > 65536) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || value.mode !== "measured-segments" || value.sampleRate !== 24000 ||
        value.timingSource !== "separate local Kokoro phrases concatenated at measured PCM frame boundaries" ||
        !Number.isSafeInteger(value.durationMs) || value.durationMs <= 0 ||
        !Array.isArray(value.segments) || value.segments.length < 2 || value.segments.length > 96) return null;
    const source = parseStoryBlocks(pageText).map(b => b.runs.map(r => r.text).join("").trim()).filter(Boolean).join("\n\n");
    const bytes = new TextEncoder().encode(source);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let lastByte = 0; let lastSample = 0;
    const segments: MeasuredNarrationSegment[] = [];
    for (const c of value.segments) {
      if (!c || c.i !== segments.length || typeof c.text !== "string" || !c.text ||
          ![c.sourceStart,c.sourceEnd,c.startSample,c.endSample].every(Number.isSafeInteger) ||
          c.sourceStart < lastByte || c.sourceEnd <= c.sourceStart || c.sourceEnd > bytes.length ||
          c.startSample !== lastSample || c.endSample <= c.startSample ||
          c.endSample > 7_864_298 ||
          decoder.decode(bytes.slice(lastByte,c.sourceStart)).trim() !== "" ||
          decoder.decode(bytes.slice(c.sourceStart,c.sourceEnd)) !== c.text || c.text.trim() !== c.text) return null;
      segments.push({i:c.i,text:c.text,sourceStart:c.sourceStart,sourceEnd:c.sourceEnd,startSample:c.startSample,endSample:c.endSample});
      lastByte=c.sourceEnd; lastSample=c.endSample;
    }
    if (decoder.decode(bytes.slice(lastByte)).trim() !== "" ||
        Math.abs(value.durationMs - Math.round(lastSample/24)) > 1) return null;
    return {mode:"measured-segments",sampleRate:24000,durationMs:value.durationMs,segments};
  } catch { return null; }
}
export function measuredPhraseAtTime(timings: MeasuredNarration | null, seconds: number, duration: number): string | null {
  if (!timings || !Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(duration) ||
      duration <= 0 || Math.abs(duration * 1000 - timings.durationMs) > 20) return null;
  const frame = Math.floor(seconds * timings.sampleRate);
  return timings.segments.find(s => frame >= s.startSample && frame < s.endSample)?.text ?? null;
}
