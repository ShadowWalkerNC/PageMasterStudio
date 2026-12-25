/**
 * PageMaster Studio Multi-Device PWA Reader (zero framework, zero innerHTML with untrusted text).
 * Features: LAN PIN unlock, bookshelf grid, touch-swipe & keyboard page turns,
 * real-time Follow-Along word highlighting synced to Kokoro timings (or estimated fallback),
 * tap-a-word seek, playback speed, auto-turn pages, Light/Sepia/Dark themes, and Save Offline.
 */
const mainEl = document.getElementById("main");
const topbarActions = document.getElementById("topbar-actions");

const state = {
  view: "shelf",
  status: null,
  books: [],
  activeBook: null,
  pageIndex: 0,
  theme: loadTheme(),
  followAlong: true,
  autoTurn: false,
  speed: 1.0,
  rafId: 0,
  pendingAutoPlay: false,
  audioEl: null,
  wordNodes: new Map(),
  activeWordIdx: null,
  currentCues: null,
  currentTimingMode: null,
  touchStartX: null,
  touchStartY: null,
  offlineStatus: "",
};

function loadTheme() {
  try {
    const t = localStorage.getItem("pm.pwa.theme");
    if (t === "sepia" || t === "dark" || t === "light") return t;
  } catch {}
  return "light";
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("pm.pwa.theme", theme);
  } catch {}
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function ageLabel(band) {
  return /^[0-9]/.test(band) ? `Ages ${band}` : band;
}

function trimAspect(trim) {
  if (trim === "portrait-8.5x11") return "8.5 / 11";
  if (trim === "trade-6x9") return "6 / 9";
  return "1 / 1";
}

function parseStoryBlocks(raw) {
  const blocks = [];
  for (const chunk of String(raw || "").split(/\r?\n\s*\r?\n/)) {
    const t = chunk.trim();
    if (!t) continue;
    if (t.startsWith("# ")) {
      blocks.push({ kind: "heading", text: t.slice(2).trim() });
    } else {
      blocks.push({ kind: "para", text: t });
    }
  }
  return blocks;
}

function parseInlineRuns(text) {
  const runs = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) runs.push({ kind: "plain", text: text.slice(last, m.index) });
    const tok = m[0];
    if (tok.startsWith("**")) runs.push({ kind: "bold", text: tok.slice(2, -2) });
    else runs.push({ kind: "italic", text: tok.slice(1, -1) });
    last = re.lastIndex;
  }
  if (last < text.length) runs.push({ kind: "plain", text: text.slice(last) });
  return runs;
}

function buildEstimatedCues(words, durationMs) {
  if (!words.length || !(durationMs > 0)) return null;
  const weights = words.map((w) => {
    const n = w.replace(/[^a-zA-Z0-9]/g, "").length;
    const bonus = /[.!?]$/.test(w) ? 2.0 : /[,;:]$/.test(w) ? 1.2 : 0;
    return Math.max(1.5, n + bonus);
  });
  const total = weights.reduce((a, b) => a + b, 0);
  let cursor = 0;
  return words.map((_, i) => {
    const s = Math.round(cursor);
    cursor += (weights[i] / total) * durationMs;
    const e = i === words.length - 1 ? Math.round(durationMs) : Math.max(s + 1, Math.round(cursor));
    return { i, s, e };
  });
}

function resolveWordAtMs(cues, ms) {
  if (!cues || !cues.length || !Number.isFinite(ms) || ms < 0) return null;
  for (let idx = 0; idx < cues.length; idx += 1) {
    const c = cues[idx];
    if (ms >= c.s && ms < c.e) return c.i;
    if (ms < c.s) return idx > 0 ? cues[idx - 1].i : c.i;
  }
  const last = cues[cues.length - 1];
  return ms <= last.e + 250 ? last.i : null;
}

function setActiveWord(idx) {
  if (state.activeWordIdx === idx) return;
  if (state.activeWordIdx !== null) {
    const prev = state.wordNodes.get(state.activeWordIdx);
    if (prev) prev.classList.remove("is-active");
  }
  state.activeWordIdx = idx;
  if (idx !== null) {
    const next = state.wordNodes.get(idx);
    if (next) next.classList.add("is-active");
  }
}

function stopSyncLoop() {
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
}

function syncFromAudio() {
  const audio = state.audioEl;
  if (!state.followAlong || !audio || !state.currentCues) return;
  setActiveWord(resolveWordAtMs(state.currentCues, audio.currentTime * 1000));
}

function startSyncLoop() {
  stopSyncLoop();
  const step = () => {
    const audio = state.audioEl;
    if (!audio || audio.paused || audio.ended || !state.followAlong) {
      stopSyncLoop();
      return;
    }
    syncFromAudio();
    state.rafId = requestAnimationFrame(step);
  };
  state.rafId = requestAnimationFrame(step);
}

function renderTopbar() {
  clear(topbarActions);
  const nextTheme = state.theme === "light" ? "sepia" : state.theme === "sepia" ? "dark" : "light";
  topbarActions.appendChild(
    el("button", {
      class: "btn",
      type: "button",
      text: `Theme: ${state.theme[0].toUpperCase()}${state.theme.slice(1)}`,
      onclick: () => {
        applyTheme(nextTheme);
        renderTopbar();
      },
    }),
  );
  if (state.view === "reader") {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text: "← Bookshelf",
        onclick: () => {
          stopSyncLoop();
          if (state.audioEl) state.audioEl.pause();
          state.view = "shelf";
          state.activeBook = null;
          state.offlineStatus = "";
          render();
        },
      }),
    );
  }
}

function renderPinPrompt(errorMsg = "") {
  clear(mainEl);
  const input = el("input", {
    type: "password",
    inputmode: "numeric",
    maxlength: "12",
    autocomplete: "off",
    "aria-label": "Family shelf PIN",
    placeholder: "Enter PIN",
  });
  const form = el(
    "form",
    {
      class: "pin-card",
      onsubmit: async (e) => {
        e.preventDefault();
        const res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: input.value.trim() }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          renderPinPrompt(data.error || "Incorrect PIN.");
          return;
        }
        await loadBooksAndRender();
      },
    },
    [
      el("h2", { text: "Family Shelf Locked" }),
      el("p", { class: "meta", text: "Enter the PIN shown in the PageMaster web server terminal." }),
      input,
      errorMsg ? el("p", { class: "error", role: "alert", text: errorMsg }) : null,
      el("button", { class: "btn btn-primary", type: "submit", text: "Unlock Bookshelf" }),
    ],
  );
  mainEl.appendChild(form);
  input.focus();
}

function renderShelf() {
  clear(mainEl);
  const bar = el("div", { class: "shelf-bar" }, [
    el("div", {}, [
      el("h2", { style: "margin:0", text: "Bookshelf" }),
      el("p", {
        class: "meta",
        style: "margin:0.15rem 0 0",
        text: `${state.books.length} ${state.books.length === 1 ? "book" : "books"} available`,
      }),
    ]),
  ]);
  if (state.status?.allowUpload) {
    const fileInput = el("input", {
      type: "file",
      accept: ".pagemaster",
      hidden: true,
      onchange: async () => {
        const f = fileInput.files?.[0];
        if (!f) return;
        const res = await fetch("/api/upload", { method: "POST", body: await f.arrayBuffer() });
        if (res.ok) await loadBooksAndRender();
        else alert((await res.json().catch(() => ({}))).error || "Upload failed.");
      },
    });
    bar.appendChild(
      el("div", {}, [
        fileInput,
        el("button", {
          class: "btn btn-primary",
          type: "button",
          text: "+ Upload .pagemaster",
          onclick: () => fileInput.click(),
        }),
      ]),
    );
  }
  mainEl.appendChild(bar);

  if (state.books.length === 0) {
    mainEl.appendChild(
      el("p", {
        class: "status-msg",
        text: "No .pagemaster books found in the server library folder yet.",
      }),
    );
    return;
  }

  const grid = el("ul", { class: "shelf-grid" });
  for (const b of state.books) {
    const coverBox = el("div", {
      class: "cover-box",
      style: `--cover-color:${b.cover_color || "#8c3f1d"};--trim-aspect:${trimAspect(b.trim)}`,
    });
    if (b.cover_url) {
      coverBox.appendChild(el("img", { src: b.cover_url, alt: b.cover_alt || `${b.title} cover` }));
    } else {
      coverBox.appendChild(el("strong", { text: b.title }));
    }
    const card = el("li", {}, [
      el("article", { class: "book-card" }, [
        coverBox,
        el("h3", { style: "margin:0;font-size:1.05rem", text: b.title }),
        el("p", { class: "meta", style: "margin:0", text: `by ${b.author}` }),
        el("div", { style: "display:flex;flex-wrap:wrap;gap:0.35rem" }, [
          el("span", { class: "badge", text: ageLabel(b.age_band) }),
          el("span", { class: "badge", text: `${b.page_count} pages` }),
          b.has_audio ? el("span", { class: "badge", text: "Audio" }) : null,
        ]),
        el("button", {
          class: "btn btn-primary",
          type: "button",
          style: "margin-top:auto",
          text: "Read Book",
          onclick: () => openBook(b.slug),
        }),
      ]),
    ]);
    grid.appendChild(card);
  }
  mainEl.appendChild(grid);
}

function buildReaderSlides(data) {
  const slides = [{ kind: "cover" }];
  if (data.book.dedication?.trim()) slides.push({ kind: "dedication", text: data.book.dedication });
  for (const p of data.pages) slides.push({ kind: "page", page: p });
  if (data.book.credits?.trim()) slides.push({ kind: "credits", text: data.book.credits });
  return slides;
}

async function saveBookOffline(data) {
  if (!("caches" in window)) {
    state.offlineStatus = "Offline caching is unavailable in this browser.";
    renderReader();
    return;
  }
  try {
    const cacheName = `pagemaster-book-${data.slug}`;
    const cache = await caches.open(cacheName);
    const urls = [`/api/books/${encodeURIComponent(data.slug)}`];
    if (data.book.cover_url) urls.push(data.book.cover_url);
    for (const p of data.pages) {
      if (p.image_url) urls.push(p.image_url);
      if (p.audio_url) urls.push(p.audio_url);
    }
    await cache.addAll(urls);
    state.offlineStatus = `Saved offline (${urls.length} files).`;
  } catch {
    state.offlineStatus = "Could not cache book offline.";
  }
  renderReader();
}

function renderReader() {
  stopSyncLoop();
  state.wordNodes = new Map();
  state.activeWordIdx = null;
  state.currentCues = null;
  state.currentTimingMode = null;
  state.audioEl = null;

  clear(mainEl);
  const data = state.activeBook;
  const slides = buildReaderSlides(data);
  state.pageIndex = Math.max(0, Math.min(slides.length - 1, state.pageIndex));
  const slide = slides[state.pageIndex];

  const toolbar = el("div", { class: "reader-toolbar" }, [
    el("button", {
      class: "btn",
      type: "button",
      text: "← Prev",
      disabled: state.pageIndex === 0,
      onclick: () => turnPage(-1),
    }),
    el("span", {
      class: "meta",
      role: "status",
      text: `${slide.kind === "cover" ? "Cover" : slide.kind === "page" ? `Page ${slide.page.position} of ${data.pages.length}` : slide.kind[0].toUpperCase() + slide.kind.slice(1)} (${state.pageIndex + 1}/${slides.length})`,
    }),
    el("div", { style: "display:flex;gap:0.4rem;flex-wrap:wrap" }, [
      el("button", {
        class: "btn",
        type: "button",
        text: "Save Offline",
        onclick: () => saveBookOffline(data),
      }),
      el("button", {
        class: "btn btn-primary",
        type: "button",
        text: "Next →",
        disabled: state.pageIndex >= slides.length - 1,
        onclick: () => turnPage(1),
      }),
    ]),
  ]);
  mainEl.appendChild(toolbar);

  if (state.offlineStatus) {
    mainEl.appendChild(el("p", { class: "status-msg", role: "status", text: state.offlineStatus }));
  }

  const stage = el("section", {
    class: "reader-stage",
    ontouchstart: (e) => {
      const t = e.touches?.[0];
      if (t) {
        state.touchStartX = t.clientX;
        state.touchStartY = t.clientY;
      }
    },
    ontouchend: (e) => {
      const t = e.changedTouches?.[0];
      if (!t || state.touchStartX === null) return;
      const dx = t.clientX - state.touchStartX;
      const dy = t.clientY - state.touchStartY;
      state.touchStartX = null;
      state.touchStartY = null;
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        turnPage(dx < 0 ? 1 : -1);
      }
    },
  });

  if (slide.kind === "cover") {
    const cover = el("div", {
      class: "reader-cover",
      style: `--cover-color:${data.book.cover_color || "#8c3f1d"}`,
    });
    if (data.book.cover_url) {
      cover.appendChild(el("img", { src: data.book.cover_url, alt: data.book.cover_alt || `${data.book.title} cover` }));
    }
    cover.appendChild(el("h2", { text: data.book.title }));
    cover.appendChild(el("p", { text: `by ${data.book.author}` }));
    cover.appendChild(el("p", { text: ageLabel(data.book.age_band) }));
    stage.appendChild(cover);
  } else if (slide.kind === "dedication" || slide.kind === "credits") {
    stage.appendChild(
      el("div", { style: "text-align:center;padding:3rem 1rem" }, [
        slide.kind === "credits" ? el("h2", { text: "Credits" }) : null,
        el("p", {
          style: slide.kind === "dedication" ? "font-style:italic;font-size:1.25rem" : "",
          text: slide.text,
        }),
      ]),
    );
  } else {
    const p = slide.page;
    const layoutClass =
      p.layout === "side-by-side"
        ? "layout-side-by-side"
        : p.layout === "full-bleed"
          ? "layout-full-bleed"
          : p.layout === "text-only"
            ? "layout-text-only"
            : "layout-art-top";
    const wrap = el("div", { class: layoutClass });

    if (p.layout !== "text-only" && p.image_url) {
      const fig = el("figure", { class: "page-art" }, [
        el("img", { src: p.image_url, alt: p.image_alt || "Page illustration" }),
        p.caption ? el("figcaption", { class: "page-caption", text: p.caption }) : null,
      ]);
      wrap.appendChild(fig);
    }

    const textBox = el("div", {
      class: "story-text",
      style: `text-align:${p.text_align || "left"};font-size:${p.font_size === "lg" ? "1.35rem" : p.font_size === "sm" ? "0.95rem" : "1.12rem"}`,
    });
    const allWords = [];
    let wIdx = 0;

    const appendWords = (parent, str) => {
      for (const chunk of str.split(/(\s+)/)) {
        if (!chunk) continue;
        if (/^\s+$/.test(chunk)) {
          parent.appendChild(document.createTextNode(chunk));
        } else {
          const myIdx = wIdx++;
          allWords.push(chunk);
          const span = el("span", {
            class: "story-word",
            text: chunk,
            onclick: () => seekToWord(myIdx),
          });
          state.wordNodes.set(myIdx, span);
          parent.appendChild(span);
        }
      }
    };

    for (const block of parseStoryBlocks(p.text)) {
      const node = el(block.kind === "heading" ? "h2" : "p");
      for (const run of parseInlineRuns(block.text)) {
        if (run.kind === "bold") {
          const s = el("strong");
          appendWords(s, run.text);
          node.appendChild(s);
        } else if (run.kind === "italic") {
          const s = el("em");
          appendWords(s, run.text);
          node.appendChild(s);
        } else {
          appendWords(node, run.text);
        }
      }
      textBox.appendChild(node);
    }
    wrap.appendChild(textBox);
    stage.appendChild(wrap);

    if (p.audio_url) {
      const audio = el("audio", {
        controls: true,
        preload: "metadata",
        src: p.audio_url,
        "aria-label": `Narration for page ${p.position}`,
      });
      audio.playbackRate = state.speed;
      state.audioEl = audio;

      const badge = el("span", { class: "badge", role: "status" });
      const initCues = () => {
        if (p.timings?.cues?.length) {
          state.currentCues = p.timings.cues;
          state.currentTimingMode = p.timings.mode || "sentence-aligned";
          badge.textContent = "Synced";
        } else if (Number.isFinite(audio.duration) && audio.duration > 0) {
          state.currentCues = buildEstimatedCues(allWords, audio.duration * 1000);
          state.currentTimingMode = "estimated";
          badge.textContent = "Estimated sync";
        } else {
          badge.textContent = "Audio ready";
        }
      };
      initCues();
      audio.addEventListener("loadedmetadata", initCues);
      audio.addEventListener("play", () => {
        initCues();
        startSyncLoop();
      });
      audio.addEventListener("timeupdate", syncFromAudio);
      audio.addEventListener("pause", stopSyncLoop);
      audio.addEventListener("ended", () => {
        stopSyncLoop();
        setActiveWord(null);
        if (state.autoTurn && state.pageIndex < slides.length - 1) {
          state.pendingAutoPlay = true;
          turnPage(1);
        }
      });

      const speedSel = el(
        "select",
        {
          "aria-label": "Playback speed",
          onchange: () => {
            state.speed = Number(speedSel.value);
            audio.playbackRate = state.speed;
          },
        },
        [
          el("option", { value: "0.85", text: "0.85×", selected: state.speed === 0.85 }),
          el("option", { value: "1", text: "1.0×", selected: state.speed === 1 }),
          el("option", { value: "1.15", text: "1.15×", selected: state.speed === 1.15 }),
        ],
      );

      mainEl.appendChild(stage);
      mainEl.appendChild(
        el("div", { class: "audio-bar", role: "region", "aria-label": "Read-aloud narration" }, [
          audio,
          el("button", {
            class: "btn",
            type: "button",
            "aria-pressed": String(state.followAlong),
            text: "Follow-along",
            onclick: () => {
              state.followAlong = !state.followAlong;
              if (!state.followAlong) setActiveWord(null);
              renderReader();
            },
          }),
          speedSel,
          badge,
          el("button", {
            class: "btn",
            type: "button",
            "aria-pressed": String(state.autoTurn),
            text: "Auto-turn",
            onclick: () => {
              state.autoTurn = !state.autoTurn;
              renderReader();
            },
          }),
        ]),
      );

      if (state.pendingAutoPlay) {
        state.pendingAutoPlay = false;
        audio.play().catch(() => {});
      }
      return;
    }
  }
  mainEl.appendChild(stage);
}

function seekToWord(wordIdx) {
  const audio = state.audioEl;
  if (!audio || !state.currentCues || !state.followAlong) return;
  const cue = state.currentCues.find((c) => c.i === wordIdx);
  if (!cue) return;
  audio.currentTime = Math.max(0, cue.s / 1000);
  setActiveWord(wordIdx);
  audio.play().catch(() => {});
}

function turnPage(delta) {
  if (!state.activeBook) return;
  const slides = buildReaderSlides(state.activeBook);
  const next = Math.max(0, Math.min(slides.length - 1, state.pageIndex + delta));
  if (next === state.pageIndex) return;
  state.pageIndex = next;
  renderReader();
}

async function openBook(slug) {
  const res = await fetch(`/api/books/${encodeURIComponent(slug)}`);
  if (res.status === 401) {
    renderPinPrompt();
    return;
  }
  const data = await res.json();
  state.activeBook = data;
  state.pageIndex = 0;
  state.offlineStatus = "";
  state.view = "reader";
  render();
}

function render() {
  renderTopbar();
  if (state.view === "reader" && state.activeBook) renderReader();
  else renderShelf();
}

async function loadBooksAndRender() {
  const res = await fetch("/api/books");
  if (res.status === 401) {
    renderPinPrompt();
    return;
  }
  const data = await res.json();
  state.books = data.books || [];
  state.view = "shelf";
  render();
}

document.addEventListener("keydown", (e) => {
  if (state.view !== "reader") return;
  if (e.key === "ArrowLeft") turnPage(-1);
  else if (e.key === "ArrowRight") turnPage(1);
  else if (e.key === "Escape") {
    stopSyncLoop();
    if (state.audioEl) state.audioEl.pause();
    state.view = "shelf";
    state.activeBook = null;
    render();
  }
});

applyTheme(state.theme);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

fetch("/api/status")
  .then((r) => r.json())
  .then((s) => {
    state.status = s;
    renderTopbar();
    if (s.authRequired && !s.authenticated) renderPinPrompt();
    else return loadBooksAndRender();
  })
  .catch(() => {
    clear(mainEl);
    mainEl.appendChild(el("p", { class: "error", role: "alert", text: "Could not reach the local PageMaster server." }));
  });
