import { describe, expect, it } from "vitest";
import {
  clampTypeScale,
  DEFAULT_SETTINGS,
  DESK_THEMES,
  isAudienceMode,
  isDeskTheme,
  isKidsAgeBand,
  kidsBaseScale,
  loadSettings,
  parseSettings,
  READER_SETTINGS_KEY,
  resolveKidsMode,
  saveSettings,
} from "./readerSettings";

describe("readerSettings", () => {
  it("exposes the stable storage key", () => {
    expect(READER_SETTINGS_KEY).toBe("pagemaster.readerSettings.v1");
  });

  it("clamps type scale to 0.9..1.4 in 0.1 steps", () => {
    expect(clampTypeScale(1)).toBe(1);
    expect(clampTypeScale(0.5)).toBe(0.9);
    expect(clampTypeScale(2)).toBe(1.4);
    expect(clampTypeScale(1.05)).toBe(1.1);
    expect(clampTypeScale(Number.NaN)).toBe(DEFAULT_SETTINGS.typeScale);
  });

  it("validates desk themes and exposes Light, Sepia, Dark labels", () => {
    expect(isDeskTheme("paper")).toBe(true);
    expect(isDeskTheme("cream")).toBe(true);
    expect(isDeskTheme("dark")).toBe(true);
    expect(isDeskTheme("midnight")).toBe(false);
    expect(DESK_THEMES).toEqual([
      { id: "paper", label: "Light" },
      { id: "cream", label: "Sepia" },
      { id: "dark", label: "Dark" },
    ]);
  });

  it("parses stored settings, defaults wrapArt to false (opt-in legacy wrap) and audienceMode to auto, persists toggles, and falls back on malformed data", () => {
    expect(parseSettings(JSON.stringify({ typeScale: 1.2, deskTheme: "dark" }))).toEqual({
      typeScale: 1.2,
      deskTheme: "dark",
      wrapArt: false,
      audienceMode: "auto",
    });
    expect(
      parseSettings(
        JSON.stringify({ typeScale: 1.0, deskTheme: "cream", wrapArt: true, audienceMode: "advanced" }),
      ),
    ).toEqual({
      typeScale: 1.0,
      deskTheme: "cream",
      wrapArt: true,
      audienceMode: "advanced",
    });
    expect(parseSettings(JSON.stringify({ wrapArt: "yes", audienceMode: "elder" }))).toEqual({
      ...DEFAULT_SETTINGS,
      wrapArt: false,
      audienceMode: "auto",
    });
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("not json")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings(JSON.stringify({ typeScale: 9, deskTheme: "nope" }))).toEqual({
      typeScale: 1.4,
      deskTheme: "paper",
      wrapArt: false,
      audienceMode: "auto",
    });

    if (typeof localStorage !== "undefined") {
      localStorage.clear();
      saveSettings({ typeScale: 1.1, deskTheme: "dark", wrapArt: true, audienceMode: "kids" });
      expect(loadSettings()).toEqual({
        typeScale: 1.1,
        deskTheme: "dark",
        wrapArt: true,
        audienceMode: "kids",
      });
      saveSettings({
        typeScale: 1.0,
        deskTheme: "cream",
        wrapArt: false,
        audienceMode: "invalid" as unknown as "auto",
      });
      expect(parseSettings(localStorage.getItem(READER_SETTINGS_KEY))).toEqual({
        typeScale: 1.0,
        deskTheme: "cream",
        wrapArt: false,
        audienceMode: "auto",
      });
      localStorage.clear();
    }
  });

  it("validates audienceMode and resolves kids mode across auto, kids, and advanced", () => {
    expect(isAudienceMode("auto")).toBe(true);
    expect(isAudienceMode("kids")).toBe(true);
    expect(isAudienceMode("advanced")).toBe(true);
    expect(isAudienceMode("study")).toBe(false);
    expect(isAudienceMode(null)).toBe(false);

    expect(resolveKidsMode("4-7", "auto")).toBe(true);
    expect(resolveKidsMode("0-3", "auto")).toBe(true);
    expect(resolveKidsMode("7-9", "auto")).toBe(true);
    expect(resolveKidsMode("8-12", "auto")).toBe(false);
    expect(resolveKidsMode("14-18", "auto")).toBe(false);

    expect(resolveKidsMode("14-18", "kids")).toBe(true);
    expect(resolveKidsMode("4-7", "advanced")).toBe(false);
  });

  it("classifies kids vs advanced age bands (including en-dash 7–9) and base reading scales", () => {
    for (const band of ["0-3", "4-6", "4-7", "7-9", "7\u20139"]) {
      expect(isKidsAgeBand(band)).toBe(true);
    }
    expect(kidsBaseScale("7\u20139")).toBe(1.08);
    for (const band of ["8-12", "10-13", "14-18", "Adult", "College"]) {
      expect(isKidsAgeBand(band)).toBe(false);
    }
    expect(kidsBaseScale("0-3")).toBe(1.22);
    expect(kidsBaseScale("4-6")).toBe(1.15);
    expect(kidsBaseScale("4-7")).toBe(1.15);
    expect(kidsBaseScale("7-9")).toBe(1.08);
    expect(kidsBaseScale("10-13")).toBe(1.0);
    expect(kidsBaseScale("Adult")).toBe(1.0);
  });
});
