/**
 * PageMaster Studio Multi-Device PWA Reader (zero framework, zero innerHTML with untrusted text).
 * Features: LAN/Railway PIN unlock, bookshelf search & pagination, series management (upload/replace/delete),
 * touch-swipe & keyboard page turns, real-time Follow-Along word highlighting synced to Kokoro timings
 * (or estimated fallback), tap-a-word seek, playback speed, auto-turn pages, Light/Sepia/Dark themes, and Save Offline.
 */
const mainEl = typeof document !== "undefined" ? document.getElementById("main") : null;
const topbarActions = typeof document !== "undefined" ? document.getElementById("topbar-actions") : null;

const state = {
  view: "shelf",
  status: null,
  books: [],
  activeBook: null,
  releaseInfo: null,
  releaseError: "",
  pageIndex: 0,
  searchQuery: "",
  shelfPage: 1,
  confirmDeleteSlug: null,
  shelfError: "",
  shelfNotice: "",
  busySlug: null,
  theme: loadTheme(),
  followAlong: true,
  autoTurn: false,
  speed: 1.0,
  rafId: 0,
  pendingAutoPlay: false,
  pendingSeek: null,
  activeAudioSlideIdx: null,
  audioEl: null,
  wordNodesBySlide: new Map(),
  wordsBySlide: new Map(),
  activeWordKey: null,
  currentCues: null,
  currentTimingMode: null,
  touchStartX: null,
  touchStartY: null,
  offlineStatus: "",
};

function loadTheme() {
  try {
    if (typeof localStorage === "undefined") return "light";
    const t = localStorage.getItem("pm.pwa.theme");
    if (t === "sepia" || t === "dark" || t === "light") return t;
  } catch {}
  return "light";
}

function applyTheme(theme) {
  state.theme = theme;
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("pm.pwa.theme", theme);
    }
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

export function parseStoryBlocks(raw) {
  const blocks = [];
  for (const rawLine of String(raw || "").split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed.trim()) continue;
    if (trimmed.startsWith("# ")) {
      const content = trimmed.slice(2).trim();
      if (content) {
        blocks.push({ kind: "heading", text: content });
      }
    } else {
      blocks.push({ kind: "para", text: trimmed });
    }
  }
  return blocks;
}

export function parseInlineRuns(text) {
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

function setActiveWord(idx, slideIdx = state.activeAudioSlideIdx) {
  const nextKey = idx === null || slideIdx === null || slideIdx === undefined ? null : `${slideIdx}:${idx}`;
  if (state.activeWordKey === nextKey) return;
  if (state.activeWordKey !== null) {
    const [prevSlideStr, prevIdxStr] = state.activeWordKey.split(":");
    const prev = state.wordNodesBySlide.get(Number(prevSlideStr))?.get(Number(prevIdxStr));
    if (prev) prev.classList.remove("is-active");
  }
  state.activeWordKey = nextKey;
  if (nextKey !== null) {
    const next = state.wordNodesBySlide.get(slideIdx)?.get(idx);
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
  if (!state.followAlong || !audio || !state.currentCues || state.activeAudioSlideIdx === null) return;
  setActiveWord(resolveWordAtMs(state.currentCues, audio.currentTime * 1000), state.activeAudioSlideIdx);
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

async function evictBookCache(slug) {
  try {
    if (typeof caches !== "undefined") {
      await caches.delete(`pagemaster-book-${slug}`);
    }
    if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "EVICT_BOOK", slug });
    }
  } catch {}
}

export async function purgeAllBookCaches() {
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith("pagemaster-book-")).map((k) => caches.delete(k)),
      );
    }
    if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "PURGE_BOOK_CACHES" });
    }
  } catch {}
}

export function canSaveBookOffline(status) {
  return Boolean(status && !status.authRequired);
}

export function hasSharedSpreadIllustration(leftSlide, rightSlide) {
  if (!leftSlide || !rightSlide) return false;
  if (leftSlide.kind !== "page" || rightSlide.kind !== "page") return false;
  const lp = leftSlide.page;
  const rp = rightSlide.page;
  if (!lp || !rp) return false;
  if (lp.layout === "text-only" || rp.layout === "text-only") return false;
  const sameImage = Boolean(lp.image && rp.image && lp.image === rp.image);
  const sameSha = Boolean(lp.image_sha256 && rp.image_sha256 && lp.image_sha256 === rp.image_sha256);
  const sameUrl = Boolean(lp.image_url && rp.image_url && lp.image_url === rp.image_url);
  return sameImage || sameSha || sameUrl;
}

function shelfPageSize() {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(max-width: 40rem)").matches ? 6 : 12;
  }
  return 12;
}

async function logout() {
  stopSyncLoop();
  if (state.audioEl) state.audioEl.pause();
  await fetch("/api/logout", { method: "POST" }).catch(() => {});
  await purgeAllBookCaches();
  if (state.status) state.status.authenticated = false;
  state.books = [];
  state.activeBook = null;
  state.confirmDeleteSlug = null;
  state.shelfError = "";
  state.shelfNotice = "";
  state.offlineStatus = "";
  renderPinPrompt();
}

function renderTopbar() {
  if (!topbarActions) return;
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
  if (state.view === "download") {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text:
          state.status?.authRequired && !state.status?.authenticated
            ? "← Back to Unlock"
            : "← Bookshelf",
        onclick: () => {
          if (typeof history !== "undefined" && history.replaceState) {
            history.replaceState(null, "", window.location.pathname);
          }
          if (state.status?.authRequired && !state.status?.authenticated) {
            renderPinPrompt();
          } else {
            loadBooksAndRender();
          }
        },
      }),
    );
  } else {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text: "Download App",
        onclick: () => openDownloadView(),
      }),
    );
  }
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
  if (state.status?.authRequired && state.view !== "pin" && state.view !== "download") {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text: "Lock / Log out",
        onclick: logout,
      }),
    );
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

function renderDownloadView() {
  state.view = "download";
  renderTopbar();
  clear(mainEl);

  const info = state.releaseInfo;
  const wrap = el("section", { class: "download-card", "aria-labelledby": "download-heading" }, [
    el("h2", { id: "download-heading", text: "Download PageMaster Studio" }),
    el("p", {
      class: "meta",
      text: "Offline-first desktop book creation, library, and reader studio. No account, no cloud sync required, and zero AI-written story prose.",
    }),
  ]);

  if (state.releaseError) {
    wrap.appendChild(el("p", { class: "error", role: "alert", text: state.releaseError }));
  } else if (!info) {
    wrap.appendChild(el("p", { class: "loading-msg", role: "status", text: "Loading release details…" }));
  } else {
    const portable = info.platforms?.windows_x64_portable;
    if (portable?.available) {
      wrap.appendChild(
        el("div", { class: "download-primary" }, [
          el("h3", { text: `Windows x64 Portable · v${info.version}` }),
          el("p", {
            class: "meta",
            text: `${portable.filename} · ${formatBytes(portable.bytes)}`,
          }),
          el("div", { class: "download-actions" }, [
            el("a", {
              class: "btn btn-primary",
              href: portable.url,
              download: portable.filename,
              text: `Download ${portable.filename}`,
            }),
            portable.checksumUrl
              ? el("a", {
                  class: "btn",
                  href: portable.checksumUrl,
                  download: portable.checksumFile || "SHA256SUMS.txt",
                  text: "Download SHA256SUMS.txt",
                })
              : null,
          ]),
          el("p", { class: "meta", style: "margin-top:0.75rem", text: "SHA-256 Checksum:" }),
          el("pre", { class: "checksum-box", tabindex: "0", text: portable.sha256 }),
          el("p", { class: "meta", text: portable.requirements }),
          el("ol", { class: "onboarding-steps" }, [
            el("li", { text: "Download and extract the ZIP to a folder you own (no administrator install needed)." }),
            el("li", { text: "Double-click Launch-PageMaster-Portable.cmd (checks WebView2 Runtime before launching)." }),
            el("li", { text: "Create books locally, import .epub or .pagemaster files, and export whenever you choose." }),
          ]),
        ]),
      );
    } else {
      wrap.appendChild(
        el("div", { class: "alert-banner", role: "status" }, [
          el("span", {
            text:
              portable?.reason || "No portable Windows package is staged on this server instance yet.",
          }),
        ]),
      );
    }

    const platformRows = [
      ["Windows x64 Portable", portable?.available ? `Available (v${info.version})` : "Not staged", portable?.available ? "Ready — zero developer tools required." : (portable?.reason || "Pending package.")],
      ["Windows Installer (MSI / NSIS)", "Pending", info.platforms?.windows_installer?.reason || "Pending toolchain."],
      ["macOS Desktop", "Not yet available", info.platforms?.macos?.reason || "Use the web reader."],
      ["Linux Desktop", "Not yet available", info.platforms?.linux?.reason || "Use the web reader."],
      ["Android / iOS", "Deferred", info.platforms?.mobile?.reason || "Use as a mobile PWA."],
    ];
    wrap.appendChild(el("h3", { style: "margin-top:1.5rem", text: "Platform Availability" }));
    wrap.appendChild(
      el(
        "ul",
        { class: "platform-list" },
        platformRows.map(([name, status, note]) =>
          el("li", { class: "platform-row" }, [
            el("div", {}, [
              el("strong", { text: name }),
              el("p", { class: "meta", style: "margin:0.15rem 0 0", text: note }),
            ]),
            el("span", { class: "badge", text: status }),
          ]),
        ),
      ),
    );

    if (info.honestNotes) {
      wrap.appendChild(
        el("div", { class: "honest-notes" }, [
          el("h3", { text: "Privacy & Current Limits" }),
          el("ul", {}, [
            el("li", { text: info.honestNotes.authModel }),
            el("li", { text: info.honestNotes.dictation }),
          ]),
        ]),
      );
    }
  }

  mainEl.appendChild(wrap);
}

async function openDownloadView() {
  if (typeof history !== "undefined" && history.replaceState) {
    history.replaceState(null, "", "#download");
  }
  stopSyncLoop();
  if (state.audioEl) state.audioEl.pause();
  state.releaseInfo = null;
  state.releaseError = "";
  renderDownloadView();
  try {
    const res = await fetch("/api/release", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.releaseInfo = await res.json();
  } catch {
    state.releaseError = "Could not load release details from the server.";
  }
  if (state.view === "download") renderDownloadView();
}

function renderPinPrompt(errorMsg = "") {
  state.view = "pin";
  renderTopbar();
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
        if (state.status) state.status.authenticated = true;
        await loadBooksAndRender();
      },
    },
    [
      el("h2", { text: "Family Shelf Locked" }),
      el("p", {
        class: "meta",
        text: "Shared single-PIN bookshelf (not individual user accounts). Looking for the offline desktop studio? Use Download App above.",
      }),
      input,
      errorMsg ? el("p", { class: "error", role: "alert", text: errorMsg }) : null,
      el("button", { class: "btn btn-primary", type: "submit", text: "Unlock Bookshelf" }),
    ],
  );
  mainEl.appendChild(form);
  input.focus();
}

async function uploadArchiveFile(file, { replace = false, expectedSlug = null } = {}) {
  state.shelfError = "";
  state.shelfNotice = "";
  const url = replace ? "/api/upload?replace=1" : "/api/upload";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: replace ? { "X-Pagemaster-Replace": "1" } : {},
      body: await file.arrayBuffer(),
    });
    if (res.status === 401) {
      await purgeAllBookCaches();
      renderPinPrompt("Session expired. Enter PIN to continue.");
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      state.shelfError = data.error || `Upload failed (${res.status}).`;
      renderShelfResults();
      return;
    }
    if (expectedSlug) await evictBookCache(expectedSlug);
    if (data.slug) await evictBookCache(data.slug);
    state.shelfNotice = data.replaced
      ? `Replaced "${data.slug}" successfully.`
      : `Uploaded "${data.slug}" successfully.`;
    await loadBooksAndRender();
  } catch {
    state.shelfError = "Upload failed due to a network or server error.";
    renderShelfResults();
  }
}

async function deleteBookBySlug(slug) {
  state.shelfError = "";
  state.shelfNotice = "";
  state.busySlug = slug;
  renderShelfResults();
  try {
    const res = await fetch(`/api/books/${encodeURIComponent(slug)}`, { method: "DELETE" });
    if (res.status === 401) {
      state.busySlug = null;
      await purgeAllBookCaches();
      renderPinPrompt("Session expired. Enter PIN to continue.");
      return;
    }
    const data = await res.json().catch(() => ({}));
    state.busySlug = null;
    if (!res.ok) {
      state.shelfError = data.error || `Could not delete "${slug}".`;
      renderShelfResults();
      return;
    }
    state.confirmDeleteSlug = null;
    await evictBookCache(slug);
    state.shelfNotice = `Deleted "${slug}".`;
    await loadBooksAndRender();
  } catch {
    state.busySlug = null;
    state.shelfError = `Could not delete "${slug}".`;
    renderShelfResults();
  }
}

let shelfResultsEl = null;
let shelfCountEl = null;

function filteredBooks() {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return state.books;
  return state.books.filter(
    (b) =>
      String(b.title || "").toLowerCase().includes(q) ||
      String(b.author || "").toLowerCase().includes(q),
  );
}

function renderShelfResults() {
  if (!shelfResultsEl) return;
  clear(shelfResultsEl);

  if (state.shelfError) {
    shelfResultsEl.appendChild(
      el("div", { class: "alert-banner", role: "alert" }, [
        el("span", { text: state.shelfError }),
        el("button", {
          class: "btn",
          type: "button",
          text: "Dismiss",
          onclick: () => {
            state.shelfError = "";
            renderShelfResults();
          },
        }),
      ]),
    );
  }
  if (state.shelfNotice) {
    shelfResultsEl.appendChild(
      el("div", { class: "notice-banner", role: "status" }, [
        el("span", { text: state.shelfNotice }),
        el("button", {
          class: "btn",
          type: "button",
          text: "Dismiss",
          onclick: () => {
            state.shelfNotice = "";
            renderShelfResults();
          },
        }),
      ]),
    );
  }

  const matched = filteredBooks();
  const perPage = shelfPageSize();
  const totalPages = Math.max(1, Math.ceil(matched.length / perPage));
  state.shelfPage = Math.max(1, Math.min(totalPages, state.shelfPage));
  const startIdx = (state.shelfPage - 1) * perPage;
  const pageItems = matched.slice(startIdx, startIdx + perPage);

  if (shelfCountEl) {
    if (state.searchQuery.trim()) {
      shelfCountEl.textContent = `${matched.length} of ${state.books.length} books matching "${state.searchQuery.trim()}"`;
    } else {
      shelfCountEl.textContent = `${state.books.length} ${state.books.length === 1 ? "book" : "books"} available`;
    }
  }

  if (state.books.length === 0) {
    shelfResultsEl.appendChild(
      el("section", { class: "empty-shelf-card", "aria-label": "Empty shared bookshelf" }, [
        el("h3", { text: "No books on this shared shelf yet" }),
        el("p", {
          class: "meta",
          text: "This server uses a single shared PIN — it does not create per-user accounts or sync automatically. Every book stays private on your desktop until you explicitly export and upload a .pagemaster file.",
        }),
        el("ol", { class: "onboarding-steps" }, [
          el("li", { text: "Create or import books in PageMaster Studio Desktop." }),
          el("li", { text: "Export a .pagemaster backup file from the book shelf or CLI." }),
          el("li", {
            text: state.status?.allowUpload
              ? "Upload it here using “+ Upload .pagemaster” above or server/pagemaster-upload.mjs."
              : "Ask the shelf host to enable uploads or place the .pagemaster file in the server library folder.",
          }),
        ]),
        el("div", { class: "download-actions" }, [
          el("button", {
            class: "btn btn-primary",
            type: "button",
            text: "Download Desktop App",
            onclick: () => openDownloadView(),
          }),
        ]),
      ]),
    );
    return;
  }

  if (matched.length === 0) {
    shelfResultsEl.appendChild(
      el("p", {
        class: "status-msg",
        role: "status",
        text: `No books match "${state.searchQuery.trim()}".`,
      }),
    );
    return;
  }

  const canManage = Boolean(state.status?.allowUpload && (!state.status?.authRequired || state.status?.authenticated));

  const grid = el("ul", { class: "shelf-grid" });
  for (const b of pageItems) {
    const coverBox = el("div", {
      class: "cover-box",
      style: `--cover-color:${b.cover_color || "#8c3f1d"};--trim-aspect:${trimAspect(b.trim)}`,
    });
    if (b.cover_url) {
      coverBox.appendChild(el("img", { src: b.cover_url, alt: b.cover_alt || `${b.title} cover` }));
    } else {
      coverBox.appendChild(el("strong", { text: b.title }));
    }

    const cardChildren = [
      coverBox,
      el("h3", { text: b.title }),
      el("p", { class: "meta", style: "margin:0", text: `by ${b.author}` }),
      el("div", { style: "display:flex;flex-wrap:wrap;gap:0.35rem" }, [
        el("span", { class: "badge", text: ageLabel(b.age_band) }),
        el("span", { class: "badge", text: `${b.page_count} pages` }),
        b.has_audio ? el("span", { class: "badge", text: "Audio" }) : null,
      ]),
      el("div", { class: "card-actions" }, [
        el("button", {
          class: "btn btn-primary",
          type: "button",
          text: "Read Book",
          onclick: () => openBook(b.slug),
        }),
      ]),
    ];

    if (canManage) {
      const replaceInput = el("input", {
        type: "file",
        accept: ".pagemaster",
        hidden: true,
        onchange: async () => {
          const f = replaceInput.files?.[0];
          replaceInput.value = "";
          if (!f) return;
          await uploadArchiveFile(f, { replace: true, expectedSlug: b.slug });
        },
      });
      if (state.confirmDeleteSlug === b.slug) {
        cardChildren.push(
          el("div", { class: "card-manage", role: "group", "aria-label": `Confirm deleting ${b.title}` }, [
            el("button", {
              class: "btn btn-danger",
              type: "button",
              disabled: state.busySlug === b.slug,
              text: state.busySlug === b.slug ? "Deleting…" : "Confirm delete",
              onclick: () => deleteBookBySlug(b.slug),
            }),
            el("button", {
              class: "btn",
              type: "button",
              disabled: state.busySlug === b.slug,
              text: "Cancel",
              onclick: () => {
                state.confirmDeleteSlug = null;
                renderShelfResults();
              },
            }),
          ]),
        );
      } else {
        cardChildren.push(
          el("div", { class: "card-manage" }, [
            replaceInput,
            el("button", {
              class: "btn",
              type: "button",
              text: "Replace",
              "aria-label": `Replace ${b.title}`,
              onclick: () => replaceInput.click(),
            }),
            el("button", {
              class: "btn",
              type: "button",
              text: "Delete",
              "aria-label": `Delete ${b.title}`,
              onclick: () => {
                state.confirmDeleteSlug = b.slug;
                renderShelfResults();
              },
            }),
          ]),
        );
      }
    }

    const card = el("li", {}, [el("article", { class: "book-card" }, cardChildren)]);
    grid.appendChild(card);
  }
  shelfResultsEl.appendChild(grid);

  if (totalPages > 1) {
    shelfResultsEl.appendChild(
      el("nav", { class: "pagination-bar", "aria-label": "Bookshelf pages" }, [
        el("button", {
          class: "btn",
          type: "button",
          text: "← Previous",
          disabled: state.shelfPage <= 1,
          onclick: () => {
            state.shelfPage = Math.max(1, state.shelfPage - 1);
            renderShelfResults();
          },
        }),
        el("span", {
          class: "meta",
          role: "status",
          text: `Page ${state.shelfPage} of ${totalPages} (${matched.length} books)`,
        }),
        el("button", {
          class: "btn",
          type: "button",
          text: "Next →",
          disabled: state.shelfPage >= totalPages,
          onclick: () => {
            state.shelfPage = Math.min(totalPages, state.shelfPage + 1);
            renderShelfResults();
          },
        }),
      ]),
    );
  }
}

function renderShelf() {
  clear(mainEl);
  shelfCountEl = el("p", {
    class: "meta",
    style: "margin:0.15rem 0 0",
    text: `${state.books.length} ${state.books.length === 1 ? "book" : "books"} available`,
  });
  const bar = el("div", { class: "shelf-bar" }, [
    el("div", {}, [
      el("h2", { style: "margin:0", text: "Bookshelf" }),
      shelfCountEl,
      el("p", {
        class: "meta",
        style: "margin:0.15rem 0 0",
        text: "Optional local/LAN reader · Single-PIN explicit export/upload (no user accounts or automatic sync)",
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
        fileInput.value = "";
        if (!f) return;
        await uploadArchiveFile(f, { replace: false });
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

  const searchInput = el("input", {
    type: "search",
    class: "shelf-search",
    "aria-label": "Search books by title or author",
    placeholder: "Search books by title or author…",
    value: state.searchQuery,
    oninput: (e) => {
      state.searchQuery = e.target.value;
      state.shelfPage = 1;
      renderShelfResults();
    },
  });
  mainEl.appendChild(el("div", { class: "shelf-controls" }, [searchInput]));

  shelfResultsEl = el("div");
  mainEl.appendChild(shelfResultsEl);
  renderShelfResults();
}

export function buildReaderSlides(data) {
  const slides = [{ kind: "cover" }];
  if (data.book.dedication?.trim()) slides.push({ kind: "dedication", text: data.book.dedication });
  for (const p of data.pages) slides.push({ kind: "page", page: p });
  if (data.book.credits?.trim()) slides.push({ kind: "credits", text: data.book.credits });
  return slides;
}

export function shouldWrapPageIllustration(page) {
  if (!page) return false;
  const hasImage = page.layout !== "text-only" && Boolean(page.image_url);
  if (!hasImage || page.layout === "full-bleed") return false;
  return String(page.text || "").trim().length > 120;
}

export function isSpreadViewport() {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(min-width: 52rem)").matches;
  }
  return false;
}

function slideLabel(slide, totalPages) {
  if (!slide) return "";
  if (slide.kind === "cover") return "Cover";
  if (slide.kind === "page") return `Page ${slide.page.position} of ${totalPages}`;
  return slide.kind[0].toUpperCase() + slide.kind.slice(1);
}

export function computeSpreadView(slides, pageIndex, spreadMode = isSpreadViewport(), totalPages = null) {
  if (!slides || slides.length === 0) {
    return {
      kind: "empty",
      slideIndex: 0,
      leftIdx: null,
      rightIdx: null,
      prevIndex: null,
      nextIndex: null,
      label: "",
    };
  }
  const pageCount =
    totalPages ?? slides.reduce((acc, s) => (s.kind === "page" ? acc + 1 : acc), 0);
  if (pageIndex < 0 || slides[Math.max(0, Math.min(slides.length - 1, pageIndex))]?.kind === "cover") {
    return {
      kind: "cover",
      slideIndex: 0,
      leftIdx: 0,
      rightIdx: null,
      prevIndex: null,
      nextIndex: slides.length > 1 ? 1 : null,
      label: `Cover (1/${slides.length})`,
    };
  }
  const idx = Math.max(0, Math.min(slides.length - 1, pageIndex));
  if (!spreadMode) {
    return {
      kind: "single",
      slideIndex: idx,
      leftIdx: idx,
      rightIdx: null,
      prevIndex: idx > 0 ? idx - 1 : null,
      nextIndex: idx < slides.length - 1 ? idx + 1 : null,
      label: `${slideLabel(slides[idx], pageCount)} (${idx + 1}/${slides.length})`,
    };
  }
  const interiorOffset = idx - 1;
  const spreadStart = 1 + (interiorOffset - (interiorOffset % 2));
  const leftIdx = spreadStart;
  const rightIdx = spreadStart + 1 < slides.length ? spreadStart + 1 : null;
  const prevIndex = leftIdx >= 3 ? leftIdx - 2 : 0;
  const nextIndex = leftIdx + 2 < slides.length ? leftIdx + 2 : null;

  const leftSlide = slides[leftIdx];
  const rightSlide = rightIdx !== null ? slides[rightIdx] : null;
  let label;
  if (leftSlide?.kind === "page" && rightSlide?.kind === "page") {
    label = `Pages ${leftSlide.page.position}–${rightSlide.page.position} of ${pageCount}`;
  } else if (leftSlide?.kind === "page" && !rightSlide) {
    label = `Page ${leftSlide.page.position} of ${pageCount}`;
  } else if (rightSlide) {
    label = `${slideLabel(leftSlide, pageCount)} · ${slideLabel(rightSlide, pageCount)}`;
  } else {
    label = slideLabel(leftSlide, pageCount);
  }

  return {
    kind: "spread",
    slideIndex: leftIdx,
    leftIdx,
    rightIdx,
    prevIndex,
    nextIndex,
    label,
  };
}

async function saveBookOffline(data) {
  if (!canSaveBookOffline(state.status)) {
    state.offlineStatus = "Offline caching is disabled when PIN protection is enabled.";
    renderReader();
    return;
  }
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

function buildStoryTextNode(p, slideIdx) {
  const textBox = el("div", {
    class: "story-text",
    style: `text-align:${p.text_align || "left"};font-size:${p.font_size === "lg" ? "1.35rem" : p.font_size === "sm" ? "0.95rem" : "1.12rem"}`,
  });
  const allWords = [];
  const wordNodes = new Map();
  state.wordNodesBySlide.set(slideIdx, wordNodes);
  state.wordsBySlide.set(slideIdx, allWords);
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
          onclick: () => seekToWord(slideIdx, myIdx),
        });
        wordNodes.set(myIdx, span);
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
  return textBox;
}

function renderBookPageCard(slide, slideIdx, sideClass, data, totalPages, sharedSpread = false) {
  if (!slide) {
    return el("article", { class: `book-page ${sideClass} book-verso-leaf`, "aria-label": "End of book leaf" }, [
      el("div", { class: "book-verso-inner" }, [
        el("div", { class: "book-verso-ornament", "aria-hidden": "true", text: "❦" }),
        el("p", { style: "margin:0 0 0.35rem;font-weight:700", text: data.book.title }),
        el("p", { class: "meta", style: "margin:0", text: `by ${data.book.author}` }),
      ]),
    ]);
  }

  const isAudioActive = state.activeAudioSlideIdx === slideIdx;
  const pageEl = el("article", {
    class: `book-page ${sideClass}${isAudioActive ? " is-audio-active" : ""}${sharedSpread ? " is-shared-spread-leaf" : ""}`,
  });

  if (slide.kind === "dedication" || slide.kind === "credits") {
    pageEl.appendChild(
      el("div", { class: "book-page-body", style: "display:flex;flex-direction:column;justify-content:center;text-align:center;padding:1.5rem 0.5rem" }, [
        slide.kind === "credits" ? el("h2", { text: "Credits" }) : null,
        el("p", {
          style: slide.kind === "dedication" ? "font-style:italic;font-size:1.2rem" : "",
          text: slide.text,
        }),
      ]),
    );
    pageEl.appendChild(
      el("footer", { class: "book-page-footer" }, [
        el("span", { class: "page-number", text: slide.kind === "dedication" ? "Dedication" : "Credits" }),
      ]),
    );
    return pageEl;
  }

  const p = slide.page;
  const hasImage = p.layout !== "text-only" && Boolean(p.image_url) && !sharedSpread;
  const wrapArt = !sharedSpread && shouldWrapPageIllustration(p);
  const bodyEl = el("div", { class: "book-page-body" });

  if (wrapArt) {
    const flow = el("div", { class: "page-flow" }, [
      el("figure", { class: "page-art page-art-wrap" }, [
        el("img", { src: p.image_url, alt: p.image_alt || "Page illustration" }),
        p.caption ? el("figcaption", { class: "page-caption", text: p.caption }) : null,
      ]),
      buildStoryTextNode(p, slideIdx),
    ]);
    bodyEl.appendChild(flow);
  } else {
    const layoutClass =
      p.layout === "side-by-side"
        ? "layout-side-by-side"
        : p.layout === "full-bleed"
          ? "layout-full-bleed"
          : p.layout === "text-only"
            ? "layout-text-only"
            : "layout-art-top";
    const wrap = el("div", { class: layoutClass });
    if (hasImage) {
      wrap.appendChild(
        el("figure", { class: "page-art" }, [
          el("img", { src: p.image_url, alt: p.image_alt || "Page illustration" }),
          p.caption ? el("figcaption", { class: "page-caption", text: p.caption }) : null,
        ]),
      );
    }
    wrap.appendChild(buildStoryTextNode(p, slideIdx));
    bodyEl.appendChild(wrap);
  }
  pageEl.appendChild(bodyEl);

  const footerChildren = [
    el("span", {
      class: "page-number",
      "aria-label": `Page ${p.position} of ${totalPages}`,
      text: `${p.position}`,
    }),
  ];
  if (p.audio_url) {
    footerChildren.push(
      el("button", {
        class: "btn page-listen-btn",
        type: "button",
        "aria-pressed": String(isAudioActive),
        "aria-label": `Listen to page ${p.position}`,
        text: isAudioActive ? "🔊 Listening" : "▶ Listen",
        onclick: () => toggleSlideAudio(slideIdx),
      }),
    );
  }
  pageEl.appendChild(el("footer", { class: "book-page-footer" }, footerChildren));
  return pageEl;
}

function toggleSlideAudio(slideIdx) {
  if (state.activeAudioSlideIdx === slideIdx && state.audioEl) {
    if (state.audioEl.paused) state.audioEl.play().catch(() => {});
    else state.audioEl.pause();
    return;
  }
  state.activeAudioSlideIdx = slideIdx;
  state.pendingSeek = null;
  state.pendingAutoPlay = true;
  renderReader();
}

function renderReader() {
  stopSyncLoop();
  state.wordNodesBySlide = new Map();
  state.wordsBySlide = new Map();
  state.activeWordKey = null;
  state.currentCues = null;
  state.currentTimingMode = null;
  state.audioEl = null;

  clear(mainEl);
  const data = state.activeBook;
  const slides = buildReaderSlides(data);
  const spreadMode = isSpreadViewport();
  const view = computeSpreadView(slides, state.pageIndex, spreadMode, data.pages.length);
  state.pageIndex = view.slideIndex;

  const visibleIndices =
    view.kind === "spread"
      ? [view.leftIdx, view.rightIdx].filter((i) => i !== null)
      : [view.leftIdx].filter((i) => i !== null);

  if (
    state.activeAudioSlideIdx === null ||
    !visibleIndices.includes(state.activeAudioSlideIdx) ||
    !slides[state.activeAudioSlideIdx]?.page?.audio_url
  ) {
    const firstAudioIdx = visibleIndices.find((i) => slides[i]?.kind === "page" && slides[i].page.audio_url);
    state.activeAudioSlideIdx = firstAudioIdx ?? null;
  }

  const toolbar = el("div", { class: "reader-toolbar" }, [
    el("button", {
      class: "btn",
      type: "button",
      text: "← Prev",
      disabled: view.prevIndex === null,
      onclick: () => turnPage(-1),
    }),
    el("span", {
      class: "meta",
      role: "status",
      text: view.label,
    }),
    el("div", { style: "display:flex;gap:0.4rem;flex-wrap:wrap" }, [
      canSaveBookOffline(state.status)
        ? el("button", {
            class: "btn",
            type: "button",
            text: "Save Offline",
            onclick: () => saveBookOffline(data),
          })
        : null,
      el("button", {
        class: "btn btn-primary",
        type: "button",
        text: "Next →",
        disabled: view.nextIndex === null,
        onclick: () => turnPage(1),
      }),
    ]),
  ]);
  mainEl.appendChild(toolbar);

  if (state.offlineStatus) {
    mainEl.appendChild(el("p", { class: "status-msg", role: "status", text: state.offlineStatus }));
  }

  const stage = el("section", {
    class: view.kind === "cover" ? "reader-stage" : "reader-stage is-spread",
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

  if (view.kind === "cover") {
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
    mainEl.appendChild(stage);
    return;
  }

  const leftSlide = slides[view.leftIdx] ?? null;
  const rightSlide = view.kind === "spread" && view.rightIdx !== null ? slides[view.rightIdx] : null;
  const sharedSpread =
    view.kind === "spread" && hasSharedSpreadIllustration(leftSlide, rightSlide);

  const spreadEl = el("div", {
    class: `open-book-spread${sharedSpread ? " is-shared-spread-art" : ""}`,
    role: "region",
    "aria-label": view.kind === "spread" ? "Two-page book spread" : "Book page",
  });

  if (sharedSpread) {
    const sharedUrl = leftSlide.page.image_url || rightSlide.page.image_url;
    const sharedAlt =
      leftSlide.page.image_alt ||
      rightSlide.page.image_alt ||
      `${data.book.title} spread illustration`;
    spreadEl.appendChild(
      el("div", { class: "spread-shared-backdrop" }, [
        el("img", { src: sharedUrl, alt: sharedAlt }),
      ]),
    );
  }

  if (view.kind === "spread") {
    spreadEl.appendChild(
      renderBookPageCard(leftSlide, view.leftIdx, "book-page-left", data, data.pages.length, sharedSpread),
    );
    spreadEl.appendChild(
      renderBookPageCard(rightSlide, view.rightIdx, "book-page-right", data, data.pages.length, sharedSpread),
    );
  } else {
    spreadEl.appendChild(
      renderBookPageCard(leftSlide, view.leftIdx, "book-page-single", data, data.pages.length, false),
    );
  }

  stage.appendChild(spreadEl);
  mainEl.appendChild(stage);

  const activeSlideIdx = state.activeAudioSlideIdx;
  const activeSlide = activeSlideIdx !== null ? slides[activeSlideIdx] : null;
  if (activeSlide?.kind === "page" && activeSlide.page.audio_url) {
    const p = activeSlide.page;
    const allWords = state.wordsBySlide.get(activeSlideIdx) || [];
    const audio = el("audio", {
      controls: true,
      preload: "metadata",
      src: p.audio_url,
      "aria-label": `Narration for page ${p.position}`,
    });
    audio.playbackRate = state.speed;
    state.audioEl = audio;

    const badge = el("span", { class: "badge", role: "status" });
    const applyPendingSeek = () => {
      if (
        state.pendingSeek &&
        state.pendingSeek.slideIdx === activeSlideIdx &&
        state.currentCues &&
        audio.readyState >= 1
      ) {
        const { wordIdx } = state.pendingSeek;
        const cue = state.currentCues.find((c) => c.i === wordIdx);
        state.pendingSeek = null;
        if (cue) {
          audio.currentTime = Math.max(0, cue.s / 1000);
          setActiveWord(wordIdx, activeSlideIdx);
        }
      }
    };
    const initCues = () => {
      audio.playbackRate = state.speed;
      if (p.timings?.cues?.length) {
        state.currentCues = p.timings.cues;
        state.currentTimingMode = p.timings.mode || "sentence-aligned";
        badge.textContent = `Page ${p.position} · Synced`;
      } else if (Number.isFinite(audio.duration) && audio.duration > 0) {
        state.currentCues = buildEstimatedCues(allWords, audio.duration * 1000);
        state.currentTimingMode = "estimated";
        badge.textContent = `Page ${p.position} · Estimated sync`;
      } else {
        badge.textContent = `Page ${p.position} · Audio ready`;
      }
      applyPendingSeek();
    };
    initCues();
    if (state.pendingSeek && state.pendingSeek.slideIdx === activeSlideIdx) {
      setActiveWord(state.pendingSeek.wordIdx, activeSlideIdx);
    }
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
      if (!state.autoTurn) return;
      if (
        view.kind === "spread" &&
        activeSlideIdx === view.leftIdx &&
        view.rightIdx !== null &&
        slides[view.rightIdx]?.kind === "page" &&
        slides[view.rightIdx].page.audio_url
      ) {
        state.activeAudioSlideIdx = view.rightIdx;
        state.pendingSeek = null;
        state.pendingAutoPlay = true;
        renderReader();
        return;
      }
      if (view.nextIndex !== null) {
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
  }
}

function seekToWord(slideIdx, wordIdx) {
  if (!state.followAlong) return;
  if (state.activeAudioSlideIdx !== slideIdx || !state.audioEl) {
    state.activeAudioSlideIdx = slideIdx;
    state.pendingSeek = { slideIdx, wordIdx };
    state.pendingAutoPlay = true;
    renderReader();
    return;
  }
  const audio = state.audioEl;
  if (!state.currentCues) {
    state.pendingSeek = { slideIdx, wordIdx };
    state.pendingAutoPlay = true;
    return;
  }
  const cue = state.currentCues.find((c) => c.i === wordIdx);
  if (!cue) return;
  audio.currentTime = Math.max(0, cue.s / 1000);
  setActiveWord(wordIdx, slideIdx);
  audio.play().catch(() => {});
}

function turnPage(delta) {
  if (!state.activeBook) return;
  const slides = buildReaderSlides(state.activeBook);
  const view = computeSpreadView(slides, state.pageIndex, isSpreadViewport(), state.activeBook.pages.length);
  const target = delta < 0 ? view.prevIndex : view.nextIndex;
  if (target === null || target === undefined) return;
  state.pageIndex = target;
  state.activeAudioSlideIdx = null;
  state.pendingSeek = null;
  renderReader();
}

async function openBook(slug) {
  const res = await fetch(`/api/books/${encodeURIComponent(slug)}`);
  if (res.status === 401) {
    await purgeAllBookCaches();
    renderPinPrompt();
    return;
  }
  if (!res.ok) {
    state.shelfError = "Could not open book.";
    renderShelfResults();
    return;
  }
  const data = await res.json();
  state.activeBook = data;
  state.pageIndex = 0;
  state.activeAudioSlideIdx = null;
  state.pendingSeek = null;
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
    await purgeAllBookCaches();
    renderPinPrompt();
    return;
  }
  const data = await res.json();
  state.books = data.books || [];
  state.view = "shelf";
  render();
}

if (typeof document !== "undefined") {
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
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(min-width: 52rem)");
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", () => {
        if (state.view === "reader" && state.activeBook) {
          state.activeAudioSlideIdx = null;
          renderReader();
        }
      });
    }
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  fetch("/api/status")
    .then((r) => r.json())
    .then((s) => {
      state.status = s;
      const wantsDownload =
        typeof window !== "undefined" &&
        (window.location.hash === "#download" ||
          new URLSearchParams(window.location.search).get("view") === "download");
      if (wantsDownload) return openDownloadView();
      renderTopbar();
      if (s.authRequired && !s.authenticated) renderPinPrompt();
      else return loadBooksAndRender();
    })
    .catch(() => {
      if (mainEl) {
        clear(mainEl);
        mainEl.appendChild(
          el("p", { class: "error", role: "alert", text: "Could not reach the local PageMaster Studio server." }),
        );
      }
    });
}
