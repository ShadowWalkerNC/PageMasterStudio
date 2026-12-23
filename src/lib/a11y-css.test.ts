// @vitest-environment node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// PR1 accessibility contract, enforced against the shipped stylesheet:
// 18px body text, 48px primary actions, visible focus.
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "app.css"),
  "utf8",
);

describe("accessibility stylesheet contract", () => {
  it("sets 18px body text", () => {
    expect(css).toMatch(/html\s*\{[^}]*font-size:\s*18px/s);
    expect(css).toMatch(/body\s*\{[^}]*font-size:\s*1rem/s);
  });

  it("gives primary actions a 48px minimum", () => {
    expect(css).toMatch(/\.btn\s*\{[^}]*min-height:\s*48px/s);
    expect(css).toMatch(/\.field input,\s*\.field select\s*\{[^}]*min-height:\s*48px/s);
  });

  it("shows a visible focus indicator", () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*3px solid/s);
    expect(css).toMatch(/\.skip-link/);
  });

  it("reflows narrow viewports (200% zoom)", () => {
    expect(css).toMatch(/@media\s*\(max-width:\s*40rem\)/);
    expect(css).toMatch(/repeat\(auto-fill,\s*minmax\(16rem,\s*1fr\)\)/);
  });
});

// Must-fix slice 1 stylesheet contract: reachable reader controls, flat cover
// uses the book cover color, 3D hint never blocks page turns.
describe("must-fix slice 1 stylesheet contract", () => {
  it("sticks the reader control bar to the viewport top", () => {
    expect(css).toMatch(/\.reader-nav\s*\{[^}]*position:\s*sticky/s);
    expect(css).toMatch(/\.reader-nav\s*\{[^}]*top:\s*0\.5rem/s);
  });

  it("paints the flat cover with the book cover color", () => {
    expect(css).toMatch(/\.reader-cover\s*\{[^}]*background:\s*var\(--cover-color/s);
    expect(css).toMatch(/\.reader-cover-title\s*\{[^}]*color:\s*#fffdf8/s);
  });

  it("floats the 3D page-turn hint without intercepting input", () => {
    expect(css).toMatch(/\.reader3d-hint\s*\{[^}]*pointer-events:\s*none/s);
  });
});
