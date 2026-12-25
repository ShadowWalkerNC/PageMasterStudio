import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { AGE_BANDS, AGE_BAND_PRESETS } from "../types";

vi.mock("svelte", () =>
  vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"),
);
vi.mock("svelte/internal/init-operations", () =>
  vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"),
);
vi.mock("../api", () => ({
  createBook: vi.fn(),
}));

import NewBookForm from "./NewBookForm.svelte";

const mounted: Array<{ app: ReturnType<typeof mount>; host: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    unmount(item.app);
    item.host.remove();
  }
});

function mountForm() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = mount(NewBookForm, {
    target: host,
    props: { onCreated: vi.fn(), onCancel: vi.fn() },
  });
  flushSync();
  mounted.push({ app, host });
  return host;
}

describe("NewBookForm age-band layout presets", () => {
  it("defines presets for all 9 supported age bands", () => {
    for (const band of AGE_BANDS) {
      expect(AGE_BAND_PRESETS[band]).toBeDefined();
    }
  });

  it("auto-applies trim and page count on age change while preserving manual overrides", () => {
    const host = mountForm();
    const age = host.querySelector("#book-age") as HTMLSelectElement;
    const trim = host.querySelector("#book-trim") as HTMLSelectElement;
    const pages = host.querySelector("#book-pages") as HTMLInputElement;
    const presetHint = host.querySelector("#book-age-preset")!;

    expect(age.value).toBe("4-7");
    expect(trim.value).toBe("square-8x8");
    expect(pages.value).toBe("12");
    expect(presetHint.textContent).toContain("Picture-Led");

    // Untouched fields follow age-band preset.
    age.value = "7-9";
    age.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    expect(trim.value).toBe("trade-6x9");
    expect(pages.value).toBe("16");
    expect(presetHint.textContent).toContain("Middle-Grade");
    expect(presetHint.textContent).toContain("Side-by-Side");

    // Manual trim override must stick across further age-band changes.
    trim.value = "portrait-8.5x11";
    trim.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();

    age.value = "Adult";
    age.dispatchEvent(new Event("change", { bubbles: true }));
    flushSync();
    expect(trim.value).toBe("portrait-8.5x11");
    expect(pages.value).toBe("20");
    expect(presetHint.textContent).toContain("Chapter Book");
    expect(presetHint.textContent).toContain("Text-Only");
  });
});
