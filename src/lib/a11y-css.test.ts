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

  it("keeps general full-bleed art edge-to-edge and Quiet Page uncropped, with accurate covers and heading focus", () => {
    // The general full-bleed style remains available outside the accessible
    // Quiet Page reading view. Anchor the selector to avoid matching its override.
    expect(css).toMatch(
      /^\.reader-layout-full-bleed\.has-art\s+\.reader-art\s*\{[^}]*position:\s*absolute/sm,
    );
    expect(css).toMatch(
      /^\.reader-layout-full-bleed\.has-art\s+\.reader-art img\s*\{[^}]*object-fit:\s*cover/sm,
    );
    // Quiet Page must keep all original art, prose, and captions visible.
    expect(css).toMatch(
      /^\.quiet-sheet\.reader-layout-full-bleed\.has-art\s*\{[^}]*overflow:\s*visible/sm,
    );
    expect(css).toMatch(
      /^\.quiet-sheet\.reader-layout-full-bleed\.has-art\s+\.reader-art\s*\{[^}]*position:\s*static/sm,
    );
    expect(css).toMatch(
      /^\.quiet-sheet\.reader-layout-full-bleed\.has-art\s+\.reader-art img\s*\{[^}]*object-fit:\s*contain/sm,
    );
    expect(css).toMatch(
      /^\.quiet-sheet\.reader-layout-full-bleed\.has-art\s+\.reader-art figcaption\s*\{[^}]*display:\s*block/sm,
    );
    expect(css).toMatch(/\.book-card-cover\s*\{[^}]*aspect-ratio:\s*var\(--trim-aspect/s);
    expect(css).toMatch(/\.cover-preview-card\s*\{[^}]*aspect-ratio:\s*var\(--trim-aspect/s);
    expect(css).toMatch(/h2\[tabindex="-1"\]:focus\s*\{[^}]*outline:\s*none/s);
  });

  it("separates alt text and visible caption fields in art-top without overlapping grid cells", () => {
    expect(css).not.toMatch(/\.builder-spread\.layout-art-top\s+\.alt-field\s*\{[^}]*grid-row:\s*2/s);
    expect(css).toMatch(
      /\.builder-spread\.layout-art-top\s+\.art-meta-fields\s*\{[^}]*grid-column:\s*2;\s*grid-row:\s*2/s,
    );
    expect(css).toMatch(
      /\.art-meta-fields\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(12rem,\s*1fr\)\)/s,
    );
    expect(css).toMatch(/@media\s*\(max-width:\s*40rem\)\s*\{[\s\S]*\.art-meta-fields[\s\S]*grid-template-columns:\s*1fr/);
  });
});

// Compact Builder physically clipped Save when a minimum-size editor exceeded
// its flex allocation. CSS contract (not browser geometry): only editable
// content may shrink and scroll; the action footer is an independent row.
it("reserves the compact builder Save row and bounds only the editor",()=>{
  const compact=css.slice(css.lastIndexOf("@media (max-height:760px)"));
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.editor-body\s*\{[^}]*min-height:\s*0[^}]*overflow:\s*hidden/s);
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.wysiwyg-editor\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s);
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.editor-footer\s*\{[^}]*flex-shrink:\s*0/s);
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.editor-footer \.btn\s*\{[^}]*min-height:\s*32px/s);
});

// Live QA at 1103x651 caught the Side-by-Side artwork toolbar Remove button
// clipping behind the adjacent editor pane when controls exceeded one row.
it("wraps artwork toolbar actions inside their spread pane without clipping", () => {
  expect(css).toMatch(/\.spread-pane\s*\{[^}]*min-width:\s*0/s);
  expect(css).toMatch(/\.pane-header\s*\{[^}]*flex-wrap:\s*wrap[^}]*min-width:\s*0/s);
  expect(css).toMatch(/\.pane-actions\s*\{[^}]*flex-wrap:\s*wrap[^}]*min-width:\s*0[^}]*max-width:\s*100%/s);
  const compact = css.slice(css.lastIndexOf("@media (max-height:760px)"));
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.pane-header\s*\{[^}]*gap:\s*\.25rem \.4rem/s);
  expect(compact).toMatch(/\.is-builder \.builder-tabpanel \.pane-actions\s*\{[^}]*gap:\s*\.25rem/s);
});

it("compacts the library shelf header on short desktop viewports so covers sit above the fold", () => {
  const compact = css.slice(css.lastIndexOf("@media (max-height:760px)"));
  expect(compact).toMatch(/\.is-library \.library-links \.btn\s*\{[^}]*min-height:\s*32px/s);
  expect(compact).toMatch(/\.is-library \.hero-actions \.btn,\s*\.is-library \.shelf-pagination \.btn\s*\{[^}]*min-height:\s*32px/s);
  expect(compact).toMatch(/\.is-library \.studio-hero\s*\{[^}]*flex-wrap:\s*wrap/s);
});

describe("P0 horizontal overflow prevention, cover fidelity, and target sizes", () => {
  const longformSrc = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "components", "LongformReader.svelte"),
    "utf8",
  );

  it("eliminates horizontal multi-column paging in FlatReader and LongformReader", () => {
    expect(css).not.toMatch(/column-width\s*:/);
    expect(longformSrc).not.toMatch(/column-width\s*:/);
    const readerCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "styles", "reader.css"),
      "utf8",
    );
    expect(readerCss).toMatch(
      /\.quiet-sheet\.screen-page\s+\.screen-flow\s*\{[^}]*overflow-y:\s*hidden[^}]*overflow-x:\s*hidden/s,
    );
    expect(css).toMatch(
      /\.quiet-sheet\.screen-page\s+\.quiet-sheet-body\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/s,
    );
    expect(longformSrc).toMatch(
      /\.lf-screen-flow\s*\{[^}]*overflow-y:\s*auto;\s*overflow-x:\s*hidden/s,
    );
    expect(longformSrc).toMatch(
      /\.longform:not\(\.is-landing\)\s+\.lf-toolbar\s+\.btn\s*\{[^}]*min-height:\s*48px/s,
    );
  });

  it("bounds Storyboard grids, art frames, editors, page-strip, 3D canvas, and bundle modals", () => {
    expect(css).toMatch(/\.builder-spread\s*\{[^}]*grid-template-columns:\s*minmax\(0,/s);
    expect(css).toMatch(/\.spread-pane\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.wysiwyg-editor\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.preview-surface\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.page-strip\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.art-frame img\s*\{[^}]*max-width:\s*100%[^}]*max-height:\s*100%[^}]*object-fit:\s*contain/s);
    expect(css).toMatch(/\.shelf3d-stage,\s*\.reader3d-stage\s*\{[^}]*box-sizing:\s*border-box[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.shelf3d-canvas,\s*\.reader3d-canvas\s*\{[^}]*box-sizing:\s*border-box[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.bundle-modal\s*\{[^}]*box-sizing:\s*border-box[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.bundle-thumb\s*\{[^}]*box-sizing:\s*border-box[^}]*max-width:\s*100%[^}]*overflow-x:\s*hidden/s);
  });

  it("keeps cover preview uncropped and shelf search input >= 48px outside compact height", () => {
    expect(css).toMatch(/\.cover-preview-card img\s*\{[^}]*object-fit:\s*contain/s);
    const nonCompact = css.slice(0, css.lastIndexOf("@media (max-height:760px)"));
    expect(nonCompact).toMatch(/\.shelf-search-input\s*\{[^}]*min-height:\s*48px/s);
  });
});

describe("Milestone M1b PageMaster Studio branding, two-page open-book spread, and text wrapping", () => {
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const longformSrc = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "components", "LongformReader.svelte"),
    "utf8",
  );

  it("uses PageMaster Studio branding safely while preserving AppData identifier and crate names", () => {
    const indexHtml = readFileSync(join(rootDir, "index.html"), "utf8");
    const appSvelte = readFileSync(join(rootDir, "src", "App.svelte"), "utf8");
    const tauriConf = readFileSync(join(rootDir, "src-tauri", "tauri.conf.json"), "utf8");
    const cargoToml = readFileSync(join(rootDir, "src-tauri", "Cargo.toml"), "utf8");
    const pkgJson = readFileSync(join(rootDir, "package.json"), "utf8");

    expect(indexHtml).toContain("<title>PageMaster Studio</title>");
    expect(appSvelte).toContain('aria-label="PageMaster Studio home"');
    expect(appSvelte).toContain('<span class="brand-title">PageMaster Studio</span>');
    expect(tauriConf).toContain('"productName": "PageMaster Studio"');
    expect(tauriConf).toContain('"title": "PageMaster Studio"');
    expect(tauriConf).toContain('"identifier": "com.pagemaster.studio"');
    expect(cargoToml).toContain('name = "pagemaster"');
    expect(cargoToml).toContain('name = "pagemaster_lib"');
    expect(cargoToml).toContain("PageMaster Studio");
    expect(pkgJson).toContain("PageMaster Studio");
  });

  it("enforces two-page open-book spread, shape-outside wrapping, and zero horizontal overflow", () => {
    expect(css).toMatch(/\.quiet-open-book\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/s);
    expect(css).toMatch(/\.quiet-open-book\s*\{[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.quiet-companion-sheet\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(
      /\.quiet-sheet\.screen-page\.wrap-art:not\(\.reader-layout-full-bleed\)\s+\.quiet-plate\s*\{[^}]*float:\s*left[^}]*shape-outside:\s*margin-box/s,
    );
    expect(css).toMatch(/\.quiet-sheet-body::after\s*\{[^}]*clear:\s*both/s);
    expect(longformSrc).toMatch(/\.lf-flow-content\s*\{[^}]*max-width:\s*min\(68ch,\s*100%\)[^}]*margin-inline:\s*auto[^}]*overflow-x:\s*hidden/s);
  });
});

describe("Gen 3 modular stylesheets, builder live spread preview, and modal wiring", () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");

  it("wires all 4 modular stylesheets in main.ts after app.css", () => {
    const mainTs = readFileSync(join(srcDir, "main.ts"), "utf8");
    const appIdx = mainTs.indexOf("./app.css");
    const shelfIdx = mainTs.indexOf("./styles/shelf.css");
    const readerIdx = mainTs.indexOf("./styles/reader.css");
    const themesIdx = mainTs.indexOf("./styles/reader-themes.css");
    const animIdx = mainTs.indexOf("./styles/animations.css");

    expect(appIdx).toBeGreaterThanOrEqual(0);
    expect(shelfIdx).toBeGreaterThan(appIdx);
    expect(readerIdx).toBeGreaterThan(appIdx);
    expect(themesIdx).toBeGreaterThan(appIdx);
    expect(animIdx).toBeGreaterThan(appIdx);
  });

  it("enforces builder overflow containment, layout thumbnails, and reader-matched live spread preview", () => {
    const readerThemesCss = readFileSync(
      join(srcDir, "styles", "reader-themes.css"),
      "utf8",
    );
    expect(css).toMatch(/\.builder-workspace\s*\{[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(
      /\.builder-workspace\.has-live-preview\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/s,
    );
    expect(css).toMatch(/\.is-builder \.pane-actions \.btn\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/s);
    expect(css).toMatch(/\.layout-thumb-strip\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/s);
    expect(css).toMatch(/\.spread-live-preview\s*\{[^}]*min-height:\s*0[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(
      /\.spread-preview-sheet\.reader-layout-side-by-side\.has-art\s+\.spread-preview-plate\s*\{[^}]*float:\s*left[^}]*shape-outside:\s*margin-box/s,
    );
    expect(css).toMatch(/\.toast-undo-region\s*\{/);
    expect(readerThemesCss).toContain("--reader-overlay-border:");
    const readerCss = readFileSync(join(srcDir, "styles", "reader.css"), "utf8");
    expect(readerCss).toMatch(/\.quiet-companion-sheet\.is-shared-spread-leaf \.quiet-companion-prose\s*\{[^}]*border:\s*1px solid var\(--reader-overlay-border,/s);
  });

  it("keeps GuidedIntakeModal free of duplicate Close/Cancel header controls and wires App.svelte modals", () => {
    const intake = readFileSync(
      join(srcDir, "lib", "components", "GuidedIntakeModal.svelte"),
      "utf8",
    );
    expect(intake).not.toMatch(/aria-label="Close import dialog"/);

    const appSvelte = readFileSync(join(srcDir, "App.svelte"), "utf8");
    expect(appSvelte).toContain("EpubImportModal");
    expect(appSvelte).toContain("PdfPreflightModal");
    expect(appSvelte).toContain("undoEpubImport");
    expect(appSvelte).toContain("Undo Import");
  });

  it("focuses Storyboard workspaces on narrow and short viewports and always shows a single save row", () => {
    expect(css).toMatch(/\.is-builder \.builder-workspace\[data-edit-view="story"\] \.art-pane,\s*\.is-builder \.builder-workspace\[data-edit-view="art"\] \.text-pane\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/\.is-builder \.builder-tabpanel > \.editor-footer\s*\{[^}]*flex-shrink:\s*0/s);
    expect(css).toMatch(/@media \(max-height: 760px\)\s*\{[^]*?\.is-builder \.builder-workspace\.has-live-preview > \.builder-spread\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/\.is-builder \.builder-workspace \.builder-spread \.art-frame img\s*\{[^}]*object-fit:\s*contain/s);
    expect(css).toMatch(/@media \(max-width: 60rem\)\s*\{[^}]*grid-template-columns:\s*minmax\(0,1fr\)/s);
  });

  it("uses direction-aware page turns with reduced-motion overrides", () => {
    const anim = readFileSync(join(srcDir,"styles","animations.css"),"utf8");
    expect(anim).toMatch(/@media \(prefers-reduced-motion: no-preference\)/);
    expect(anim).toMatch(/data-turn-direction="forward"[^}]*--page-turn-x:\s*8px[^}]*--page-turn-angle:\s*-4deg/s);
    expect(anim).toMatch(/data-turn-direction="backward"[^}]*--page-turn-x:\s*-8px[^}]*--page-turn-angle:\s*4deg/s);
    expect(anim).toMatch(/data-page-turn="a"[^}]*animation:\s*pm-page-turn-a/s);
    expect(anim).toMatch(/data-page-turn="b"[^}]*animation:\s*pm-page-turn-b/s);
    expect(anim).toMatch(/\.reduce-motion \.quiet-open-book,[^}]*animation:\s*none !important/s);
    expect(anim).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.quiet-open-book,[^}]*animation:\s*none !important/s);
  });

  it("uses one opaque theme-aware in-art plaque on both active and companion leaves", () => {
    const reader = readFileSync(join(srcDir, "styles", "reader.css"), "utf8");
    const themes = readFileSync(join(srcDir, "styles", "reader-themes.css"), "utf8");
    expect(reader).toMatch(/\.quiet-sheet\.is-picture-full-bleed \.reader-text-block,\s*\.quiet-sheet\.is-shared-spread-leaf \.reader-text-block,\s*\.quiet-companion-sheet\.is-picture-full-bleed \.quiet-companion-prose,\s*\.quiet-companion-sheet\.is-shared-spread-leaf \.quiet-companion-prose\s*\{[^}]*background:\s*var\(--reader-overlay-bg, #fffdf8\)[^}]*backdrop-filter:\s*none/s);
    expect(themes).not.toMatch(/\.quiet-desk \.quiet-sheet\.reader-layout-full-bleed\.has-art \.reader-text-block\s*\{[^}]*background:\s*transparent/s);
    expect([...themes.matchAll(/--reader-overlay-bg:\s*(#[0-9a-f]{6});/gi)].map(x=>x[1])).toEqual(["#fffdf8","#faf2de","#171b22"]);
    expect(reader).toMatch(/\.quiet-sheet\.is-picture-full-bleed\.is-contain-plate \.reader-text-block,\s*\.quiet-companion-sheet\.is-picture-full-bleed\.is-contain-plate \.quiet-companion-prose\s*\{[^}]*background:\s*transparent !important/s);
  });

  it("enforces full-bleed shared spread backdrop, overlay contrast tokens, and upright bookcase shelves in modular stylesheets", () => {
    const readerCss = readFileSync(join(srcDir, "styles", "reader.css"), "utf8");
    const readerThemesCss = readFileSync(join(srcDir, "styles", "reader-themes.css"), "utf8");
    const shelfCss = readFileSync(join(srcDir, "styles", "shelf.css"), "utf8");

    expect(readerCss).toContain(".spread-shared-backdrop");
    expect(readerCss).toContain(".is-picture-full-bleed");
    expect(readerThemesCss).toContain("--reader-overlay-bg:");
    expect(shelfCss).toContain(".bookcase-shelf-header");
    expect(shelfCss).toMatch(/\.bookcase-frame\s+\.book-spine\s*\{[^}]*aspect-ratio:\s*var\(--trim-aspect/s);
  });

  it("fills front cover art cleanly, enforces full-bleed cover vs explicit Fit contain, and meets touch/primary hit targets", () => {
    const readerCss = readFileSync(join(srcDir, "styles", "reader.css"), "utf8");
    const readerThemesCss = readFileSync(join(srcDir, "styles", "reader-themes.css"), "utf8");

    // Front cover fills cover frame cleanly with bottom scrim for readable metadata.
    expect(readerCss).toMatch(/\.quiet-reader-shell \.reader-cover:has\(\.reader-cover-art\)\s*\{[^}]*padding:\s*0/s);
    expect(readerCss).toMatch(/\.quiet-reader-shell \.reader-cover-art img\s*\{[^}]*width:\s*100%[^}]*height:\s*100%[^}]*object-fit:\s*cover/s);
    expect(readerThemesCss.match(/--reader-cover-scrim:/g)?.length).toBe(3);

    // Explicit full-bleed fills page with zero outer padding and object-fit: cover.
    expect(readerCss).toMatch(
      /\.quiet-sheet\.is-picture-full-bleed:not\(\.is-contain-plate\),[\s\S]*?\.quiet-sheet\.screen-page\.reader-layout-full-bleed\.has-art:not\(\.is-contain-plate\)\s*\{[^}]*padding:\s*0 !important/s,
    );
    expect(readerCss).toMatch(
      /\.quiet-sheet\.screen-page\.reader-layout-full-bleed\.has-art:not\(\.is-contain-plate\) \.reader-art img,[\s\S]*?\.quiet-sheet\.is-picture-full-bleed:not\(\.is-contain-plate\) \.quiet-plate\.is-full-bleed-plate img[\s\S]*?object-fit:\s*cover !important/s,
    );
    expect(readerCss).toMatch(/\.quiet-sheet\.screen-page \.quiet-plate img\.fit-cover\s*\{[^}]*object-fit:\s*cover/s);

    // Explicit Fit strictly preserves object-fit: contain without cropping.
    expect(readerCss).toMatch(
      /\.quiet-sheet\.is-picture-full-bleed\.is-contain-plate \.quiet-plate\.is-full-bleed-plate img,[\s\S]*?\.quiet-sheet\.screen-page \.quiet-plate img\.fit-contain\s*\{[^}]*object-fit:\s*contain !important/s,
    );

    // Hit targets >= 44px touch / 48px primary buttons, visible focus, reduced motion.
    expect(readerCss).toMatch(
      /\.quiet-reader-shell \.reader-topbar \.btn,\s*\.quiet-reader-shell \.reader-bottom-bar \.btn\s*\{[^}]*min-height:\s*44px[^}]*min-width:\s*44px/s,
    );
    expect(readerCss).toMatch(
      /\.quiet-reader-shell \.reader-topbar \.btn-primary,\s*\.quiet-reader-shell \.reader-bottom-bar \.btn-primary\s*\{[^}]*min-height:\s*48px/s,
    );
    // A one-line page range must occupy the same space as a two-line range.
    expect(readerCss).toMatch(/\.reader-nav \.btn\.reader-count\s*\{[^}]*min-height: max\([^}]*2lh/s);
    expect(readerCss).toMatch(/\.reader-edge-turn\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*48px/s);
    expect(readerThemesCss).toMatch(/\.quiet-reader-shell :focus-visible\s*\{[^}]*outline:\s*3px solid/s);
    expect(readerThemesCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it("wires demand-driven rendering into both 3D components without unconditional rAF loops", () => {
    const reader3d = readFileSync(join(srcDir, "lib", "components", "Reader3D.svelte"), "utf8");
    const shelf3d = readFileSync(join(srcDir, "lib", "components", "Shelf3D.svelte"), "utf8");

    for (const src of [reader3d, shelf3d]) {
      expect(src).toContain("createDemandRenderLoop");
      expect(src).toContain("visibilitychange");
      expect(src).toContain("renderLoop.dispose()");
      expect(src).not.toMatch(/rafId\s*=\s*requestAnimationFrame\(animate\)/);
    }
  });
});
