const SHELL_CACHE = "pagemaster-shell-v7";
const SHELL_ASSETS = ["/", "/app", "/style.css", "/app.js", "/manifest.webmanifest", "/icon.svg"];

async function purgeBookCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys.filter((k) => k.startsWith("pagemaster-book-")).map((k) => caches.delete(k)),
  );
}

function isCacheableBookRead(pathname) {
  return (
    /^\/api\/books\/[a-z0-9-]+$/.test(pathname) ||
    /^\/api\/books\/[a-z0-9-]+\/asset\/assets\/[A-Za-z0-9._-]+$/.test(pathname)
  );
}

function isCacheableShellPath(pathname) {
  return (
    SHELL_ASSETS.includes(pathname) ||
    pathname === "/download" ||
    pathname === "/index.html" ||
    pathname.startsWith("/screenshots/")
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && !k.startsWith("pagemaster-book-"))
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim())
      .then(async () => {
        const clients = await self.clients.matchAll({ type: "window" });
        for (const client of clients) {
          client.postMessage({ type: "SW_UPDATED", cache: SHELL_CACHE });
        }
      }),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "EVICT_BOOK" && typeof data.slug === "string" && data.slug) {
    event.waitUntil(caches.delete(`pagemaster-book-${data.slug}`));
  } else if (data.type === "PURGE_BOOK_CACHES") {
    event.waitUntil(purgeBookCaches());
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept range requests (let browser stream audio chunks directly when online).
  if (req.headers.has("range")) return;

  // Never cache release package downloads.
  if (url.pathname.startsWith("/downloads/")) return;

  if (url.pathname.startsWith("/api/")) {
    // Non-cacheable auth/status/list/download API routes are strictly network-only.
    if (!isCacheableBookRead(url.pathname)) {
      event.respondWith(
        fetch(req).catch(
          () =>
            new Response(JSON.stringify({ error: "Offline" }), {
              status: 503,
              headers: { "Content-Type": "application/json; charset=utf-8" },
            }),
        ),
      );
      return;
    }

    // Protected/book API reads are strictly network-first. Never return cached data on 401/403.
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          if (res.status === 401 || res.status === 403) {
            await purgeBookCaches();
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => {
            if (cached) return cached;
            return new Response(JSON.stringify({ error: "Offline" }), {
              status: 503,
              headers: { "Content-Type": "application/json; charset=utf-8" },
            });
          }),
        ),
    );
    return;
  }

  // Shell & static assets are network-first so returning profiles always receive updates without clearing storage.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && isCacheableShellPath(url.pathname)) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === "navigate") return caches.match("/");
          return new Response("Offline", { status: 503 });
        }),
      ),
  );
});
