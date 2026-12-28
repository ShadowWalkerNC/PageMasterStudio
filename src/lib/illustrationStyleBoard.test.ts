import { describe, expect, it } from "vitest";
import {
  AGE_STYLE_BOARD_PRESETS,
  appendSceneColorBeat,
  CHARACTER_SHEET_MAX_CHARS,
  composeArtDirectionSheet,
  EMOTIONAL_COLOR_BEATS,
  parseArtDirectionSheet,
  presetForAgeBand,
  SCENE_PROMPT_MAX_CHARS,
} from "./illustrationStyleBoard";

describe("illustrationStyleBoard", () => {
  it("defines the exact 5-age original style board presets", () => {
    expect(AGE_STYLE_BOARD_PRESETS.map((p) => p.id)).toEqual([
      "4-6",
      "7-9",
      "10-13",
      "14-18",
      "Adult",
    ]);
    expect(AGE_STYLE_BOARD_PRESETS[0].title).toBe("Warm Clear Bold Silhouettes");
    expect(AGE_STYLE_BOARD_PRESETS[1].title).toBe("Earth-Tone Emotion");
    expect(AGE_STYLE_BOARD_PRESETS[2].title).toBe("Layered Depth");
    expect(AGE_STYLE_BOARD_PRESETS[3].title).toBe("Subtle Tension");
    expect(AGE_STYLE_BOARD_PRESETS[4].title).toBe("Natural Adult Realism");
    for (const p of AGE_STYLE_BOARD_PRESETS) {
      expect(p.swatches).toHaveLength(4);
      expect(composeArtDirectionSheet({ stylePresetId: p.id }).length).toBeLessThanOrEqual(
        CHARACTER_SHEET_MAX_CHARS,
      );
    }
  });

  it("maps canonical and legacy age bands without silent remapping errors", () => {
    expect(presetForAgeBand("0-3").id).toBe("4-6");
    expect(presetForAgeBand("4-7").id).toBe("4-6");
    expect(presetForAgeBand("7\u20139").id).toBe("7-9");
    expect(presetForAgeBand("8-12").id).toBe("7-9");
    expect(presetForAgeBand("10\u201313").id).toBe("10-13");
    expect(presetForAgeBand("YA").id).toBe("14-18");
    expect(presetForAgeBand("14-18").id).toBe("14-18");
    expect(presetForAgeBand("Adult").id).toBe("Adult");
    expect(presetForAgeBand("College").id).toBe("Adult");
  });

  it("round-trips structured character, scenery, and color script notes within 1000 chars", () => {
    const composed = composeArtDirectionSheet({
      stylePresetId: "10-13",
      characters: "Sam: worn blue coat, satchel, boots.",
      scenery: "Cedar harbor dock at low tide, brass lamp posts.",
      colorScript: "Opening cool mist -> midpoint lantern gold -> ending sunlit harbor.",
      extraNotes: "Keep hands and faces consistent across spreads.",
    });
    expect(composed.length).toBeLessThanOrEqual(CHARACTER_SHEET_MAX_CHARS);
    const parsed = parseArtDirectionSheet(composed);
    expect(parsed.stylePresetId).toBe("10-13");
    expect(parsed.characters).toBe("Sam: worn blue coat, satchel, boots.");
    expect(parsed.scenery).toBe("Cedar harbor dock at low tide, brass lamp posts.");
    expect(parsed.colorScript).toContain("lantern gold");
    expect(parsed.freeform).toBe("Keep hands and faces consistent across spreads.");
  });

  it("preserves freeform existing character sheets gracefully", () => {
    const parsed = parseArtDirectionSheet("Legacy freeform notes about palette and wardrobe.");
    expect(parsed.stylePresetId).toBeNull();
    expect(parsed.freeform).toBe("Legacy freeform notes about palette and wardrobe.");
  });

  it("replaces previous Mood/Color beat and enforces SCENE_PROMPT_MAX_CHARS", () => {
    const first = appendSceneColorBeat("Character stands by the window.", EMOTIONAL_COLOR_BEATS[0]);
    expect(first).toContain("Character stands by the window.");
    expect(first).toContain(`Mood/Color: ${EMOTIONAL_COLOR_BEATS[0]}`);
    const updated = appendSceneColorBeat(first, EMOTIONAL_COLOR_BEATS[2]);
    expect(updated).not.toContain(EMOTIONAL_COLOR_BEATS[0]);
    expect(updated).toContain(`Mood/Color: ${EMOTIONAL_COLOR_BEATS[2]}`);

    const capped = appendSceneColorBeat("A".repeat(1200), EMOTIONAL_COLOR_BEATS[4]);
    expect(capped.length).toBeLessThanOrEqual(SCENE_PROMPT_MAX_CHARS);
    expect(capped).toContain(`Mood/Color: ${EMOTIONAL_COLOR_BEATS[4]}`);
  });
});
