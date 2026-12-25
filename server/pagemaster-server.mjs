#!/usr/bin/env node
/**
 * Standalone PageMaster Local / LAN Web Server (Node.js stdlib only, zero npm deps).
 * Serves `.pagemaster` v2/v3 archives to phones, tablets, iPads, Chromebooks, and desktops
 * with Range-capable audio streaming, strict security headers, opt-in LAN PIN auth,
 * and private reader notes stripped by default.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractZipEntry,
  isSafeAssetPath,
  MAX_ARCHIVE_BYTES,
  mimeForAssetPath,
  readPagemasterFile,
  readPagemasterManifest,
} from "./lib/pagemaster-zip.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_ASSET_READ = 16 * 1024 * 1024;
const SESSION_COOKIE = "pm_session";

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function parseArgs(argv) {
  const opts = {
    libraryDir: path.join(__dirname, "library"),
    port: 4177,
    lan: false,
    pin: null,
    allowUpload: false,
    includePrivateNotes: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--library" && argv[i + 1]) {
      opts.libraryDir = path.resolve(argv[++i]);
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === "--lan") {
      opts.lan = true;
    } else if (arg === "--pin" && argv[i + 1]) {
      opts.pin = String(argv[++i]).trim();
    } else if (arg === "--allow-upload") {
      opts.allowUpload = true;
    } else if (arg === "--include-private-notes") {
      opts.includePrivateNotes = true;
    }
  }
  if (opts.lan && !opts.pin) {
    opts.pin = String(crypto.randomInt(100000, 999999));
  }
  return opts;
}

function slugForFile(filename) {
  const base = filename.replace(/\.pagemaster$/i, "");
  return base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "book";
}

function parseCookies(header) {
  const map = new Map();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    map.set(k, v);
  }
  return map;
}

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'; connect-src 'self'",
  );
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function safeTimingEqual(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createPageMasterServer(options = {}) {
  const libraryDir = path.resolve(options.libraryDir ?? path.join(__dirname, "library"));
  const pin = options.pin ? String(options.pin) : null;
  const allowUpload = Boolean(options.allowUpload);
  const includePrivateNotes = Boolean(options.includePrivateNotes);
  const sessionSecret = crypto.randomBytes(32);
  const failedAuth = new Map(); // ip -> { count, resetAt }

  fs.mkdirSync(libraryDir, { recursive: true });

  function makeSessionToken() {
    const exp = Date.now() + 1000 * 60 * 60 * 12;
    const payload = `${exp}.${crypto.randomBytes(12).toString("hex")}`;
    const sig = crypto.createHmac("sha256", sessionSecret).update(payload).digest("hex");
    return `${payload}.${sig}`;
  }

  function isAuthenticated(req) {
    if (!pin) return true;
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (!token) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) return false;
    const expected = crypto
      .createHmac("sha256", sessionSecret)
      .update(`${expStr}.${nonce}`)
      .digest("hex");
    return safeTimingEqual(sig, expected);
  }

  function scanLibrary() {
    const books = new Map();
    if (!fs.existsSync(libraryDir)) return books;
    const files = fs
      .readdirSync(libraryDir)
      .filter((f) => f.toLowerCase().endsWith(".pagemaster"))
      .sort();
    for (const file of files) {
      const fullPath = path.join(libraryDir, file);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > MAX_ARCHIVE_BYTES) continue;
        const parsed = readPagemasterFile(fullPath, { includePrivateNotes });
        let slug = slugForFile(file);
        let n = 2;
        while (books.has(slug)) {
          slug = `${slugForFile(file)}-${n++}`;
        }
        books.set(slug, {
          slug,
          filename: file,
          fullPath,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          version: parsed.version,
          book: parsed.book,
          pages: parsed.pages,
          ...(parsed.reader_state ? { reader_state: parsed.reader_state } : {}),
        });
      } catch {
        // Skip invalid/corrupt archive without taking down the shelf.
      }
    }
    return books;
  }

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    try {
      // Public session status + auth endpoint
      if (pathname === "/api/status" && req.method === "GET") {
        sendJson(res, 200, {
          authRequired: Boolean(pin),
          authenticated: isAuthenticated(req),
          allowUpload,
        });
        return;
      }

      if (pathname === "/api/auth" && req.method === "POST") {
        if (!pin) {
          sendJson(res, 200, { ok: true });
          return;
        }
        const ip = req.socket.remoteAddress ?? "unknown";
        const now = Date.now();
        const rec = failedAuth.get(ip);
        if (rec && rec.resetAt > now && rec.count >= 8) {
          sendJson(res, 429, { error: "Too many attempts. Wait 60 seconds." });
          return;
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 2048) {
            sendJson(res, 413, { error: "Request too large." });
            return;
          }
          chunks.push(chunk);
        }
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          sendJson(res, 400, { error: "Invalid JSON." });
          return;
        }
        if (!safeTimingEqual(String(body.pin ?? "").trim(), pin)) {
          const next = rec && rec.resetAt > now ? rec : { count: 0, resetAt: now + 60_000 };
          next.count += 1;
          failedAuth.set(ip, next);
          sendJson(res, 401, { error: "Incorrect PIN." });
          return;
        }
        failedAuth.delete(ip);
        const token = makeSessionToken();
        res.setHeader(
          "Set-Cookie",
          `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // Gate all remaining /api/* routes when PIN is active
      if (pathname.startsWith("/api/")) {
        if (!isAuthenticated(req)) {
          sendJson(res, 401, { error: "PIN required." });
          return;
        }

        if (pathname === "/api/books" && req.method === "GET") {
          const lib = scanLibrary();
          const list = Array.from(lib.values()).map((entry) => ({
            slug: entry.slug,
            filename: entry.filename,
            version: entry.version,
            ...entry.book,
            cover_url: entry.book.cover_image
              ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${entry.book.cover_image}`
              : null,
            download_url: `/api/books/${encodeURIComponent(entry.slug)}/download`,
          }));
          sendJson(res, 200, { books: list });
          return;
        }

        const bookMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)$/);
        if (bookMatch && req.method === "GET") {
          const entry = scanLibrary().get(bookMatch[1]);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          sendJson(res, 200, {
            slug: entry.slug,
            version: entry.version,
            book: {
              ...entry.book,
              cover_url: entry.book.cover_image
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${entry.book.cover_image}`
                : null,
            },
            pages: entry.pages.map((p) => ({
              ...p,
              image_url: p.image
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${p.image}`
                : null,
              audio_url: p.audio
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${p.audio}`
                : null,
            })),
            ...(entry.reader_state ? { reader_state: entry.reader_state } : {}),
          });
          return;
        }

        const assetMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)\/asset\/(assets\/[A-Za-z0-9._-]+)$/);
        if (assetMatch && req.method === "GET") {
          const [, slug, assetPath] = assetMatch;
          if (!isSafeAssetPath(assetPath)) {
            sendJson(res, 400, { error: "Invalid asset path." });
            return;
          }
          const entry = scanLibrary().get(slug);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const loaded = readPagemasterFile(entry.fullPath, { includePrivateNotes: false });
          const meta = loaded.entries.get(assetPath);
          if (!meta) {
            sendJson(res, 404, { error: "Asset not found." });
            return;
          }
          const mime = mimeForAssetPath(assetPath);
          if (!mime) {
            sendJson(res, 415, { error: "Unsupported asset type." });
            return;
          }
          const bytes = extractZipEntry(loaded.buf, meta, MAX_ASSET_READ);
          const etag = `"${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
          res.setHeader("Accept-Ranges", "bytes");
          res.setHeader("ETag", etag);
          res.setHeader("Cache-Control", "private, max-age=3600");
          if (req.headers["if-none-match"] === etag) {
            res.writeHead(304);
            res.end();
            return;
          }

          const range = req.headers.range;
          if (range && /^bytes=\d*-\d*$/.test(range)) {
            const [sStr, eStr] = range.slice(6).split("-");
            let start = sStr ? Number(sStr) : 0;
            let end = eStr ? Number(eStr) : bytes.length - 1;
            if (start >= bytes.length || end < start || !Number.isFinite(start) || !Number.isFinite(end)) {
              res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
              res.end();
              return;
            }
            end = Math.min(end, bytes.length - 1);
            const slice = bytes.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": mime,
              "Content-Length": slice.length,
              "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
            });
            res.end(slice);
            return;
          }

          res.writeHead(200, {
            "Content-Type": mime,
            "Content-Length": bytes.length,
          });
          res.end(bytes);
          return;
        }

        const dlMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)\/download$/);
        if (dlMatch && req.method === "GET") {
          const entry = scanLibrary().get(dlMatch[1]);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const raw = fs.readFileSync(entry.fullPath);
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": raw.length,
            "Content-Disposition": `attachment; filename="${entry.filename.replace(/"/g, "")}"`,
          });
          res.end(raw);
          return;
        }

        if (pathname === "/api/upload" && req.method === "POST") {
          if (!allowUpload) {
            sendJson(res, 403, { error: "Uploads are disabled on this server." });
            return;
          }
          const chunks = [];
          let total = 0;
          for await (const chunk of req) {
            total += chunk.length;
            if (total > MAX_ARCHIVE_BYTES) {
              sendJson(res, 413, { error: "Archive exceeds 150 MiB limit." });
              return;
            }
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks);
          const manifest = readPagemasterManifest(raw, { includePrivateNotes: false });
          const safeName = `${slugForFile(manifest.book.title || "uploaded-book")}.pagemaster`;
          const dest = path.join(libraryDir, safeName);
          const tmp = `${dest}.${crypto.randomBytes(6).toString("hex")}.tmp`;
          fs.writeFileSync(tmp, raw);
          fs.renameSync(tmp, dest);
          sendJson(res, 201, { ok: true, slug: slugForFile(safeName), filename: safeName });
          return;
        }

        sendJson(res, 404, { error: "Not found." });
        return;
      }

      // Static PWA assets from server/public/
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed." });
        return;
      }
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      if (rel.includes("..") || rel.includes("\\") || rel.includes("\0")) {
        sendJson(res, 400, { error: "Invalid path." });
        return;
      }
      const target = path.resolve(PUBLIC_DIR, rel);
      if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== PUBLIC_DIR) {
        sendJson(res, 403, { error: "Forbidden." });
        return;
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        sendJson(res, 404, { error: "Not found." });
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const mime = STATIC_MIME[ext] ?? "application/octet-stream";
      const data = fs.readFileSync(target);
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": data.length,
        "Cache-Control": rel === "sw.js" ? "no-cache" : "public, max-age=300",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const host = opts.lan ? "0.0.0.0" : "127.0.0.1";
  const server = createPageMasterServer(opts);
  server.listen(opts.port, host, () => {
    console.log(`PageMaster Studio Web Server ready:`);
    console.log(`  Library: ${opts.libraryDir}`);
    console.log(`  Local:   http://127.0.0.1:${opts.port}`);
    if (opts.lan) {
      const nets = os.networkInterfaces();
      for (const addrs of Object.values(nets)) {
        for (const a of addrs ?? []) {
          if (a.family === "IPv4" && !a.internal) {
            console.log(`  LAN:     http://${a.address}:${opts.port}`);
          }
        }
      }
      console.log(`  PIN:     ${opts.pin}`);
    }
    console.log(`  Uploads: ${opts.allowUpload ? "ENABLED" : "read-only"}`);
  });
}
