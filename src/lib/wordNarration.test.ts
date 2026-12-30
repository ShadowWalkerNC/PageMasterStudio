import { describe, expect, it } from "vitest";
import { parseStoryBlocks } from "./richtext";
import {
  buildSpokenWindow,
  collectPageWords,
  countSentences,
  countWords,
  parseNarrationTimings,
  parseMeasuredNarration,
  measuredPhraseAtTime,
  resolveWordIndexAtCharOffset,
  splitRunPreservingSpaces,
  spokenTextFrom,
  tokenizeText,
} from "./wordNarration";

describe("wordNarration", () => {
  it("splits run text into word tokens with a global index", () => {
    expect(tokenizeText("The velvet owl", 0)).toEqual([
      { word: "The", index: 0 },
      { word: "velvet", index: 1 },
      { word: "owl", index: 2 },
    ]);
    expect(tokenizeText("flew home.", 3)).toEqual([
      { word: "flew", index: 3 },
      { word: "home.", index: 4 },
    ]);
  });

  it("preserves spaces for rendering without losing the index", () => {
    const parts = splitRunPreservingSpaces("Hi  there", 5);
    expect(parts).toEqual([
      { kind: "word", word: "Hi", index: 5 },
      { kind: "space", text: "  " },
      { kind: "word", word: "there", index: 6 },
    ]);
  });

  it("collects page words in reading order and speaks from an index", () => {
    const blocks = parseStoryBlocks("# Night Sky\nThe **velvet** owl *flew*.");
    const words = collectPageWords(blocks);
    expect(words).toEqual(["Night", "Sky", "The", "velvet", "owl", "flew", "."]);
    expect(spokenTextFrom(words, 2)).toBe("The velvet owl flew .");
    expect(spokenTextFrom(words, 0)).toBe("Night Sky The velvet owl flew .");
    expect(spokenTextFrom(words, 99)).toBe("");
    expect(spokenTextFrom([], 0)).toBe("");
  });

  it("counts words and sentences for reading help", () => {
    expect(countWords("Two friends by the river.")).toBe(5);
    expect(countSentences("One. Two! Three?")).toBe(3);
    expect(countSentences("No ending mark")).toBe(1);
    expect(countSentences("   ")).toBe(0);
  });

  it("builds spoken window attaching closing punctuation and maps charIndex to global word index", () => {
    const blocks = parseStoryBlocks("The tiny lantern *glowed* by the mossy bridge.");
    const words = collectPageWords(blocks);
    // Notice split punctuation token "." after *glowed* or at sentence end.
    const win = buildSpokenWindow(words, 0);
    expect(win.text).toBe("The tiny lantern glowed by the mossy bridge.");
    expect(resolveWordIndexAtCharOffset(win, 0)).toBe(0); // "The"
    expect(resolveWordIndexAtCharOffset(win, 9)).toBe(2); // "lantern"
    expect(resolveWordIndexAtCharOffset(win, win.text.indexOf("glowed"))).toBe(3);

    const mid = buildSpokenWindow(words, 3);
    expect(mid.text).toBe("glowed by the mossy bridge.");
    expect(resolveWordIndexAtCharOffset(mid, 0)).toBe(3); // global index 3
    expect(resolveWordIndexAtCharOffset(mid, mid.text.indexOf("mossy"))).toBe(6);
    expect(resolveWordIndexAtCharOffset(mid, 999)).toBeNull();
  });

  it("parseNarrationTimings accepts only valid exact timings and rejects guessed or unavailable payloads", () => {
    const valid = JSON.stringify({
      version: 1,
      mode: "exact",
      durationMs: 1000,
      cues: [
        { i: 0, word: "Red", sourceStart: 0, sourceEnd: 3, s: 100, e: 400 },
        { i: 1, word: "fish", sourceStart: 4, sourceEnd: 8, s: 450, e: 950 },
      ],
    });
    expect(parseNarrationTimings(valid)?.mode).toBe("exact");
    expect(parseNarrationTimings(valid)?.cues).toHaveLength(2);

    for (const mode of ["estimated", "sentence-aligned", "unavailable", "kokoro"]) {
      expect(
        parseNarrationTimings(
          JSON.stringify({ mode, durationMs: 1000, cues: [{ i: 0, s: 0, e: 200 }] }),
        ),
      ).toBeNull();
    }
    // Non-monotonic or out-of-bounds rejected
    expect(
      parseNarrationTimings(
        JSON.stringify({
          mode: "exact",
          durationMs: 500,
          cues: [
            { i: 0, s: 100, e: 300 },
            { i: 1, s: 250, e: 450 },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parseNarrationTimings(
        JSON.stringify({
          mode: "exact",
          durationMs: 400,
          cues: [{ i: 0, s: 100, e: 900 }],
        }),
      ),
    ).toBeNull();
  });
});

describe("measured PCM phrase follow-along", () => {
  const fixture = {version:1,mode:"measured-segments",sampleRate:24000,durationMs:300,
    timingSource:"separate local Kokoro phrases concatenated at measured PCM frame boundaries",
    segments:[
      {i:0,text:"Café.",sourceStart:0,sourceEnd:6,startSample:0,endSample:2400},
      {i:1,text:"Moon!",sourceStart:8,sourceEnd:13,startSample:2400,endSample:7200},
    ]};
  it("uses actual contiguous frame ranges; never maps them to individual words",()=>{
    const t=parseMeasuredNarration(JSON.stringify(fixture),"**Café.**\n\nMoon!")!;
    expect(t.mode).toBe("measured-segments");
    expect(measuredPhraseAtTime(t,0.099,0.3)).toBe("Café.");
    expect(measuredPhraseAtTime(t,0.1,0.3)).toBe("Moon!");
    expect(measuredPhraseAtTime(t,0.3,0.3)).toBeNull();
    expect(measuredPhraseAtTime(t,0.1,0.8)).toBeNull();
    expect(parseNarrationTimings(JSON.stringify(fixture))).toBeNull();
  });
  it("rejects changed source, false timing source, noncontiguous samples, or incomplete coverage",()=>{
    expect(parseMeasuredNarration(JSON.stringify(fixture),"Coffee.\n\nMoon!")).toBeNull();
    for (const mutation of [
      {...fixture, timingSource:"estimated"},
      {...fixture, durationMs:900},
      {...fixture,segments:[fixture.segments[0], {...fixture.segments[1], startSample:2500}]},
      {...fixture,segments:[fixture.segments[0], {...fixture.segments[1], sourceStart:9}]},
    ]) expect(parseMeasuredNarration(JSON.stringify(mutation),"Café.\n\nMoon!")).toBeNull();
  });
});
