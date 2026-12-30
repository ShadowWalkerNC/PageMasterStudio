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
  buildPublicDownloadZip,
  buildSafePublicationZip,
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

export function isLoopbackHost(host) {
  const normalized = String(host ?? "").trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function parseBoolEnv(val) {
  if (val === undefined || val === null) return false;
  const s = String(val).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

export function parseArgs(argv, env = process.env) {
  const railway = Boolean(env?.RAILWAY_ENVIRONMENT && String(env.RAILWAY_ENVIRONMENT).trim());
  const hasPortEnv = Boolean(env?.PORT && String(env.PORT).trim());
  const portFromEnv = hasPortEnv ? Number(env.PORT) : 4177;

  const opts = {
    libraryDir: env?.PAGEMASTER_LIBRARY_DIR
      ? path.resolve(String(env.PAGEMASTER_LIBRARY_DIR))
      : path.join(__dirname, "library"),
    downloadsDir: env?.PAGEMASTER_DOWNLOADS_DIR
      ? path.resolve(String(env.PAGEMASTER_DOWNLOADS_DIR))
      : null,
    port: Number.isFinite(portFromEnv) && portFromEnv > 0 ? portFromEnv : 4177,
    host: env?.HOST
      ? String(env.HOST).trim()
      : hasPortEnv || railway
        ? "0.0.0.0"
        : "127.0.0.1",
    lan: false,
    railway,
    pin: env?.PAGEMASTER_PIN ? String(env.PAGEMASTER_PIN).trim() : null,
    allowUpload: parseBoolEnv(env?.PAGEMASTER_ALLOW_UPLOAD),
    trustProxy: railway || parseBoolEnv(env?.PAGEMASTER_TRUST_PROXY),
    sessionSecret: env?.PAGEMASTER_SESSION_SECRET ? String(env.PAGEMASTER_SESSION_SECRET) : null,
    includePrivateNotes: false,
  };
  let explicitHost = Boolean(env?.HOST && String(env.HOST).trim());
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--library" && argv[i + 1]) {
      opts.libraryDir = path.resolve(argv[++i]);
    } else if (arg === "--downloads-dir" && argv[i + 1]) {
      opts.downloadsDir = path.resolve(argv[++i]);
    } else if (arg === "--port" && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (!Number.isFinite(p) || p <= 0 || p > 65535) {
        throw new Error("Invalid --port value.");
      }
      opts.port = p;
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = String(argv[++i]).trim();
      explicitHost = true;
    } else if (arg === "--lan") {
      opts.lan = true;
      if (!explicitHost) opts.host = "0.0.0.0";
    } else if (arg === "--pin" && argv[i + 1]) {
      opts.pin = String(argv[++i]).trim();
    } else if (arg === "--allow-upload") {
      opts.allowUpload = true;
    } else if (arg === "--trust-proxy") {
      opts.trustProxy = true;
    } else if (arg === "--include-private-notes") {
      opts.includePrivateNotes = true;
    }
  }
  if (opts.pin === "") {
    opts.pin = null;
  }
  if (opts.railway && !opts.pin) {
    throw new Error("RAILWAY_ENVIRONMENT is set without a non-empty PAGEMASTER_PIN; refusing to start unauthenticated.");
  }
  if (opts.lan && !opts.pin) {
    opts.pin = String(crypto.randomInt(100000, 999999));
  }
  if (!isLoopbackHost(opts.host) && !opts.pin) {
    throw new Error(
      `Non-loopback host binding (${opts.host}) requires a non-empty --pin or PAGEMASTER_PIN; refusing to start unauthenticated.`,
    );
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

const MAX_FAILED_AUTH_ENTRIES = 4096;

function formatSessionCookie(token, maxAge, secure) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function createPageMasterServer(options = {}) {
  const libraryDir = path.resolve(options.libraryDir ?? path.join(__dirname, "library"));
  const downloadsDir = options.downloadsDir ? path.resolve(options.downloadsDir) : null;
  const pin = options.pin ? String(options.pin) : null;
  const allowUpload = Boolean(options.allowUpload);
  const includePrivateNotes = Boolean(options.includePrivateNotes);
  const trustProxy = Boolean(options.trustProxy);
  const sessionSecret = options.sessionSecret
    ? crypto.createHash("sha256").update(String(options.sessionSecret)).digest()
    : crypto.randomBytes(32);
  const failedAuth = new Map(); // ip -> { count, resetAt }

  fs.mkdirSync(libraryDir, { recursive: true });

  const META_PATH = path.join(libraryDir, "library-meta.json");
  // Ephemeral, self-reported totals. No per-visitor records or event log.
  const releaseCounts = { downloadClick: 0, installed: 0, trouble: 0 };
  const FEEDBACK_PATH = path.join(libraryDir, "private-feedback.jsonl");
  const FALLBACK_RELEASE_META_PATH = path.join(__dirname, "release-meta.json");

  function defaultBookMeta() {
    return {
      visibility: "pin",
      allowDownload: false,
      shareToken: null,
      rightsConfirmed: false,
      rightsStatement: "",
      termsAcceptedAt: null,
      updatedAt: null,
    };
  }

  function loadLibraryMeta() {
    try {
      if (!fs.existsSync(META_PATH)) return { version: 1, books: {} };
      const parsed = JSON.parse(fs.readFileSync(META_PATH, "utf8"));
      if (!parsed || typeof parsed !== "object" || typeof parsed.books !== "object" || !parsed.books) {
        return { version: 1, books: {} };
      }
      return { version: 1, books: { ...parsed.books } };
    } catch {
      return { version: 1, books: {} };
    }
  }

  function saveLibraryMeta(metaObj) {
    const tmp = `${META_PATH}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, books: metaObj.books ?? {} }, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, META_PATH);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      throw err;
    }
  }

  function getBookMeta(slug, allMeta = loadLibraryMeta()) {
    const raw = allMeta.books?.[slug];
    if (!raw || typeof raw !== "object") return defaultBookMeta();
    const vis = raw.visibility === "public" || raw.visibility === "unlisted" ? raw.visibility : "pin";
    return {
      visibility: vis,
      allowDownload: Boolean(raw.allowDownload),
      shareToken: typeof raw.shareToken === "string" && raw.shareToken.length >= 16 ? raw.shareToken : null,
      rightsConfirmed: Boolean(raw.rightsConfirmed),
      rightsStatement: typeof raw.rightsStatement === "string" ? raw.rightsStatement.trim() : "",
      termsAcceptedAt: typeof raw.termsAcceptedAt === "string" ? raw.termsAcceptedAt : null,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    };
  }

  function extractShareToken(req, url) {
    const q = url.searchParams.get("token");
    if (q && q.trim()) return q.trim();
    const h = req.headers["x-pagemaster-token"];
    if (typeof h === "string" && h.trim()) return h.trim();
    return "";
  }

  function isAuthorizedToRead(req, url, meta) {
    if (isAuthenticated(req)) return true;
    if (meta.visibility === "public") return true;
    if (meta.visibility === "unlisted" && meta.shareToken) {
      const provided = extractShareToken(req, url);
      if (provided && safeTimingEqual(provided, meta.shareToken)) {
        return true;
      }
    }
    return false;
  }

  async function readJsonBody(req, maxBytes = 16 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Request too large.");
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      const err = new Error("Invalid JSON.");
      err.statusCode = 400;
      throw err;
    }
  }

  function isSafeReleaseFilename(name) {
    return typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name) && !name.includes("..");
  }

  function resolveDownloadFile(filename) {
    if (!downloadsDir || !isSafeReleaseFilename(filename)) return null;
    const base = path.resolve(downloadsDir);
    const candidate = path.resolve(base, filename);
    if (!candidate.startsWith(base + path.sep)) return null;
    try {
      const lstat = fs.lstatSync(candidate);
      if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
      return { path: candidate, size: lstat.size };
    } catch {
      return null;
    }
  }

  function readReleaseManifest() {
    if (downloadsDir) {
      const mf = resolveDownloadFile("release-manifest.json");
      if (mf) {
        try {
          const parsed = JSON.parse(fs.readFileSync(mf.path, "utf8"));
          if (parsed && typeof parsed === "object") return { data: parsed, staged: true };
        } catch {}
      }
    }
    try {
      if (fs.existsSync(FALLBACK_RELEASE_META_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(FALLBACK_RELEASE_META_PATH, "utf8"));
        if (parsed && typeof parsed === "object") return { data: parsed, staged: false };
      }
    } catch {}
    return null;
  }

  function loadReleaseInfo() {
    const loaded = readReleaseManifest();
    const manifest = loaded?.data ?? null;
    const isStaged = Boolean(loaded?.staged);
    const version =
      manifest && typeof manifest.version === "string" && manifest.version.trim()
        ? manifest.version.trim()
        : "0.1.0";
    const filename =
      manifest && isSafeReleaseFilename(manifest.filename) ? manifest.filename : null;
    const checksumFile =
      manifest && isSafeReleaseFilename(manifest.checksumFile) ? manifest.checksumFile : null;
    const fileInfo = isStaged && filename ? resolveDownloadFile(filename) : null;
    const checksumInfo = isStaged && checksumFile ? resolveDownloadFile(checksumFile) : null;
    const sha256 =
      manifest && typeof manifest.sha256 === "string" && /^[A-Fa-f0-9]{64}$/.test(manifest.sha256.trim())
        ? manifest.sha256.trim().toUpperCase()
        : null;
    const metaBytes =
      manifest && Number.isFinite(Number(manifest.bytes)) && Number(manifest.bytes) > 0
        ? Math.floor(Number(manifest.bytes))
        : null;
    const externalUrl =
      manifest && typeof manifest.externalUrl === "string" && /^https:\/\/github\.com\/ShadowWalkerNC\/PageMasterStudio\//.test(manifest.externalUrl.trim())
        ? manifest.externalUrl.trim()
        : null;
    const downloadUrl =
      manifest &&
      typeof manifest.downloadUrl === "string" &&
      /^https:\/\/github\.com\/ShadowWalkerNC\/PageMasterStudio\/releases\/download\/[^\s]+$/.test(
        manifest.downloadUrl.trim(),
      )
        ? manifest.downloadUrl.trim()
        : null;
    const checksumUrl =
      manifest &&
      typeof manifest.checksumUrl === "string" &&
      /^https:\/\/github\.com\/ShadowWalkerNC\/PageMasterStudio\/releases\/download\/[^\s]+$/.test(
        manifest.checksumUrl.trim(),
      )
        ? manifest.checksumUrl.trim()
        : null;

    const isInstaller = filename === "PageMasterStudio-" + version + "-windows-x64-setup.exe";
    const windowsPackage =
      fileInfo && filename && sha256
        ? {
            available: true,
            filename,
            url: `/downloads/${encodeURIComponent(filename)}`,
            sha256,
            bytes: fileInfo.size,
            checksumUrl: checksumInfo ? `/downloads/${encodeURIComponent(checksumFile)}` : null,
            checksumFile: checksumInfo ? checksumFile : null,
            requirements:
              "Windows 10/11 (x64) with Microsoft Edge WebView2 Runtime (preinstalled on Windows 11). Zero developer tools required.",
          }
        : downloadUrl && filename && sha256 && metaBytes
          ? {
              available: true,
              filename,
              url: downloadUrl,
              sha256,
              bytes: metaBytes,
              checksumUrl,
              checksumFile: checksumUrl ? checksumFile : null,
              externalUrl,
              hostedOn: "github-releases",
              requirements:
                "Windows 10/11 (x64) with Microsoft Edge WebView2 Runtime (preinstalled on Windows 11). Zero developer tools required.",
            }
          : sha256 && filename
            ? {
                available: false,
                filename,
                sha256,
                bytes: metaBytes,
                externalUrl,
                reason:
                  "Verified checksum published below; binary archive is not staged on this server instance yet.",
                requirements:
                  "Windows 10/11 (x64) with Microsoft Edge WebView2 Runtime (preinstalled on Windows 11). Zero developer tools required.",
              }
            : {
                available: false,
                reason: "No Windows package is staged on this server instance yet.",
              };
    return {
      version,
      platforms: {
        windows_x64_portable: isInstaller
          ? { available: false, reason: "This release ships as a Windows installer." }
          : windowsPackage,
        windows_installer: isInstaller
          ? { ...windowsPackage, signed: false, freshOnly: true }
          : { available: false, reason: "No Windows installer in this release." },
        macos: {
          available: false,
          reason: "Desktop build not yet packaged; use this web reader in Safari/Chrome.",
        },
        linux: {
          available: false,
          reason: "Desktop build not yet packaged; use this web reader in any modern browser.",
        },
        mobile: {
          available: false,
          reason:
            "Native Android/iOS apps deferred; install this web reader as a PWA on phones and tablets.",
        },
      },
      honestNotes: {
        authModel:
          "Optional web server uses a single shared PIN for explicit .pagemaster export/upload (not per-user accounts or automatic sync).",
        dictation:
          "Desktop supports local microphone narration recording (MediaRecorder) and local Kokoro voice-over; offline speech-to-text dictation is not implemented.",
      },
    };
  }

  function clientIp(req) {
    if (trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string" && xff.trim()) {
        const first = xff.split(",")[0].trim();
        if (first) return first;
      }
      const xri = req.headers["x-real-ip"];
      if (typeof xri === "string" && xri.trim()) {
        return xri.trim();
      }
    }
    return req.socket?.remoteAddress ?? "unknown";
  }

  function isHttps(req) {
    if (req.socket?.encrypted) return true;
    if (trustProxy) {
      const proto = req.headers["x-forwarded-proto"];
      if (typeof proto === "string") {
        const first = proto.split(",")[0].trim().toLowerCase();
        if (first === "https") return true;
      }
    }
    return false;
  }

  function pruneFailedAuth(now) {
    for (const [k, v] of failedAuth) {
      if (v.resetAt <= now) failedAuth.delete(k);
    }
    while (failedAuth.size >= MAX_FAILED_AUTH_ENTRIES) {
      const oldestKey = failedAuth.keys().next().value;
      if (oldestKey === undefined) break;
      failedAuth.delete(oldestKey);
    }
  }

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

  // These three admitted editions contain the original cover as an interior
  // plate. Never infer a cover from the first illustration or change the ZIP.
  const coverPlates = new Map([
    ["pg-46-public-illustrated-1", {
      file: "assets/pg46-art-0001.jpg", caption: "A Christmas Carol, 1843 first-edition cover",
      sha256: "5c6250447a3b1b65d5c4667d9d5fab4af52701531ca463cda87068a9fa2edd97",
    }],
    ["pg-74-public-illustrated-1", {
      file: "assets/pg74-art-0001.jpg", caption: "Blue and gold cover of The Adventures of Tom Sawyer",
      sha256: "3462846b5d6e7d157aee1176ba2ad0b4c51da0970ff9e6099127ef336bfa9bc2",
    }],
    ["pg-70841-public-illustrated", {
      file: "assets/pg70841-art-001.jpg", caption: "Robinson Crusoe, 1920 illustrated edition cover",
      sha256: "b73ca17d62ec5f8328cc70e354dee44f0ad12cd7d93001ea17b26330b528d97a",
    }],
  ]);

  function verifiedPlate(parsed) {
    const plate = coverPlates.get(parsed.book.id);
    if (!plate || parsed.book.cover_image || !parsed.pages.some((page) => page.image === plate.file)) return null;
    const entry = parsed.entries.get(plate.file);
    if (!entry) return null;
    try {
      const bytes = extractZipEntry(parsed.buf, entry, 512 * 1024);
      return crypto.createHash("sha256").update(bytes).digest("hex") === plate.sha256 ? plate : null;
    } catch {
      return null;
    }
  }

  function displayBook(entry, meta) {
    const plate = meta.visibility === "public" && entry.plate;
    return plate
      ? { ...entry.book, cover_image: plate.file, cover_alt: plate.caption }
      : entry.book;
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
          plate: verifiedPlate(parsed),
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

    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      // Unauthenticated health check for Railway / load balancers
      if (pathname === "/api/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }

      // Public release metadata (no PIN required, never exposes private library data)
      if (pathname === "/api/release" && req.method === "GET") {
        sendJson(res, 200, loadReleaseInfo());
        return;
      }

      if (pathname === "/api/release/signal" && req.method === "POST") {
        if (url.search || !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "") ||
            (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
          sendJson(res, 400, { error: "Expected a same-site JSON signal." });
          return;
        }
        let input;
        try {
          input = await readJsonBody(req, 128);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { error: "Invalid signal." });
          return;
        }
        if (input?.consent !== true || Object.keys(input).length !== 2 ||
            typeof input.event !== "string" || !Object.hasOwn(releaseCounts, input.event)) {
          sendJson(res, 400, { error: "Choose one event and consent." });
          return;
        }
        releaseCounts[input.event] += 1;
        sendJson(res, 200, { ok: true });
        return;
      }

      // Public download route for explicitly manifested release artifacts only
      if (pathname.startsWith("/downloads/")) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "Method not allowed." });
          return;
        }
        const rawName = pathname.slice("/downloads/".length);
        if (
          !rawName ||
          rawName.includes("/") ||
          rawName.includes("\\") ||
          rawName.includes("\0") ||
          rawName.includes("..")
        ) {
          sendJson(res, 400, { error: "Invalid download filename." });
          return;
        }
        if (!isSafeReleaseFilename(rawName)) {
          sendJson(res, 400, { error: "Invalid download filename." });
          return;
        }
        const release = loadReleaseInfo();
        const { windows_installer, windows_x64_portable } = release.platforms;
        const allowed = new Set();
        for (const pkg of [windows_installer, windows_x64_portable]) {
          if (!pkg.available || !pkg.url.startsWith("/downloads/")) continue;
          allowed.add(pkg.filename);
          if (pkg.checksumFile) allowed.add(pkg.checksumFile);
        }
        if (!allowed.has(rawName)) {
          sendJson(res, 404, { error: "Release artifact not found." });
          return;
        }
        const fileInfo = resolveDownloadFile(rawName);
        if (!fileInfo) {
          sendJson(res, 404, { error: "Release artifact not found." });
          return;
        }
        const isText = rawName.toLowerCase().endsWith(".txt");
        res.writeHead(200, {
          "Content-Type": isText ? "text/plain; charset=utf-8" : "application/octet-stream",
          "Content-Length": fileInfo.size,
          "Content-Disposition": `attachment; filename="${rawName.replace(/"/g, "")}"`,
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = fs.createReadStream(fileInfo.path);
        stream.on("error", () => {
          if (!res.headersSent) sendJson(res, 500, { error: "Could not read release artifact." });
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }

      // Public session status + auth / logout endpoints
      if (pathname === "/api/status" && req.method === "GET") {
        const allMeta = loadLibraryMeta();
        const lib = scanLibrary();
        let publicBookCount = 0;
        for (const slug of lib.keys()) {
          if (getBookMeta(slug, allMeta).visibility === "public") publicBookCount += 1;
        }
        sendJson(res, 200, {
          authRequired: Boolean(pin),
          authenticated: isAuthenticated(req),
          allowUpload,
          publicBookCount,
        });
        return;
      }

      if (pathname === "/api/logout" && req.method === "POST") {
        res.setHeader("Set-Cookie", formatSessionCookie("", 0, isHttps(req)));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/auth" && req.method === "POST") {
        if (!pin) {
          sendJson(res, 200, { ok: true });
          return;
        }
        const ip = clientIp(req);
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
          if (!failedAuth.has(ip)) {
            pruneFailedAuth(now);
          }
          failedAuth.set(ip, next);
          sendJson(res, 401, { error: "Incorrect PIN." });
          return;
        }
        failedAuth.delete(ip);
        const token = makeSessionToken();
        res.setHeader("Set-Cookie", formatSessionCookie(token, 43200, isHttps(req)));
        sendJson(res, 200, { ok: true });
        return;
      }

      // Remaining /api/* routes apply explicit per-title authorization (public / unlisted token / PIN)
      if (pathname.startsWith("/api/")) {
        const ownerAuthed = isAuthenticated(req);

        if (pathname === "/api/books" && req.method === "GET") {
          const lib = scanLibrary();
          const allMeta = loadLibraryMeta();
          const list = [];
          for (const entry of lib.values()) {
            const meta = getBookMeta(entry.slug, allMeta);
            if (!ownerAuthed && meta.visibility !== "public") continue;
            const shareQuery =
              meta.visibility === "unlisted" && meta.shareToken && ownerAuthed
                ? `?token=${encodeURIComponent(meta.shareToken)}`
                : "";
            const book = displayBook(entry, meta);
            list.push({
              slug: entry.slug,
              filename: entry.filename,
              version: entry.version,
              ...book,
              visibility: meta.visibility,
              allowDownload: meta.allowDownload,
              ...(ownerAuthed
                ? {
                    shareToken: meta.shareToken,
                    shareUrl:
                      meta.visibility === "unlisted" && meta.shareToken
                        ? `/#book/${encodeURIComponent(entry.slug)}${shareQuery}`
                        : null,
                    rightsConfirmed: meta.rightsConfirmed,
                    rightsStatement: meta.rightsStatement,
                    termsAcceptedAt: meta.termsAcceptedAt,
                  }
                : {}),
              cover_url: book.cover_image
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${book.cover_image}`
                : null,
              download_url:
                meta.allowDownload
                  ? `/api/books/${encodeURIComponent(entry.slug)}/download`
                  : null,
            });
          }
          sendJson(res, 200, { books: list });
          return;
        }

        const accessMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)\/access$/);
        if (accessMatch && req.method === "PATCH") {
          if (!ownerAuthed) {
            sendJson(res, 401, { error: "PIN required." });
            return;
          }
          if (!allowUpload) {
            sendJson(res, 403, { error: "Book management is disabled on this server." });
            return;
          }
          const slug = accessMatch[1];
          const entry = scanLibrary().get(slug);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          let body;
          try {
            body = await readJsonBody(req, 8192);
          } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return;
          }
          const allMeta = loadLibraryMeta();
          const current = getBookMeta(slug, allMeta);
          const nextVis =
            body.visibility === undefined ? current.visibility : String(body.visibility).trim();
          if (nextVis !== "pin" && nextVis !== "unlisted" && nextVis !== "public") {
            sendJson(res, 400, { error: "visibility must be 'pin', 'unlisted', or 'public'." });
            return;
          }
          const rightsConfirmed =
            body.rightsConfirmed === undefined ? current.rightsConfirmed : Boolean(body.rightsConfirmed);
          const termsAccepted =
            body.termsAccepted === undefined ? Boolean(current.termsAcceptedAt) : Boolean(body.termsAccepted);
          const rightsStatement =
            body.rightsStatement === undefined
              ? current.rightsStatement
              : String(body.rightsStatement ?? "").trim().slice(0, 500);
          if ((nextVis === "public" || nextVis === "unlisted") && (!rightsConfirmed || !termsAccepted || rightsStatement.length < 5)) {
            sendJson(res, 400, {
              error:
                "Rights confirmation, terms acceptance, and a brief rights statement (5+ characters) are required before publishing or sharing an unlisted link.",
            });
            return;
          }
          const allowDownload =
            body.allowDownload === undefined ? current.allowDownload : Boolean(body.allowDownload);
          let shareToken = current.shareToken;
          if (nextVis === "unlisted") {
            if (!shareToken || body.rotateToken === true) {
              shareToken = crypto.randomBytes(12).toString("hex");
            }
          } else if (nextVis === "pin") {
            shareToken = null;
          }
          const nextMeta = {
            visibility: nextVis,
            allowDownload,
            shareToken,
            rightsConfirmed,
            rightsStatement,
            termsAcceptedAt:
              termsAccepted ? current.termsAcceptedAt || new Date().toISOString() : null,
            updatedAt: new Date().toISOString(),
          };
          allMeta.books[slug] = nextMeta;
          saveLibraryMeta(allMeta);
          sendJson(res, 200, {
            ok: true,
            slug,
            ...nextMeta,
            shareUrl:
              nextMeta.visibility === "unlisted" && nextMeta.shareToken
                ? `/#book/${encodeURIComponent(slug)}?token=${encodeURIComponent(nextMeta.shareToken)}`
                : null,
          });
          return;
        }

        const feedbackPostMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)\/feedback$/);
        if (feedbackPostMatch && req.method === "POST") {
          const slug = feedbackPostMatch[1];
          const entry = scanLibrary().get(slug);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const meta = getBookMeta(slug);
          if (!isAuthorizedToRead(req, url, meta)) {
            sendJson(res, meta.visibility === "unlisted" ? 403 : 401, {
              error: "Authorization required to send feedback for this book.",
            });
            return;
          }
          let body;
          try {
            body = await readJsonBody(req, 8192);
          } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return;
          }
          const message = String(body.message ?? "").trim();
          if (!message || message.length > 1000) {
            sendJson(res, 400, { error: "Feedback message must be 1 to 1000 characters." });
            return;
          }
          const rawPage = body.pageNumber;
          const pageNumber =
            rawPage === undefined || rawPage === null || rawPage === ""
              ? null
              : Number.isInteger(Number(rawPage)) && Number(rawPage) >= 1 && Number(rawPage) <= 500
                ? Number(rawPage)
                : null;
          const senderLabel = String(body.senderLabel ?? "").trim().slice(0, 60);
          const item = {
            id: crypto.randomBytes(8).toString("hex"),
            slug,
            title: entry.book.title,
            pageNumber,
            senderLabel,
            message,
            createdAt: new Date().toISOString(),
          };
          fs.appendFileSync(FEEDBACK_PATH, JSON.stringify(item) + "\n", "utf8");
          sendJson(res, 201, { ok: true, id: item.id });
          return;
        }

        if (pathname === "/api/feedback" && req.method === "GET") {
          if (!ownerAuthed) {
            sendJson(res, 401, { error: "PIN required." });
            return;
          }
          let items = [];
          try {
            if (fs.existsSync(FEEDBACK_PATH)) {
              const lines = fs
                .readFileSync(FEEDBACK_PATH, "utf8")
                .split(/\r?\n/)
                .filter((l) => l.trim().length > 0);
              items = lines
                .slice(-200)
                .reverse()
                .map((l) => {
                  try {
                    return JSON.parse(l);
                  } catch {
                    return null;
                  }
                })
                .filter(Boolean);
            }
          } catch {}
          sendJson(res, 200, { feedback: items, releaseCounts });
          return;
        }

        const bookMatch = pathname.match(/^\/api\/books\/([a-z0-9-]+)$/);
        if (bookMatch && req.method === "GET") {
          const slug = bookMatch[1];
          const entry = scanLibrary().get(slug);
          if (!entry) {
            if (!ownerAuthed) {
              sendJson(res, 401, { error: "PIN required." });
              return;
            }
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const meta = getBookMeta(slug);
          if (!isAuthorizedToRead(req, url, meta)) {
            sendJson(res, meta.visibility === "unlisted" ? 403 : 401, {
              error: meta.visibility === "unlisted" ? "Valid share link token required." : "PIN required.",
            });
            return;
          }
          const book = displayBook(entry, meta);
          const tokenSuffix =
            !ownerAuthed && meta.visibility === "unlisted" && meta.shareToken
              ? `?token=${encodeURIComponent(meta.shareToken)}`
              : "";
          sendJson(res, 200, {
            slug: entry.slug,
            version: entry.version,
            visibility: meta.visibility,
            allowDownload: meta.allowDownload,
            book: {
              ...book,
              cover_url: book.cover_image
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${book.cover_image}${tokenSuffix}`
                : null,
            },
            pages: entry.pages.map((p) => ({
              ...p,
              image_url: p.image
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${p.image}${tokenSuffix}`
                : null,
              audio_url: p.audio
                ? `/api/books/${encodeURIComponent(entry.slug)}/asset/${p.audio}${tokenSuffix}`
                : null,
            })),
            ...(entry.reader_state && ownerAuthed ? { reader_state: entry.reader_state } : {}),
          });
          return;
        }

        if (bookMatch && req.method === "DELETE") {
          if (!ownerAuthed) {
            sendJson(res, 401, { error: "PIN required." });
            return;
          }
          if (!allowUpload) {
            sendJson(res, 403, { error: "Book management is disabled on this server." });
            return;
          }
          const slug = bookMatch[1];
          const entry = scanLibrary().get(slug);
          if (!entry) {
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          fs.unlinkSync(entry.fullPath);
          const allMeta = loadLibraryMeta();
          if (allMeta.books[slug]) {
            delete allMeta.books[slug];
            saveLibraryMeta(allMeta);
          }
          sendJson(res, 200, { ok: true, deleted: slug });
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
            if (!ownerAuthed) {
              sendJson(res, 401, { error: "PIN required." });
              return;
            }
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const metaBook = getBookMeta(slug);
          if (!isAuthorizedToRead(req, url, metaBook)) {
            sendJson(res, metaBook.visibility === "unlisted" ? 403 : 401, {
              error: "Authorization required.",
            });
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
          if (range) {
            if (bytes.length === 0) {
              res.writeHead(416, { "Content-Range": "bytes */0" });
              res.end();
              return;
            }
            if (/^bytes=\d*-\d*$/.test(range)) {
              const [sStr, eStr] = range.slice(6).split("-");
              let start;
              let end;
              if (sStr === "" && eStr === "") {
                res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
                res.end();
                return;
              } else if (sStr === "") {
                const suffix = Number(eStr);
                if (!Number.isFinite(suffix) || suffix <= 0) {
                  res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
                  res.end();
                  return;
                }
                start = Math.max(0, bytes.length - suffix);
                end = bytes.length - 1;
              } else {
                start = Number(sStr);
                end = eStr ? Math.min(bytes.length - 1, Number(eStr)) : bytes.length - 1;
                if (!Number.isFinite(start) || !Number.isFinite(end) || start >= bytes.length || start > end) {
                  res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
                  res.end();
                  return;
                }
              }
              const slice = bytes.subarray(start, end + 1);
              res.writeHead(206, {
                "Content-Type": mime,
                "Content-Length": slice.length,
                "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
              });
              res.end(slice);
              return;
            }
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
          const slug = dlMatch[1];
          const entry = scanLibrary().get(slug);
          if (!entry) {
            if (!ownerAuthed) {
              sendJson(res, 401, { error: "PIN required." });
              return;
            }
            sendJson(res, 404, { error: "Book not found." });
            return;
          }
          const metaBook = getBookMeta(slug);
          if (!isAuthorizedToRead(req, url, metaBook)) {
            sendJson(res, metaBook.visibility === "unlisted" ? 403 : 401, {
              error: "Authorization required.",
            });
            return;
          }
          if (!metaBook.allowDownload) {
            sendJson(res, 403, { error: "Downloads are disabled by the book owner." });
            return;
          }
          const rawDisk = fs.readFileSync(entry.fullPath);
          const payload = includePrivateNotes ? rawDisk
            : metaBook.visibility === "public" ? buildPublicDownloadZip(rawDisk)
            : buildSafePublicationZip(rawDisk);
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": payload.length,
            "Content-Disposition": `attachment; filename="${entry.filename.replace(/"/g, "")}"`,
            "Cache-Control": "no-store",
          });
          res.end(payload);
          return;
        }

        if (pathname === "/api/upload" && req.method === "POST") {
          if (!ownerAuthed) {
            sendJson(res, 401, { error: "PIN required." });
            return;
          }
          if (!allowUpload) {
            sendJson(res, 403, { error: "Uploads are disabled on this server." });
            return;
          }
          const contentLenHeader = req.headers["content-length"];
          if (contentLenHeader !== undefined) {
            const declaredLen = Number(contentLenHeader);
            if (!Number.isFinite(declaredLen) || declaredLen < 0) {
              sendJson(res, 400, { error: "Invalid Content-Length header." });
              return;
            }
            if (declaredLen > MAX_ARCHIVE_BYTES) {
              sendJson(res, 413, { error: "Archive exceeds 150 MiB limit." });
              return;
            }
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
          const sanitized = !includePrivateNotes;
          const payloadToStore = sanitized ? buildSafePublicationZip(raw) : raw;
          const replaceParam = url.searchParams.get("replace");
          const replaceHeader = String(req.headers["x-pagemaster-replace"] ?? "").trim().toLowerCase();
          const allowReplace =
            replaceParam === "1" ||
            replaceParam === "true" ||
            replaceHeader === "1" ||
            replaceHeader === "true";
          const targetSlug = slugForFile(manifest.book.title || "uploaded-book");
          const safeName = `${targetSlug}.pagemaster`;
          const dest = path.join(libraryDir, safeName);
          const existingLib = scanLibrary();
          const existingEntry = existingLib.get(targetSlug);
          const fileExists = fs.existsSync(dest);
          if ((existingEntry || fileExists) && !allowReplace) {
            sendJson(res, 409, {
              error: `A book with slug "${targetSlug}" already exists. Pass ?replace=1 to overwrite.`,
              slug: targetSlug,
            });
            return;
          }
          const tmp = `${dest}.${crypto.randomBytes(6).toString("hex")}.tmp`;
          try {
            fs.writeFileSync(tmp, payloadToStore);
            fs.renameSync(tmp, dest);
          } catch (writeErr) {
            try {
              if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
            } catch {}
            throw writeErr;
          }
          if (existingEntry && path.resolve(existingEntry.fullPath) !== path.resolve(dest)) {
            try {
              fs.unlinkSync(existingEntry.fullPath);
            } catch {}
          }
          sendJson(res, existingEntry || fileExists ? 200 : 201, {
            ok: true,
            slug: targetSlug,
            filename: safeName,
            replaced: Boolean(existingEntry || fileExists),
            sanitized,
          });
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
      const policyPath = /^\/(privacy|terms|telemetry)\/?$/.exec(pathname);
      const rel = policyPath ? policyPath[1] + ".html" :
        pathname === "/" ||
        pathname === "/app" ||
        pathname === "/app/" ||
        pathname === "/download" ||
        pathname === "/download/"
          ? "index.html"
          : pathname.replace(/^\/+/, "");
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
      const isShellAsset =
        rel === "index.html" ||
        rel === "app.js" ||
        rel === "style.css" ||
        rel === "sw.js" ||
        rel === "manifest.webmanifest";
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": data.length,
        "Cache-Control": isShellAsset ? "no-cache, must-revalidate" : "public, max-age=300",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Startup configuration error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const server = createPageMasterServer(opts);
  server.listen(opts.port, opts.host, () => {
    console.log(`PageMaster Studio Web Server ready:`);
    console.log(`  Library: ${opts.libraryDir}`);
    console.log(`  Bind:    ${opts.host}:${opts.port}`);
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
    }
    if (opts.pin && !opts.railway) {
      console.log(`  PIN:     ${opts.pin}`);
    } else if (opts.pin) {
      console.log(`  PIN:     [configured]`);
    }
    console.log(`  Proxy:   ${opts.trustProxy ? "trusted" : "direct"}`);
    console.log(`  Uploads: ${opts.allowUpload ? "ENABLED" : "read-only"}`);
  });
}
