/**
 * PageMaster Studio Multi-Device PWA Reader (zero framework, zero innerHTML with untrusted text).
 * Features: LAN/Railway PIN unlock, bookshelf search & pagination, series management (upload/replace/delete),
 * touch-swipe & keyboard page turns, real-time Follow-Along word highlighting synced to Kokoro timings
 * (or estimated fallback), tap-a-word seek, playback speed, auto-turn pages, Light/Sepia/Dark themes, and Save Offline.
 */
const mainEl = typeof document !== "undefined" ? document.getElementById("main") : null;
const topbarActions = typeof document !== "undefined" ? document.getElementById("topbar-actions") : null;

const state = {
  view: "landing",
  status: null,
  books: [],
  activeBook: null,
  activeShareToken: "",
  accessModalSlug: null,
  feedbackInbox: null,
  releaseCounts: null,
  feedbackOpen: false,
  feedbackStatus: "",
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
  fittedCacheKey: "",
  fittedSlides: null,
  readerLocator: null,
};

function scrollTopInstant() {
  if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
    window.scrollTo(0, 0);
  }
}

function syncBodyViewClass() {
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("is-reader-view", state.view === "reader");
  }
}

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
    if (v === undefined || v === null || v === false || k === "icon") continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  if (["library", "export"].includes(attrs.icon)) {
    const icon = document.createElement("span");
    icon.className = "pm-ui-icon pm-icon-" + attrs.icon;
    icon.setAttribute("aria-hidden", "true");
    node.prepend(icon);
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
  if (state.view === "landing") {
    topbarActions.appendChild(
      el("button", {
        class: "btn btn-primary",
        type: "button",
        icon: "library",
        text: "Open Web App",
        onclick: () => openWebShelf(),
      }),
    );
  } else if (state.view === "download") {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text: "← Home",
        onclick: () => openLandingView(),
      }),
    );
    topbarActions.appendChild(
      el("button", {
        class: "btn btn-primary",
        type: "button",
        icon: "library",
        text: "Open Web App",
        onclick: () => openWebShelf(),
      }),
    );
  } else {
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        text: "Overview",
        onclick: () => openLandingView(),
      }),
    );
    topbarActions.appendChild(
      el("button", {
        class: "btn",
        type: "button",
        icon: "export",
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
          state.activeBook = null;
          state.offlineStatus = "";
          state.feedbackOpen = false;
          state.feedbackStatus = "";
          loadBooksAndRender();
        },
      }),
    );
  }
  if (state.status?.authRequired && state.view !== "pin" && state.view !== "landing" && state.view !== "download") {
    if (state.status?.authenticated) {
      topbarActions.appendChild(
        el("button", {
          class: "btn",
          type: "button",
          text: "Lock / Log out",
          onclick: logout,
        }),
      );
    } else {
      topbarActions.appendChild(
        el("button", {
          class: "btn",
          type: "button",
          text: "Owner PIN Sign-In",
          onclick: () => renderPinPrompt(),
        }),
      );
    }
  }
}

async function openLandingView() {
  if (typeof history !== "undefined" && history.replaceState) {
    history.replaceState(null, "", "/");
  }
  stopSyncLoop();
  if (state.audioEl) state.audioEl.pause();
  state.view = "landing";
  syncBodyViewClass();
  scrollTopInstant();
  renderLandingView();
  if (!state.releaseInfo) {
    try {
      const res = await fetch("/api/release", { cache: "no-store" });
      if (res.ok) state.releaseInfo = await res.json();
    } catch {}
    if (state.view === "landing") renderLandingView();
  }
}

function renderLandingView() {
  state.view = "landing";
  syncBodyViewClass();
  renderTopbar();
  clear(mainEl);

  const info = state.releaseInfo;
  const installer = info?.platforms?.windows_installer;
  const windows = installer?.available ? installer : info?.platforms?.windows_x64_portable;
  const format = installer?.available ? "installer (unsigned, fresh install only)" : "portable ZIP";
  const isSignedIn = Boolean(state.status?.authRequired && state.status?.authenticated);

  const hero = el("section", { class: "landing-hero", "aria-labelledby": "landing-title" }, [
    el("p", { class: "landing-eyebrow", text: "Local-First · Human-Authored · Privacy-First" }),
    el("h2", { id: "landing-title", text: "PageMaster Studio" }),
    el("p", {
      class: "landing-lead",
      text: "A quiet desktop studio for creating, illustrating, narrating, and reading children's and family books. Your words stay yours — AI never writes stories.",
    }),
    el("div", { class: "landing-ctas" }, [
      el("a", {
        class: "btn btn-primary",
        href: "/download",
        text: windows?.available ? `Download Windows x64 v${info.version}` : "Windows downloads",
      }),
      el("button", {
        class: "btn",
        type: "button",
        icon: "library",
        text: isSignedIn ? "Open Web App (Signed In)" : "Open Web App",
        onclick: () => openWebShelf(),
      }),
    ]),
    el("p", { class: "meta", role: "status", text:
      Number.isInteger(state.status?.publicBookCount)
        ? String(state.status.publicBookCount) + " titles currently available to public visitors on this hosted shelf. Private local libraries are not included."
        : "Hosted public catalog availability could not be verified. Your private local library remains separate."
    }),
    windows?.sha256
      ? el("p", {
          class: "meta landing-sha-note",
          text: `Windows x64 ${format} · SHA-256 ${windows.sha256.slice(0, 16)}…`,
        })
      : null,
  ]);

  const gallery = el("section", { class: "landing-section", "aria-labelledby": "gallery-heading", hidden: true });
  // Request only the public shelf. Never use an owner's authenticated list for the homepage.
  if (info && state.status?.publicBookCount > 0) {
    fetch("/api/books", { credentials: "omit", cache: "no-store" })
      .then((res) => res.ok ? res.json() : null)
      .then((data) => {
        const books = data?.books?.filter((book) =>
          /^[a-z0-9-]+$/.test(book.slug) &&
          book.cover_url?.startsWith("/api/books/" + book.slug + "/asset/assets/")
        ).slice(0, 3);
        if (!books?.length || !gallery.isConnected) return;
        gallery.append(
          el("h3", { id: "gallery-heading", text: "Illustrated books on the public shelf" }),
          el("div", { class: "landing-gallery" }, books.map((book) =>
            el("figure", { class: "landing-shot" }, [
              el("a", { href: "/app#book/" + book.slug }, [
                el("img", { src: book.cover_url, alt: "", loading: "lazy" }),
                el("span", { text: book.title }),
              ]),
              el("figcaption", { text: book.author }),
            ])
          )),
        );
        gallery.hidden = false;
      })
      .catch(() => { gallery.hidden = true; });
  }

  const pillars = el("section", { class: "landing-section landing-pillars", "aria-label": "Core principles" }, [
    el("article", { class: "pillar-card" }, [
      el("h3", { text: "Human Authorship First" }),
      el("p", { text: "Create and read locally without an account. On this site anyone can read public titles. Managing the hosted library and sharing settings requires the owner PIN." }),
    ]),
    el("article", { class: "pillar-card" }, [
      el("h3", { text: "Local Kokoro Narration" }),
      el("p", { text: "Optional offline Kokoro-82M voices (Heart, Sarah, Michael), plus local microphone recording and audio import — never silent cloud fallback." }),
    ]),
    el("article", { class: "pillar-card" }, [
      el("h3", { text: "Per-Title Sharing Controls" }),
      el("p", { text: "Share selected titles publicly, via unlisted token link, or behind a PIN — with separate download permissions, rights checks, and private feedback." }),
    ]),
  ]);

  mainEl.appendChild(hero);
  const desktop = el("section", { class: "landing-section", "aria-labelledby": "desktop-heading" }, [
    el("h3", { id: "desktop-heading", text: "Inside PageMaster Studio 0.1.0 for Windows" }),
    el("div", { class: "landing-gallery desktop-gallery" }, [
      ["bookcase", "Peter Rabbit on the Picture Books shelf", "Find a favorite on the wooden bookcase."],
      ["grid", "Peter Rabbit grid card with Read and Builder buttons", "Choose Read or Builder from the same book card."],
      ["reader-tools", "Reader display, type size and theme settings", "Choose a reading view, text size and theme."],
    ].map(([name, alt, caption]) => el("figure", { class: "landing-shot" }, [
      el("img", { src: "/screenshots/windows-0.1.0-" + name + ".png", alt, loading: "lazy" }),
      el("figcaption", { text: caption }),
    ]))),
    el("p", { class: "meta" }, [
      "Cropped views of the installed Windows app. This copy of ",
      el("a", { href: "https://www.gutenberg.org/ebooks/14838", rel: "noreferrer", text: "The Tale of Peter Rabbit" }),
      " was imported from EPUB as 39 pages. The 1902 edition on the public shelf has 29 pages.",
    ]),
  ]);
  mainEl.appendChild(desktop);
  mainEl.appendChild(gallery);
  mainEl.appendChild(pillars);
  mainEl.appendChild(projectLinks());
}

async function openWebShelf() {
  if (typeof history !== "undefined" && history.replaceState) {
    history.replaceState(null, "", "/app");
  }
  await loadBooksAndRender();
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

function projectLinks() {
  const repo = "https://github.com/ShadowWalkerNC/PageMasterStudio";
  return el("nav", { class: "download-actions", "aria-label": "Project and policies" }, [
    el("a", { class: "btn", href: "/privacy", text: "Privacy" }),
    el("a", { class: "btn", href: "/terms", text: "Terms and sources" }),
    el("a", { class: "btn", href: "/telemetry", text: "Optional telemetry" }),
    el("a", { class: "btn", href: repo, rel: "noreferrer", text: "Source on GitHub" }),
    el("a", { class: "btn", href: repo + "/releases", rel: "noreferrer", text: "Release history" }),
    el("a", { class: "btn", href: "https://github.com/ShadowWalkerNC", rel: "noreferrer", text: "Follow ShadowWalkerNC on GitHub" }),
  ]);
}

async function sendReleaseSignal(event) {
  try {
    const res = await fetch("/api/release/signal", {
      method: "POST", credentials: "omit", referrerPolicy: "no-referrer", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, event }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function installerCard(version, pkg) {
  const optIn = el("input", { type: "checkbox" });
  const status = el("p", { role: "status", class: "meta" });
  const actions = ["installed", "trouble"].map((event) => el("button", {
    type: "button", class: "btn",
    text: event === "installed" ? "Report successful install" : "Report an install problem",
    onclick: async () => {
      for (const button of actions) button.disabled = true;
      const ok = await sendReleaseSignal(event);
      status.textContent = ok ? "Thank you. Your response was counted." : "Could not confirm your response.";
      if (!ok) for (const button of actions) button.disabled = false;
    },
  }));
  return el("section", { class: "download-primary" }, [
    el("h3", { text: `Windows x64 installer · v${version}` }),
    el("p", { text: "Unsigned · Fresh installs only. Setup will stop if it detects a previous installation. Back up your library separately." }),
    el("p", { class: "meta", text: pkg.requirements }),
    el("p", { class: "meta release-file", text: `${pkg.filename} · ${formatBytes(pkg.bytes)}` }),
    el("label", { class: "release-consent" }, [optIn, "Include this click in the optional download count."]),
    el("div", { class: "download-actions" }, [
      el("a", {
        class: "btn btn-primary", href: pkg.url, rel: "noreferrer", text: "Download Windows installer (.exe)",
        onclick: () => { if (optIn.checked) void sendReleaseSignal("downloadClick"); },
      }),
      pkg.checksumUrl ? el("a", { class: "btn", href: pkg.checksumUrl, rel: "noreferrer", text: "Download SHA256SUMS.txt" }) : null,
    ]),
    el("h4", { text: "Verify and install" }),
    el("pre", { class: "checksum-box", tabindex: "0", "aria-label": "Installer SHA-256", text: pkg.sha256 }),
    el("ol", { class: "onboarding-steps" }, [
      el("li", { text: `In PowerShell, open the download folder and run Get-FileHash ${pkg.filename} -Algorithm SHA256. Compare every character with the checksum above.` }),
      el("li", { text: "If the hash differs or Windows blocks setup, stop. Never disable Windows protections. This package has no verified publisher signature." }),
      el("li", { text: "Run the verified installer for your account. Open PageMaster Studio from Start and select Import Book to load a .pagemaster backup." }),
    ]),
    el("h4", { text: "Optional installation feedback" }),
    el("p", { class: "meta", text: "Choose one response to send it. This site counts only the selected event and any download click you opt into. Counts reset on server restart. No books, notes, cookies or account details are included in these reports. The desktop app sends no telemetry." }),
    el("div", { class: "download-actions" }, actions), status,
  ]);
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
    const installer = info.platforms?.windows_installer;
    if (installer?.available) {
      wrap.appendChild(installerCard(info.version, installer));
    } else if (portable?.available) {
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
    } else if (portable?.sha256 && portable?.filename) {
      wrap.appendChild(
        el("div", { class: "download-primary" }, [
          el("h3", { text: `Windows x64 Portable · v${info.version}` }),
          el("p", {
            class: "meta",
            text: `${portable.filename}${portable.bytes ? ` · ${formatBytes(portable.bytes)}` : ""}`,
          }),
          el("p", { class: "meta", text: portable.reason }),
          el("p", { class: "meta", style: "margin-top:0.5rem", text: "Verified SHA-256 Checksum:" }),
          el("pre", { class: "checksum-box", tabindex: "0", text: portable.sha256 }),
          portable.requirements ? el("p", { class: "meta", text: portable.requirements }) : null,
          el("div", { class: "download-actions" }, [
            portable.externalUrl
              ? el("a", {
                  class: "btn btn-primary",
                  href: portable.externalUrl,
                  rel: "noopener noreferrer",
                  text: "Open Release Page on GitHub",
                })
              : null,
            el("button", {
              class: "btn",
              type: "button",
              text: "Open Web App Instead",
              onclick: () => openWebShelf(),
            }),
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
      ["Windows x64 installer", installer?.available ? `Available (v${info.version})` : "Unavailable", installer?.available ? "Unsigned · Fresh installs only" : installer?.reason || "No installer available."],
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

  wrap.appendChild(projectLinks());
  mainEl.appendChild(wrap);
}

async function openDownloadView() {
  if (typeof history !== "undefined" && history.replaceState) {
    history.replaceState(null, "", "/download");
  }
  stopSyncLoop();
  if (state.audioEl) state.audioEl.pause();
  state.releaseInfo = null;
  state.releaseError = "";
  state.view = "download";
  syncBodyViewClass();
  scrollTopInstant();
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

function shelfCover(book) {
  const box = el("div", { class: "cover-box", style: `--trim-aspect:${trimAspect(book.trim)}` });
  const heading = el("h3", { text: book.title });
  const author = el("p", { class: "meta", text: `by ${book.author}` });
  const parts = [box, heading, author];

  function typeset() {
    const title = String(book.title);
    const match = title.match(/^(.*?) \(([^()]*Edition[^()]*|1922 Text and Original Art)\)(?: - (Part \d+ of \d+))?$/i);
    const [mainTitle, ...subtitle] = (match?.[1] || title).split(" / ");
    const edition = [match?.[2], match?.[3]].filter(Boolean).join(" · ");
    const palette = ["pine", "oxblood", "ink", "plum", "teal", "umber"];
    const key = Array.from(title).reduce((sum, ch) => sum + ch.codePointAt(0), 0);
    box.className = "cover-box type-cover " + palette[key % palette.length];
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Typeset cover");
    const face = el("div", { class: "type-face" });
    if (edition) face.appendChild(el("p", { class: "type-edition", text: edition }));
    heading.textContent = mainTitle;
    heading.className = mainTitle.length > 36 ? "type-long" : "";
    author.className = "type-author";
    face.append(heading, el("span", { class: "type-ornament", "aria-hidden": "true", text: "◆" }), author);
    box.replaceChildren(face);
    if (subtitle.length) face.after(el("p", { class: "type-subtitle", text: subtitle.join(" / ") }));
  }

  if (book.cover_url) {
    const image = el("img", { src: book.cover_url, alt: book.cover_alt || "", onerror: typeset });
    box.appendChild(image);
  } else {
    typeset();
    parts.length = 1;
  }
  return parts;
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
    const cardChildren = [
      ...shelfCover(b),
      el("div", { style: "display:flex;flex-wrap:wrap;gap:0.35rem" }, [
        el("span", { class: "badge", text: ageLabel(b.age_band) }),
        el("span", { class: "badge", text: `${b.page_count} pages` }),
        b.has_audio ? el("span", { class: "badge", text: "Audio" }) : null,
        canManage
          ? el("span", {
              class: `badge badge-vis-${b.visibility || "pin"}`,
              text:
                b.visibility === "public"
                  ? "Public"
                  : b.visibility === "unlisted"
                    ? "Unlisted link"
                    : "PIN-only",
            })
          : null,
        canManage
          ? el("span", {
              class: "badge",
              text: b.allowDownload ? "Download: On" : "Download: Off",
            })
          : null,
      ]),
      el("div", { class: "card-actions" }, [
        el("button", {
          class: "btn btn-primary",
          type: "button",
          text: "Read Book",
          "aria-label": `Read Book · ${b.title} by ${b.author}`,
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
              text: "Access & Share",
              "aria-label": `Access and share settings for ${b.title}`,
              onclick: () => {
                state.accessModalSlug = b.slug;
                renderShelfResults();
              },
            }),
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

      if (state.accessModalSlug === b.slug) {
        const visSel = el("select", { "aria-label": "Visibility" }, [
          el("option", { value: "pin", text: "PIN-only (Private)", selected: (b.visibility || "pin") === "pin" }),
          el("option", { value: "unlisted", text: "Unlisted link (Token)", selected: b.visibility === "unlisted" }),
          el("option", { value: "public", text: "Public shelf", selected: b.visibility === "public" }),
        ]);
        const dlCheck = el("input", { type: "checkbox", checked: Boolean(b.allowDownload) });
        const rightsCheck = el("input", { type: "checkbox", checked: Boolean(b.rightsConfirmed) });
        const termsCheck = el("input", { type: "checkbox", checked: Boolean(b.termsAcceptedAt) });
        const stmtInput = el("input", {
          type: "text",
          maxlength: "300",
          placeholder: "e.g., US public domain / Author-owned original",
          value: b.rightsStatement || "",
        });
        const errP = el("p", { class: "error", role: "alert", hidden: true });
        cardChildren.push(
          el("div", { class: "access-panel", role: "region", "aria-label": `Access controls for ${b.title}` }, [
            el("strong", { text: "Access, Download & Rights" }),
            el("label", { class: "access-field" }, [el("span", { text: "Visibility" }), visSel]),
            el("label", { class: "access-check" }, [dlCheck, el("span", { text: "Allow .pagemaster download (safe publication ZIP only)" })]),
            el("label", { class: "access-check" }, [rightsCheck, el("span", { text: "I confirm I have rights to share this edition" })]),
            el("label", { class: "access-check" }, [termsCheck, el("span", { text: "I accept sharing terms (no private notes or unauthorized media)" })]),
            el("label", { class: "access-field" }, [el("span", { text: "Rights statement" }), stmtInput]),
            b.shareUrl
              ? el("p", { class: "meta", style: "margin:0.25rem 0;word-break:break-all", text: `Unlisted URL: ${window.location.origin}${b.shareUrl}` })
              : null,
            errP,
            el("div", { class: "card-manage" }, [
              el("button", {
                class: "btn btn-primary",
                type: "button",
                text: "Save access",
                onclick: async () => {
                  errP.hidden = true;
                  const res = await fetch(`/api/books/${encodeURIComponent(b.slug)}/access`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      visibility: visSel.value,
                      allowDownload: dlCheck.checked,
                      rightsConfirmed: rightsCheck.checked,
                      termsAccepted: termsCheck.checked,
                      rightsStatement: stmtInput.value.trim(),
                    }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) {
                    errP.textContent = data.error || `Failed (${res.status}).`;
                    errP.hidden = false;
                    return;
                  }
                  state.accessModalSlug = null;
                  state.shelfNotice = `Updated access for “${b.title}” (${data.visibility}, download ${data.allowDownload ? "on" : "off"}).`;
                  await loadBooksAndRender();
                },
              }),
              b.visibility === "unlisted"
                ? el("button", {
                    class: "btn",
                    type: "button",
                    text: "Rotate link",
                    onclick: async () => {
                      const res = await fetch(`/api/books/${encodeURIComponent(b.slug)}/access`, {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ visibility: "unlisted", rotateToken: true }),
                      });
                      if (res.ok) {
                        state.shelfNotice = `Rotated unlisted link for “${b.title}”. Old link revoked.`;
                        await loadBooksAndRender();
                      }
                    },
                  })
                : null,
              el("button", {
                class: "btn",
                type: "button",
                text: "Cancel",
                onclick: () => {
                  state.accessModalSlug = null;
                  renderShelfResults();
                },
              }),
            ]),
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
  if (state.status?.allowUpload && state.status?.authenticated) {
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
      el("div", { style: "display:flex;flex-wrap:wrap;gap:0.45rem" }, [
        fileInput,
        el("button", {
          class: "btn",
          type: "button",
          text: state.feedbackInbox ? "Hide Feedback Inbox" : "Feedback Inbox",
          onclick: async () => {
            if (state.feedbackInbox) {
              state.feedbackInbox = null;
              renderShelf();
              return;
            }
            const res = await fetch("/api/feedback");
            if (res.ok) {
              const d = await res.json();
              state.feedbackInbox = d.feedback || [];
              state.releaseCounts = d.releaseCounts || null;
              renderShelf();
            }
          },
        }),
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

  if (state.feedbackInbox) {
    mainEl.appendChild(
      el("section", { class: "feedback-inbox", "aria-label": "Private reader feedback" }, [
        el("h3", { style: "margin:0 0 0.4rem", text: `Private Feedback (${state.feedbackInbox.length})` }),
        state.releaseCounts
          ? el("p", { class: "meta", text: `Optional reports since server start · Download clicks ${state.releaseCounts.downloadClick} · Installed ${state.releaseCounts.installed} · Problems ${state.releaseCounts.trouble}` })
          : null,
        state.feedbackInbox.length === 0
          ? el("p", { class: "meta", text: "No private reader feedback submitted yet." })
          : el(
              "ul",
              { class: "feedback-list" },
              state.feedbackInbox.map((f) =>
                el("li", {}, [
                  el("strong", { text: `${f.title}${f.pageNumber ? ` · Page ${f.pageNumber}` : ""}` }),
                  f.senderLabel ? el("span", { class: "meta", text: ` — ${f.senderLabel}` }) : null,
                  el("p", { style: "margin:0.15rem 0 0", text: f.message }),
                ]),
              ),
            ),
      ]),
    );
  }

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

export function pageSliceTag(slide) {
  if (!slide || slide.kind !== "page") return "";
  if (slide.partCount && slide.partCount > 1) {
    return `${slide.page.position} (${(slide.partIndex || 0) + 1}/${slide.partCount})`;
  }
  return `${slide.page.position}`;
}

function slideLabel(slide, totalPages) {
  if (!slide) return "";
  if (slide.kind === "cover") return "Cover";
  if (slide.kind === "page") {
    const partSuffix =
      slide.partCount && slide.partCount > 1 ? ` (${slide.partIndex + 1}/${slide.partCount})` : "";
    return `Page ${slide.page.position} of ${totalPages}${partSuffix}`;
  }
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
    label = `Pages ${pageSliceTag(leftSlide)}–${pageSliceTag(rightSlide)} of ${pageCount}`;
  } else if (leftSlide?.kind === "page" && !rightSlide) {
    label = `Page ${pageSliceTag(leftSlide)} of ${pageCount}`;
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

  const leafTag = pageSliceTag(slide);
  const footerChildren = [
    el("span", {
      class: "page-number",
      "aria-label": `Page ${leafTag} of ${totalPages}`,
      text: leafTag,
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

export function isHeadingOrSectionLabel(line) {
  const s = String(line || "").trim();
  if (!s) return false;
  if (/^#{1,6}\s+\S/.test(s)) return true;
  if (s.length > 64) return false;
  if (
    /^(chapter|chap\.?|part|book|section|act|scene|contents|table of contents|list of illustrations|illustrations|publisher'?s note|preface|introduction|foreword|epilogue|prologue|appendix|afterword)\b/i.test(
      s,
    )
  ) {
    // Reject long TOC-style entries that already contain multiple items/numbers.
    if (/\bII\.\b|\bIII\.\b/.test(s)) return false;
    return true;
  }
  if (
    s.length <= 32 &&
    !/[.!?]$/.test(s) &&
    /^(by|with illustrations by|illustrated by|translated by|edited by)\b/i.test(s)
  ) {
    return true;
  }
  // Short all-caps titles/subtitles (allowing trailing period such as "THE GARDENER'S DAUGHTER.").
  return /^[A-Z0-9\s'":,&.;!?—–-]+$/.test(s) && /[A-Z]/.test(s) && s.split(/\s+/).length <= 8;
}

function splitParagraphRecords(text) {
  const raw = String(text || "");
  const paras = raw.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  let cursor = 0;
  return paras.map((para) => {
    const words = para.split(/\s+/).filter(Boolean);
    const startWord = cursor;
    cursor += words.length;
    return {
      text: para,
      words,
      startWord,
      endWord: cursor,
      isHeading: isHeadingOrSectionLabel(para),
    };
  });
}

function joinSliceSegments(segments) {
  return segments.map((seg) => seg.text).join("\n");
}

/**
 * Measure and plan ALL continuation slices for one source page upfront so every
 * slice shares a single immutable `partCount` denominator, zero words are dropped,
 * and headings stay grouped with following meaningful body content.
 *
 * `measureFits(candidateText, sliceIndex)` must return `true` iff `candidateText`
 * fits completely inside the target leaf height for slice `sliceIndex`.
 */
export function planPageContinuationSlices(text, measureFits, options = {}) {
  const raw = String(text || "").trim();
  if (!raw) {
    return [{ text: "", startWord: 0, endWord: 0 }];
  }
  const records = splitParagraphRecords(raw);
  const totalWords = records.length ? records[records.length - 1].endWord : 0;
  const minFollowWords = Math.max(1, Number(options.minFollowWords || 6));

  if (typeof measureFits !== "function" || measureFits(joinSliceSegments(records), 0)) {
    return [{ text: joinSliceSegments(records), startWord: 0, endWord: totalWords }];
  }

  const slices = [];
  let pIdx = 0;
  let wOffset = 0;

  while (pIdx < records.length) {
    const sliceIdx = slices.length;
    const fitsHere = (candidate) => measureFits(candidate, sliceIdx);
    const segs = [];

    const makeSegFromRecord = (rec, fromW, toW) => ({
      text: fromW === 0 && toW === rec.words.length ? rec.text : rec.words.slice(fromW, toW).join(" "),
      startWord: rec.startWord + fromW,
      endWord: rec.startWord + toW,
      isHeading: fromW === 0 && rec.isHeading,
      paraIdx: records.indexOf(rec),
      fromW,
      toW,
      whole: fromW === 0 && toW === rec.words.length,
    });

    // Helper: binary search max word count in [1..maxLen] that fits after `prefixSegs`.
    const maxFittingWords = (prefixSegs, rec, fromW) => {
      const avail = rec.words.length - fromW;
      let lo = 1;
      let hi = avail;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const cand = joinSliceSegments([...prefixSegs, makeSegFromRecord(rec, fromW, fromW + mid)]);
        if (fitsHere(cand)) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    };

    // Fill slice greedily with whole paragraphs, keeping track of cursor.
    let curP = pIdx;
    let curW = wOffset;
    while (curP < records.length) {
      const rec = records[curP];
      const fullSeg = makeSegFromRecord(rec, curW, rec.words.length);
      const candidate = joinSliceSegments([...segs, fullSeg]);
      if (fitsHere(candidate)) {
        segs.push(fullSeg);
        curP += 1;
        curW = 0;
      } else {
        break;
      }
    }

    // Try filling remaining space with a word prefix of the next paragraph (when non-heading or slice is empty).
    if (curP < records.length) {
      const nextRec = records[curP];
      const canSplitNext =
        !nextRec.isHeading || segs.length === 0 || segs.every((s) => s.isHeading);
      if (canSplitNext) {
        const k = maxFittingWords(segs, nextRec, curW);
        if (k > 0) {
          segs.push(makeSegFromRecord(nextRec, curW, curW + k));
          curW += k;
          if (curW >= nextRec.words.length) {
            curP += 1;
            curW = 0;
          }
        }
      }
    }

    // Guarantee forward progress if even the first word didn't fit in an ultra-tiny viewport.
    if (segs.length === 0) {
      const firstRec = records[pIdx];
      // If starting on heading(s) followed by body, try keeping heading run + >=1 opening word together.
      let hEnd = pIdx;
      while (hEnd < records.length && records[hEnd].isHeading) {
        hEnd += 1;
      }
      if (hEnd > pIdx && hEnd < records.length && wOffset === 0) {
        const hSegs = [];
        for (let h = pIdx; h < hEnd; h += 1) {
          hSegs.push(makeSegFromRecord(records[h], 0, records[h].words.length));
        }
        const bodyRec = records[hEnd];
        const bodyWordsToTake = Math.min(bodyRec.words.length, Math.max(1, maxFittingWords(hSegs, bodyRec, 0) || 1));
        segs.push(...hSegs, makeSegFromRecord(bodyRec, 0, bodyWordsToTake));
        curP = hEnd;
        curW = bodyWordsToTake;
        if (curW >= bodyRec.words.length) {
          curP += 1;
          curW = 0;
        }
      } else {
        const take = Math.min(firstRec.words.length, wOffset + 1);
        segs.push(makeSegFromRecord(firstRec, wOffset, take));
        curP = pIdx;
        curW = take;
        if (curW >= firstRec.words.length) {
          curP += 1;
          curW = 0;
        }
      }
    }

    // Keep-with-next invariant: when more content follows, never end a slice on a heading
    // (nor a heading followed by only a tiny sliver of body text) if earlier body content exists.
    if (curP < records.length && segs.length > 1) {
      let popFrom = segs.length;
      // Case A: Trailing heading run (e.g., "... Publisher's Note body", "CONTENTS").
      while (popFrom > 0 && segs[popFrom - 1].isHeading) {
        popFrom -= 1;
      }
      // Case B: Trailing partial body paragraph preceded by heading run with fewer than minFollowWords.
      if (popFrom === segs.length) {
        const lastSeg = segs[segs.length - 1];
        const lastRec = records[lastSeg.paraIdx];
        if (!lastSeg.whole && lastSeg.fromW === 0 && lastSeg.wordsCount === undefined) {
          const placedWords = lastSeg.endWord - lastSeg.startWord;
          const needFollow = Math.min(minFollowWords, lastRec.words.length);
          let beforeBody = segs.length - 1;
          while (beforeBody > 0 && segs[beforeBody - 1].isHeading) {
            beforeBody -= 1;
          }
          if (beforeBody < segs.length - 1 && beforeBody > 0 && placedWords < needFollow) {
            popFrom = beforeBody;
          }
        }
      }
      if (popFrom > 0 && popFrom < segs.length) {
        const kept = segs.slice(0, popFrom);
        const firstPopped = segs[popFrom];
        curP = firstPopped.paraIdx;
        curW = firstPopped.fromW;
        segs.length = 0;
        segs.push(...kept);
      }
    }

    // Also guard against a slice consisting *only* of heading(s) when body immediately follows:
    // pull the opening words of the following body paragraph onto this same slice.
    if (curP < records.length && segs.length > 0 && segs.every((s) => s.isHeading)) {
      const nextRec = records[curP];
      if (!nextRec.isHeading && curW < nextRec.words.length) {
        const take = Math.min(nextRec.words.length - curW, Math.max(1, minFollowWords));
        segs.push(makeSegFromRecord(nextRec, curW, curW + take));
        curW += take;
        if (curW >= nextRec.words.length) {
          curP += 1;
          curW = 0;
        }
      } else {
        // Still heading(s) ahead — pull forward until we attach the next body paragraph's opening.
        while (curP < records.length && records[curP].isHeading) {
          const hRec = records[curP];
          segs.push(makeSegFromRecord(hRec, curW, hRec.words.length));
          curP += 1;
          curW = 0;
        }
        if (curP < records.length) {
          const bRec = records[curP];
          const take = Math.min(bRec.words.length, Math.max(1, minFollowWords));
          segs.push(makeSegFromRecord(bRec, 0, take));
          curW = take;
          if (curW >= bRec.words.length) {
            curP += 1;
            curW = 0;
          }
        }
      }
    }

    slices.push({
      text: joinSliceSegments(segs),
      startWord: segs[0].startWord,
      endWord: segs[segs.length - 1].endWord,
    });
    pIdx = curP;
    wOffset = curW;
  }

  return slices;
}

export function splitPageTextIntoTwo(text) {
  const raw = String(text || "");
  const paras = raw.split(/\n+/).filter((s) => s.trim().length > 0);
  if (paras.length >= 2) {
    let mid = Math.ceil(paras.length / 2);
    // Never leave a heading or short section label (e.g., "CONTENTS") orphaned at the bottom of leaf 1.
    while (mid > 1 && isHeadingOrSectionLabel(paras[mid - 1])) {
      mid -= 1;
    }
    return [paras.slice(0, mid).join("\n"), paras.slice(mid).join("\n")];
  }
  const words = raw.trim().split(/\s+/);
  if (words.length < 4) return null;
  const mid = Math.ceil(words.length / 2);
  return [words.slice(0, mid).join(" "), words.slice(mid).join(" ")];
}

export function locatorFromSlide(slide) {
  if (!slide || slide.kind === "cover") return { kind: "cover", pageId: null, pagePosition: 0, wordOffset: 0 };
  if (slide.kind === "dedication" || slide.kind === "credits") {
    return { kind: slide.kind, pageId: null, pagePosition: 0, wordOffset: 0 };
  }
  return {
    kind: "page",
    pageId: slide.page?.id ?? null,
    pagePosition: slide.page?.position ?? 0,
    wordOffset: Number(slide.startWord || 0),
  };
}

export function resolveSlideIndexForLocator(slides, locator) {
  if (!slides || slides.length === 0) return 0;
  if (!locator || locator.kind === "cover") return 0;
  if (locator.kind === "dedication" || locator.kind === "credits") {
    const idx = slides.findIndex((s) => s.kind === locator.kind);
    return idx >= 0 ? idx : 0;
  }
  const w = Math.max(0, Number(locator.wordOffset || 0));
  const candidates = [];
  for (let i = 0; i < slides.length; i += 1) {
    const s = slides[i];
    if (s.kind !== "page") continue;
    if ((locator.pageId && s.page?.id === locator.pageId) || (!locator.pageId && s.page?.position === locator.pagePosition)) {
      candidates.push(i);
    }
  }
  if (!candidates.length && locator.pagePosition > 0) {
    for (let i = 0; i < slides.length; i += 1) {
      if (slides[i].kind === "page" && slides[i].page?.position === locator.pagePosition) {
        candidates.push(i);
      }
    }
  }
  if (!candidates.length) return 0;
  const exact = candidates.find((i) => {
    const s = slides[i];
    const start = Number(s.startWord || 0);
    const end = s.endWord !== undefined ? Number(s.endWord) : Number.POSITIVE_INFINITY;
    return start <= w && w < end;
  });
  return exact !== undefined ? exact : candidates[candidates.length - 1];
}

function bookmarkStorageKey(slug) {
  return `pm.web.bookmark.v1:${slug}`;
}

function saveBookBookmark(slug, locator) {
  try {
    if (typeof localStorage === "undefined" || !slug) return;
    if (!locator || locator.kind === "cover") {
      localStorage.removeItem(bookmarkStorageKey(slug));
      return;
    }
    localStorage.setItem(bookmarkStorageKey(slug), JSON.stringify(locator));
  } catch {}
}

function loadBookBookmark(slug) {
  try {
    if (typeof localStorage === "undefined" || !slug) return null;
    const raw = localStorage.getItem(bookmarkStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function measureFontKey() {
  if (typeof document === "undefined" || typeof window === "undefined") return "headless";
  const rootStyle = window.getComputedStyle(document.documentElement);
  const bodyStyle = document.body ? window.getComputedStyle(document.body) : rootStyle;
  const loadedCount =
    document.fonts && typeof document.fonts.size === "number" ? document.fonts.size : 0;
  return `${rootStyle.fontSize}|${bodyStyle.fontFamily}|${window.devicePixelRatio || 1}|${loadedCount}`;
}

function populateMeasureTextNode(container, text, p) {
  clear(container);
  container.style.textAlign = p.text_align || "left";
  container.style.fontSize =
    p.font_size === "lg" ? "1.35rem" : p.font_size === "sm" ? "0.95rem" : "1.12rem";
  const appendWordSpans = (parent, str) => {
    for (const chunk of str.split(/(\s+)/)) {
      if (!chunk) continue;
      if (/^\s+$/.test(chunk)) {
        parent.appendChild(document.createTextNode(chunk));
      } else {
        parent.appendChild(el("span", { class: "story-word", text: chunk }));
      }
    }
  };
  for (const block of parseStoryBlocks(text)) {
    const node = el(block.kind === "heading" ? "h2" : "p");
    for (const run of parseInlineRuns(block.text)) {
      if (run.kind === "bold") {
        const s = el("strong");
        appendWordSpans(s, run.text);
        node.appendChild(s);
      } else if (run.kind === "italic") {
        const s = el("em");
        appendWordSpans(s, run.text);
        node.appendChild(s);
      } else {
        appendWordSpans(node, run.text);
      }
    }
    container.appendChild(node);
  }
}

function getActiveReaderSlides(data, spreadMode) {
  const baseSlides = buildReaderSlides(data);
  if (typeof window === "undefined" || typeof document === "undefined") return baseSlides;

  // Compute exact leaf inner geometry matching CSS for this viewport.
  const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
  const availW = mainRect && mainRect.width > 0 ? mainRect.width : window.innerWidth;
  const vh = window.innerHeight || 696;
  const cacheKey = `${data.slug}:${spreadMode ? "spread" : "single"}:${Math.round(availW)}x${vh}:${measureFontKey()}`;
  if (state.fittedCacheKey === cacheKey && Array.isArray(state.fittedSlides)) {
    return state.fittedSlides;
  }

  // Build one hidden measurement probe matching actual painted `.open-book-spread` -> `.book-page` -> `.book-page-body` -> `.layout-*` -> `.story-text`.
  const host = el("div", { class: "page-measure-host", "aria-hidden": "true" });
  const stageProbe = el("div", { class: "reader-stage is-spread" });
  const spreadProbe = el("div", { class: "open-book-spread" });
  const pageProbe = el("article", {
    class: `book-page ${spreadMode ? "book-page-left" : "book-page-single"}`,
  });
  const bodyProbe = el("div", { class: "book-page-body" });
  const layoutProbe = el("div", { class: "layout-text-only" });
  const textProbe = el("div", { class: "story-text" });
  const footerProbe = el("footer", { class: "book-page-footer" }, [
    el("span", { class: "page-number", text: "1 (1/1)" }),
  ]);
  layoutProbe.appendChild(textProbe);
  bodyProbe.appendChild(layoutProbe);
  pageProbe.appendChild(bodyProbe);
  pageProbe.appendChild(footerProbe);
  spreadProbe.appendChild(pageProbe);
  stageProbe.appendChild(spreadProbe);
  host.appendChild(stageProbe);
  // Mirror mainEl width constraints so grid columns match identically.
  host.style.width = `${Math.round(availW)}px`;
  if (mainEl) {
    const cs = window.getComputedStyle(mainEl);
    host.style.paddingLeft = cs.paddingLeft;
    host.style.paddingRight = cs.paddingRight;
    host.style.boxSizing = "border-box";
  }
  document.body.appendChild(host);

  try {
    const leafBodyH = Math.floor(bodyProbe.clientHeight);
    if (leafBodyH <= 40) {
      state.fittedCacheKey = cacheKey;
      state.fittedSlides = baseSlides;
      return baseSlides;
    }

    const planned = [];
    for (const slide of baseSlides) {
      if (slide.kind !== "page") {
        planned.push(slide);
        continue;
      }
      const p = slide.page;
      const hasImage = p.layout !== "text-only" && Boolean(p.image_url);
      const isSharedArt = false;
      // Reserve realistic art space on slice 0 only; continuation slices get full leaf text height.
      const slice0MaxH =
        hasImage && !isSharedArt
          ? Math.max(80, leafBodyH - Math.min(Math.round(leafBodyH * 0.42), 230))
          : leafBodyH;
      const measureFits = (candidateText, sliceIdx) => {
        layoutProbe.className =
          sliceIdx === 0 && p.layout === "side-by-side"
            ? "layout-side-by-side"
            : sliceIdx === 0 && p.layout === "full-bleed"
              ? "layout-full-bleed"
              : sliceIdx === 0 && p.layout === "art-top"
                ? "layout-art-top"
                : "layout-text-only";
        populateMeasureTextNode(textProbe, candidateText, p);
        const budget = sliceIdx === 0 ? slice0MaxH : leafBodyH;
        // 2px subpixel buffer prevents Chromium/Edge 1px clipping or scrollbars.
        return Math.ceil(layoutProbe.scrollHeight) <= budget - 2;
      };
      const slices = planPageContinuationSlices(p.text, measureFits, { minFollowWords: 6 });
      const totalSlices = slices.length;
      for (let i = 0; i < totalSlices; i += 1) {
        const s = slices[i];
        planned.push({
          kind: "page",
          partIndex: i,
          partCount: totalSlices,
          startWord: s.startWord,
          endWord: s.endWord,
          page:
            i === 0
              ? { ...p, text: s.text }
              : { ...p, text: s.text, image_url: null, image: null, caption: "" },
        });
      }
    }

    state.fittedCacheKey = cacheKey;
    state.fittedSlides = planned;
    return planned;
  } finally {
    host.remove();
  }
}

function renderReader() {
  syncBodyViewClass();
  stopSyncLoop();
  state.wordNodesBySlide = new Map();
  state.wordsBySlide = new Map();
  state.activeWordKey = null;
  state.currentCues = null;
  state.currentTimingMode = null;
  state.audioEl = null;

  clear(mainEl);
  const data = state.activeBook;
  const spreadMode = isSpreadViewport();
  const slides = getActiveReaderSlides(data, spreadMode);
  const view = computeSpreadView(slides, state.pageIndex, spreadMode, data.pages.length);
  state.pageIndex = view.slideIndex;
  state.readerLocator = locatorFromSlide(slides[view.leftIdx]);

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
      data.allowDownload
        ? el("a", {
            class: "btn",
            href: `/api/books/${encodeURIComponent(data.slug)}/download${state.activeShareToken ? `?token=${encodeURIComponent(state.activeShareToken)}` : ""}`,
            download: `${data.slug}.pagemaster`,
            text: "Download",
          })
        : null,
      el("button", {
        class: "btn",
        type: "button",
        text: state.feedbackOpen ? "Close Feedback" : "Feedback",
        onclick: () => {
          state.feedbackOpen = !state.feedbackOpen;
          state.feedbackStatus = "";
          renderReader();
        },
      }),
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

  if (state.feedbackOpen) {
    const msgEl = el("textarea", {
      rows: "2",
      maxlength: "1000",
      placeholder: "Send a private note to the book owner…",
      "aria-label": "Private feedback message",
    });
    const senderEl = el("input", {
      type: "text",
      maxlength: "60",
      placeholder: "Your name (optional)",
      "aria-label": "Your name",
    });
    mainEl.appendChild(
      el("form", {
        class: "feedback-form",
        onsubmit: async (e) => {
          e.preventDefault();
          const tokenQ = state.activeShareToken ? `?token=${encodeURIComponent(state.activeShareToken)}` : "";
          const r = await fetch(`/api/books/${encodeURIComponent(data.slug)}/feedback${tokenQ}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              message: msgEl.value.trim(),
              senderLabel: senderEl.value.trim(),
              pageNumber: state.pageIndex > 0 ? state.pageIndex : null,
            }),
          });
          if (!r.ok) {
            const d = await r.json().catch(() => ({}));
            state.feedbackStatus = d.error || "Could not send feedback.";
          } else {
            state.feedbackStatus = "Sent privately to the book owner. Thank you!";
            msgEl.value = "";
          }
          renderReader();
        },
      }, [
        senderEl,
        msgEl,
        el("button", { class: "btn btn-primary", type: "submit", text: "Send privately" }),
      ]),
    );
  }
  if (state.feedbackStatus) {
    mainEl.appendChild(el("p", { class: "status-msg", role: "status", text: state.feedbackStatus }));
  }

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
  const spreadMode = isSpreadViewport();
  const slides = getActiveReaderSlides(state.activeBook, spreadMode);
  const view = computeSpreadView(slides, state.pageIndex, spreadMode, state.activeBook.pages.length);
  const target = delta < 0 ? view.prevIndex : view.nextIndex;
  if (target === null || target === undefined) return;
  state.pageIndex = target;
  state.readerLocator = locatorFromSlide(slides[target]);
  saveBookBookmark(state.activeBook.slug, state.readerLocator);
  state.activeAudioSlideIdx = null;
  state.pendingSeek = null;
  scrollTopInstant();
  renderReader();
}

async function openBook(slug, shareToken = "") {
  const tokenParam = shareToken ? `?token=${encodeURIComponent(shareToken)}` : "";
  const res = await fetch(`/api/books/${encodeURIComponent(slug)}${tokenParam}`);
  if (res.status === 401) {
    await purgeAllBookCaches();
    renderPinPrompt();
    return;
  }
  if (!res.ok) {
    state.shelfError = res.status === 403 ? "Share link is invalid or revoked." : "Could not open book.";
    if (state.view !== "shelf") await loadBooksAndRender();
    else renderShelfResults();
    return;
  }
  const data = await res.json();
  state.activeBook = data;
  state.activeShareToken = shareToken || "";
  state.fittedCacheKey = "";
  state.fittedSlides = null;
  state.readerLocator = loadBookBookmark(data.slug);
  state.pageIndex = 0;
  state.activeAudioSlideIdx = null;
  state.pendingSeek = null;
  state.offlineStatus = "";
  state.feedbackOpen = false;
  state.feedbackStatus = "";
  state.view = "reader";
  syncBodyViewClass();
  renderTopbar();
  if (state.readerLocator) {
    const slides = getActiveReaderSlides(data, isSpreadViewport());
    state.pageIndex = resolveSlideIndexForLocator(slides, state.readerLocator);
  }
  scrollTopInstant();
  renderReader();
}

function render() {
  syncBodyViewClass();
  renderTopbar();
  if (state.view === "landing") renderLandingView();
  else if (state.view === "download") renderDownloadView();
  else if (state.view === "reader" && state.activeBook) renderReader();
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
  scrollTopInstant();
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
  if (typeof window !== "undefined") {
    let resizeTimer = 0;
    const reflowReaderPreservingLocator = () => {
      if (state.view !== "reader" || !state.activeBook) return;
      const savedLoc = state.readerLocator;
      const prevKey = state.fittedCacheKey;
      state.fittedCacheKey = "";
      const slides = getActiveReaderSlides(state.activeBook, isSpreadViewport());
      if (state.fittedCacheKey === prevKey) return;
      state.pageIndex = resolveSlideIndexForLocator(slides, savedLoc);
      state.activeAudioSlideIdx = null;
      renderReader();
    };
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(reflowReaderPreservingLocator, 120);
    });
    if (typeof window.matchMedia === "function") {
      const mq = window.matchMedia("(min-width: 52rem)");
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", reflowReaderPreservingLocator);
      }
    }
    if (document.fonts && typeof document.fonts.ready?.then === "function") {
      document.fonts.ready.then(() => {
        if (state.view === "reader" && state.activeBook) reflowReaderPreservingLocator();
      });
    }
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    const triggerSwReloadOnce = () => {
      try {
        if (sessionStorage.getItem("pm.sw.upgraded") === "v9") return;
        sessionStorage.setItem("pm.sw.upgraded", "v9");
      } catch {
        return;
      }
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.type === "SW_UPDATED" && event.data?.cache === "pagemaster-shell-v9") {
        triggerSwReloadOnce();
      }
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      triggerSwReloadOnce();
    });
    navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }

  fetch("/api/status")
    .then((r) => r.json())
    .then((s) => {
      state.status = s;
      const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
      const hash = typeof window !== "undefined" ? window.location.hash : "";
      const searchParams =
        typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
      const bookHashMatch = hash.match(/^#book\/([a-z0-9-]+)(?:\?(.*))?$/);
      if (bookHashMatch) {
        const params = new URLSearchParams(bookHashMatch[2] || "");
        return openBook(bookHashMatch[1], params.get("token") || "");
      }
      const wantsDownload =
        pathname === "/download" ||
        pathname === "/download/" ||
        hash === "#download" ||
        searchParams?.get("view") === "download";
      if (wantsDownload) return openDownloadView();
      const wantsApp =
        pathname === "/app" ||
        pathname === "/app/" ||
        hash === "#app" ||
        hash === "#shelf";
      if (wantsApp) {
        return loadBooksAndRender();
      }
      return openLandingView();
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
