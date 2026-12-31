import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractZipEntry, buildPublicDownloadZip, buildSafePublicationZip, buildZipBuffer, MAX_ARCHIVE_BYTES, readPagemasterManifest } from "./lib/pagemaster-zip.mjs";
import { createPageMasterServer, isLoopbackHost, parseArgs } from "./pagemaster-server.mjs";
import { runUploadCli, validateUploadFilePath } from "./pagemaster-upload.mjs";
import {
  buildReaderSlides,
  canSaveBookOffline,
  computeSpreadView,
  hasSharedSpreadIllustration,
  isHeadingOrSectionLabel,
  locatorFromSlide,
  pageSliceTag,
  parseStoryBlocks,
  planPageContinuationSlices,
  purgeAllBookCaches,
  resolveSlideIndexForLocator,
  shouldWrapPageIllustration,
  splitPageTextIntoTwo,
} from "./public/app.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Minimal valid 1x1 PNG buffers (two distinct byte sequences for fixture testing).
const PNG_ONE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_TWO = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function makeTestWav(samples = 1200, sampleRate = 24000) {
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i / 12) * 8000), 44 + i * 2);
  }
  return buf;
}

function makeSyntheticRichArchive() {
  const wav = makeTestWav(1200, 24000);
  const manifest = {
    format: "pagemaster-archive",
    version: 3,
    book: {
      id: "syn-lantern-garden",
      title: "Lantern Garden Fixture",
      author: "Synthetic QA",
      age_band: "4-7",
      trim: "square-8x8",
      cover_color: "#2a5c4f",
      cover_image: "assets/cover.png",
      cover_alt: "Minimal synthetic cover",
      dedication: "For portable automated testing.",
      credits: "Synthetic in-repo fixture.",
    },
    pages: [
      {
        id: "p1",
        text: "A quiet lantern glowed by the garden gate.",
        layout: "art-top",
        image: "assets/p1.png",
        image_alt: "Shared spread left",
        caption: "Page one caption",
        image_fit: "cover",
        audio: "assets/p1-audio.wav",
      },
      {
        id: "p2",
        text: "Beside the path stood an empty bench.",
        layout: "art-top",
        image: "assets/p2.png", // Distinct filename, IDENTICAL bytes to p1.png!
        image_alt: "Shared spread right",
        caption: "",
        image_fit: "cover",
        audio: null,
      },
      {
        id: "p3",
        text: "A second scene under the stars.",
        layout: "art-top",
        image: "assets/p3.png",
        image_alt: "Distinct scene",
        caption: "",
        image_fit: "contain",
        audio: null,
      },
      {
        id: "p4",
        text: "The garden slept peacefully.",
        layout: "text-only",
        image: null,
        image_alt: "",
        caption: "",
        image_fit: "contain",
        audio: null,
      },
    ],
    reader_state: [{ page_id: "p1", note: "PRIVATE_QA_NOTE", ink_json: "{\"strokes\":[[0,0]]}" }],
    sidecar: {
      book_studio_config: { prompt: "SECRET_STUDIO_PROMPT" },
      page_scene_prompts: [{ page_id: "p1", prompt_text: "SECRET_SCENE_PROMPT" }],
      review_artwork_assignments: [{ asset_id: "priv-1", note: "PRIVATE_ASSIGNMENT" }],
      review_scene_references: [{ asset_id: "priv-2", note: "PRIVATE_REFERENCE" }],
      narration_meta: [
        {
          page_id: "p1",
          voice_name: "kokoro:af_heart",
          text_sha256: "deadbeef",
          timings_json: JSON.stringify({
            mode: "exact",
            cues: [{ i: 0, s: 0, e: 200 }],
          }),
        },
      ],
    },
  };
  return buildZipBuffer([
    { name: "manifest.json", data: JSON.stringify(manifest) },
    { name: "assets/cover.png", data: PNG_ONE },
    { name: "assets/p1.png", data: PNG_ONE },
    { name: "assets/p2.png", data: PNG_ONE },
    { name: "assets/p3.png", data: PNG_TWO },
    { name: "assets/p1-audio.wav", data: wav },
  ]);
}

function makeSyntheticArchive(title, author = "Test Author", pageText = "Hello world.") {
  const manifest = {
    format: "pagemaster-archive",
    version: 3,
    book: {
      id: `book-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title,
      author,
      age_band: "5-7",
      trim: "square-8x8",
      cover_color: "#8c3f1d",
    },
    pages: [
      {
        id: "p1",
        text: pageText,
        layout: "text-only",
      },
    ],
    reader_state: [{ page_id: "p1", note: "PRIVATE_SYNTHETIC_NOTE" }],
  };
  return buildZipBuffer([{ name: "manifest.json", data: JSON.stringify(manifest) }]);
}

async function startTestServer(options) {
  const server = createPageMasterServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

test("rejects malformed or traversal ZIP buffers", () => {
  assert.throws(() => readPagemasterManifest(Buffer.from("not a zip")));
  assert.throws(() => readPagemasterManifest(Buffer.alloc(32)));
});

test("serves portable synthetic .pagemaster v3 archive with Range audio, strips private notes/sidecars on JSON & download, and enforces LAN PIN auth", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-srv-test-"));
  fs.writeFileSync(path.join(libDir, "lantern-garden-fixture.pagemaster"), makeSyntheticRichArchive());

  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "246810",
    allowUpload: false,
  });

  try {
    // 1. PWA shell + manifest + service worker served cleanly with strict headers.
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("content-security-policy")?.includes("default-src 'self'"));
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /<title>PageMaster Studio<\/title>/);
    assert.match(htmlBody, /<h1>PageMaster Studio<\/h1>/);

    const maniRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(maniRes.status, 200);
    const maniJson = await maniRes.json();
    assert.equal(maniJson.name, "PageMaster Studio");
    assert.equal(maniJson.short_name, "PageMaster Studio");

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);

    // 2. Unauthenticated health check succeeds; anonymous /api/books returns ONLY public titles (empty for PIN-only).
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    const anonList = await fetch(`${base}/api/books`);
    assert.equal(anonList.status, 200);
    assert.deepEqual((await anonList.json()).books, []);
    assert.equal((await fetch(`${base}/api/books/lantern-garden-fixture`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/auth`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: "000000" }),
        })
      ).status,
      401,
    );

    // 3. Correct PIN issues HttpOnly session cookie (without Secure over plain HTTP).
    const authRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "246810" }),
    });
    assert.equal(authRes.status, 200);
    const rawSetCookie = authRes.headers.get("set-cookie") ?? "";
    assert.ok(!rawSetCookie.includes("; Secure"));
    const cookie = rawSetCookie.split(";")[0];
    assert.ok(cookie?.startsWith("pm_session="));
    const headers = { Cookie: cookie };

    // 4. Book list and manifest served cleanly; PRIVATE_QA_NOTE and studio sidecars stripped!
    const listRes = await fetch(`${base}/api/books`, { headers });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.books.length, 1);
    assert.equal(listData.books[0].title, "Lantern Garden Fixture");
    assert.equal(listData.books[0].has_audio, true);

    const bookRes = await fetch(`${base}/api/books/${listData.books[0].slug}`, { headers });
    assert.equal(bookRes.status, 200);
    const rawBookText = await bookRes.text();
    for (const secret of [
      "PRIVATE_QA_NOTE",
      "SECRET_STUDIO_PROMPT",
      "SECRET_SCENE_PROMPT",
      "PRIVATE_ASSIGNMENT",
      "PRIVATE_REFERENCE",
    ]) {
      assert.ok(!rawBookText.includes(secret), `Private field leaked in JSON: ${secret}`);
    }
    const bookData = JSON.parse(rawBookText);
    assert.equal(bookData.version, 3);
    assert.equal(bookData.pages.length, 4);
    assert.ok(bookData.pages[0].audio_url);
    assert.equal(bookData.pages[0].image_sha256, bookData.pages[1].image_sha256);
    assert.notEqual(bookData.pages[0].image_sha256, bookData.pages[2].image_sha256);

    // 4b. Download is disabled by default (separate owner permission -> 403).
    const dlBlocked = await fetch(`${base}/api/books/${listData.books[0].slug}/download`, { headers });
    assert.equal(dlBlocked.status, 403);
    // Explicitly enable allowDownload via library-meta.json to verify safe sanitized publication ZIP
    fs.writeFileSync(
      path.join(libDir, "library-meta.json"),
      JSON.stringify({
        version: 1,
        books: {
          [listData.books[0].slug]: {
            visibility: "pin",
            allowDownload: true,
            rightsConfirmed: true,
            rightsStatement: "Synthetic test fixture",
            termsAcceptedAt: new Date().toISOString(),
          },
        },
      }),
      "utf8",
    );
    const dlRes = await fetch(`${base}/api/books/${listData.books[0].slug}/download`, { headers });
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const dlStr = dlBuf.toString("latin1");
    for (const secret of [
      "PRIVATE_QA_NOTE",
      "SECRET_STUDIO_PROMPT",
      "SECRET_SCENE_PROMPT",
      "PRIVATE_ASSIGNMENT",
      "PRIVATE_REFERENCE",
      "reader_state",
      "book_studio_config",
      "page_scene_prompts",
      "review_artwork_assignments",
      "review_scene_references",
    ]) {
      assert.ok(!dlStr.includes(secret), `Private field leaked in downloaded ZIP: ${secret}`);
    }
    const reparsed = readPagemasterManifest(dlBuf, { includePrivateNotes: true });
    assert.equal(reparsed.book.title, "Lantern Garden Fixture");
    assert.equal(reparsed.pages.length, 4);
    assert.equal(reparsed.reader_state, undefined);
    assert.deepEqual(reparsed.pages[0].timings?.cues, [{ i: 0, s: 0, e: 200 }]);

    // 5. Audio asset supports HTTP 206 Partial Content (Range header for iOS Safari seeking).
    const rangeRes = await fetch(`${base}${bookData.pages[0].audio_url}`, {
      headers: { ...headers, Range: "bytes=0-1023" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-type"), "audio/wav");
    assert.match(rangeRes.headers.get("content-range") ?? "", /^bytes 0-1023\/\d+$/);
    const chunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(chunk.length, 1024);
    assert.equal(chunk.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(chunk.subarray(8, 12).toString("ascii"), "WAVE");

    // 6. Uploads & delete blocked when allowUpload is false.
    const upRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers,
      body: Buffer.from("nope"),
    });
    assert.equal(upRes.status, 403);

    const delRes = await fetch(`${base}/api/books/${listData.books[0].slug}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("parseArgs supports Railway and env var config and fails closed without PIN on Railway", () => {
  const defaults = parseArgs([], {});
  assert.equal(defaults.port, 4177);
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.pin, null);
  assert.equal(defaults.allowUpload, false);
  assert.equal(defaults.trustProxy, false);
  assert.equal(defaults.sessionSecret, null);

  assert.throws(
    () => parseArgs([], { RAILWAY_ENVIRONMENT: "production" }),
    /RAILWAY_ENVIRONMENT.*PAGEMASTER_PIN/,
  );
  assert.throws(
    () => parseArgs([], { RAILWAY_ENVIRONMENT: "production", PAGEMASTER_PIN: "   " }),
    /RAILWAY_ENVIRONMENT.*PAGEMASTER_PIN/,
  );

  const railwayOpts = parseArgs([], {
    RAILWAY_ENVIRONMENT: "production",
    PORT: "8080",
    PAGEMASTER_LIBRARY_DIR: path.join(os.tmpdir(), "pm-rail-lib"),
    PAGEMASTER_PIN: "987654",
    PAGEMASTER_ALLOW_UPLOAD: "1",
    PAGEMASTER_SESSION_SECRET: "stable-secret-xyz",
  });
  assert.equal(railwayOpts.port, 8080);
  assert.equal(railwayOpts.host, "0.0.0.0");
  assert.equal(railwayOpts.pin, "987654");
  assert.equal(railwayOpts.allowUpload, true);
  assert.equal(railwayOpts.trustProxy, true);
  assert.equal(railwayOpts.sessionSecret, "stable-secret-xyz");
  assert.equal(railwayOpts.libraryDir, path.resolve(path.join(os.tmpdir(), "pm-rail-lib")));

  // CLI flags override env vars
  const overrideOpts = parseArgs(
    ["--port", "5050", "--host", "127.0.0.1", "--pin", "112233", "--trust-proxy"],
    {
      PORT: "9000",
      PAGEMASTER_PIN: "999999",
      PAGEMASTER_ALLOW_UPLOAD: "true",
    },
  );
  assert.equal(overrideOpts.port, 5050);
  assert.equal(overrideOpts.host, "127.0.0.1");
  assert.equal(overrideOpts.pin, "112233");
  assert.equal(overrideOpts.allowUpload, true);
  assert.equal(overrideOpts.trustProxy, true);
});

test("createPageMasterServer honors explicit options regardless of stray shell process.env", async () => {
  const prevPin = process.env.PAGEMASTER_PIN;
  const prevRail = process.env.RAILWAY_ENVIRONMENT;
  const prevAllow = process.env.PAGEMASTER_ALLOW_UPLOAD;
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-env-iso-"));
  process.env.PAGEMASTER_PIN = "999999";
  process.env.RAILWAY_ENVIRONMENT = "production";
  process.env.PAGEMASTER_ALLOW_UPLOAD = "1";

  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: null,
    allowUpload: false,
  });

  try {
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.authRequired, false);
    assert.equal(status.authenticated, true);
    assert.equal(status.allowUpload, false);
  } finally {
    if (prevPin === undefined) delete process.env.PAGEMASTER_PIN;
    else process.env.PAGEMASTER_PIN = prevPin;
    if (prevRail === undefined) delete process.env.RAILWAY_ENVIRONMENT;
    else process.env.RAILWAY_ENVIRONMENT = prevRail;
    if (prevAllow === undefined) delete process.env.PAGEMASTER_ALLOW_UPLOAD;
    else process.env.PAGEMASTER_ALLOW_UPLOAD = prevAllow;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("proxy IP rate-limit isolation, Secure HTTPS cookies, logout, and stable sessionSecret", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-proxy-test-"));
  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "445566",
    trustProxy: true,
    sessionSecret: "shared-secret-test",
  });

  try {
    // 8 failed attempts from client A trigger 429 on 9th
    for (let i = 0; i < 8; i += 1) {
      const r = await fetch(`${base}/api/auth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "198.51.100.10, 10.0.0.1",
        },
        body: JSON.stringify({ pin: "000000" }),
      });
      assert.equal(r.status, 401);
    }
    const lockedRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.10, 10.0.0.1",
      },
      body: JSON.stringify({ pin: "445566" }),
    });
    assert.equal(lockedRes.status, 429);

    // Client B is NOT locked out and receives ; Secure cookie when X-Forwarded-Proto: https
    const okRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.11",
        "X-Forwarded-Proto": "https",
      },
      body: JSON.stringify({ pin: "445566" }),
    });
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("; Secure"), `Expected Secure attribute in ${setCookie}`);
    const cookie = setCookie.split(";")[0];

    // Logout clears session cookie with Max-Age=0 and ; Secure
    const logoutRes = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: { Cookie: cookie, "X-Forwarded-Proto": "https" },
    });
    assert.equal(logoutRes.status, 200);
    const clearCookie = logoutRes.headers.get("set-cookie") ?? "";
    assert.ok(clearCookie.includes("Max-Age=0"));
    assert.ok(clearCookie.includes("; Secure"));

    // Stable sessionSecret works across restarted server instance
    const { server: server2, base: base2 } = await startTestServer({
      libraryDir: libDir,
      pin: "445566",
      trustProxy: true,
      sessionSecret: "shared-secret-test",
    });
    try {
      const status2 = await (await fetch(`${base2}/api/status`, { headers: { Cookie: cookie } })).json();
      assert.equal(status2.authenticated, true);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("upload duplicate 409 conflict, ?replace=1, X-Pagemaster-Replace, Content-Length precheck, and DELETE /api/books/:slug", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-series-test-"));
  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "135790",
    allowUpload: true,
  });

  try {
    const authRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "135790" }),
    });
    const cookie = authRes.headers.get("set-cookie").split(";")[0];
    const headers = { Cookie: cookie };

    const bookV1 = makeSyntheticArchive("Moonlit Harbor", "Nate", "Version one.");
    const bookV2 = makeSyntheticArchive("Moonlit Harbor", "Nate", "Version two updated.");

    // Oversized Content-Length rejected cleanly (use raw http.request or custom fetch? Node fetch sets Content-Length automatically from body; test invalid Content-Length / invalid archive)
    const badRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers,
      body: Buffer.from("not-a-zip"),
    });
    assert.equal(badRes.status, 400);

    // Initial upload -> 201
    const up1 = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers,
      body: bookV1,
    });
    assert.equal(up1.status, 201);
    const up1Data = await up1.json();
    assert.equal(up1Data.slug, "moonlit-harbor");

    // Duplicate without replace -> 409 Conflict
    const dup = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers,
      body: bookV2,
    });
    assert.equal(dup.status, 409);

    // Replace via ?replace=1 -> succeeds and updates content
    const rep1 = await fetch(`${base}/api/upload?replace=1`, {
      method: "POST",
      headers,
      body: bookV2,
    });
    assert.ok(rep1.ok);
    const rep1Data = await rep1.json();
    assert.equal(rep1Data.replaced, true);

    const fetched = await (await fetch(`${base}/api/books/moonlit-harbor`, { headers })).json();
    assert.equal(fetched.pages[0].text, "Version two updated.");

    // Replace via X-Pagemaster-Replace: 1 -> succeeds
    const rep2 = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: { ...headers, "X-Pagemaster-Replace": "1" },
      body: bookV1,
    });
    assert.ok(rep2.ok);
    const fetched2 = await (await fetch(`${base}/api/books/moonlit-harbor`, { headers })).json();
    assert.equal(fetched2.pages[0].text, "Version one.");

    // Delete unknown slug -> 404
    const delMissing = await fetch(`${base}/api/books/does-not-exist`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delMissing.status, 404);

    // Delete existing slug -> 200 and removed from library
    const delOk = await fetch(`${base}/api/books/moonlit-harbor`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delOk.status, 200);
    assert.deepEqual(await delOk.json(), { ok: true, deleted: "moonlit-harbor" });

    const listAfter = await (await fetch(`${base}/api/books`, { headers })).json();
    assert.equal(listAfter.books.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("POST /api/upload pre-checks oversized Content-Length before buffering", async () => {
  const http = await import("node:http");
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-cl-test-"));
  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: null,
    allowUpload: true,
  });

  try {
    const u = new URL(`${base}/api/upload`);
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "POST",
          headers: {
            "Content-Length": String(MAX_ARCHIVE_BYTES + 1),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", (err) => {
        // Ignore ECONNRESET if server closes after 413
        if (err.code === "ECONNRESET") return;
        reject(err);
      });
      req.end();
    });
    assert.equal(status, 413);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("parseStoryBlocks matches src/lib/richtext.ts single-newline and heading parity", () => {
  const input = "# Chapter One\r\nFirst line with **bold**.\nSecond line with *italics*.\n\n# \nThird paragraph.";
  const blocks = parseStoryBlocks(input);
  assert.deepEqual(blocks, [
    { kind: "heading", text: "Chapter One" },
    { kind: "para", text: "First line with **bold**." },
    { kind: "para", text: "Second line with *italics*." },
    { kind: "para", text: "#" },
    { kind: "para", text: "Third paragraph." },
  ]);
});

test("CLI uploader validates paths, refuses AppData/DB files, and round-trips against local server", async () => {
  assert.throws(
    () => validateUploadFilePath("C:\\Users\\Example\\AppData\\Roaming\\com.pagemaster.studio\\pagemaster.db"),
    /Refusing database file/,
  );
  assert.throws(
    () =>
      validateUploadFilePath(
        "C:\\CustomAppData\\com.pagemaster.studio\\exports\\private.pagemaster",
        { APPDATA: "C:\\CustomAppData" },
      ),
    /Refusing file inside private PageMaster AppData directory/,
  );
  assert.throws(() => validateUploadFilePath("notes.txt"), /Expected a \.pagemaster/);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-cli-test-"));
  const libDir = path.join(workDir, "lib");
  const archivePath = path.join(workDir, "sunny-cove.pagemaster");
  fs.writeFileSync(archivePath, makeSyntheticArchive("Sunny Cove", "Tester", "Waves roll gently."));

  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "246802",
    allowUpload: true,
  });

  try {
    const up = await runUploadCli(["upload", archivePath, "--url", base, "--pin", "246802"], {});
    assert.equal(up.ok, true);
    assert.equal(up.slug, "sunny-cove");

    // Duplicate upload without --replace rejects
    await assert.rejects(
      () => runUploadCli(["upload", archivePath, "--url", base, "--pin", "246802"], {}),
      /already exists/,
    );

    // Replace succeeds
    const rep = await runUploadCli(["upload", archivePath, "--replace", "--url", base, "--pin", "246802"], {});
    assert.equal(rep.ok, true);
    assert.equal(rep.replaced, true);

    // List succeeds
    const listed = await runUploadCli(["list", "--url", base, "--pin", "246802"], {});
    assert.equal(listed.books.length, 1);
    assert.equal(listed.books[0].slug, "sunny-cove");

    // Delete succeeds
    const del = await runUploadCli(["delete", "sunny-cove", "--url", base, "--pin", "246802"], {});
    assert.equal(del.ok, true);
    assert.equal(del.deleted, "sunny-cove");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("PWA two-page open-book spread, illustration text-wrap, branding, SW cache bump, and Railway config", () => {
  const html = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
  assert.match(html, /<title>PageMaster Studio<\/title>/);
  assert.match(html, /<h1>PageMaster Studio<\/h1>/);

  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "public", "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "PageMaster Studio");
  assert.equal(manifest.short_name, "PageMaster Studio");

  const css = fs.readFileSync(path.join(__dirname, "public", "style.css"), "utf8");
  assert.match(css, /overflow-x:\s*hidden/);
  assert.match(css, /@media\s*\(min-width:\s*52rem\)/);
  assert.match(css, /\.open-book-spread\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.page-art-wrap\s*\{[\s\S]*float:\s*left/);
  assert.match(css, /shape-outside:\s*margin-box/);
  assert.match(css, /\.page-flow::after\s*\{[\s\S]*clear:\s*both/);
  assert.match(css, /@media\s*\(max-width:\s*34rem\)[\s\S]*\.page-art-wrap[\s\S]*float:\s*none/);
  assert.match(css, /overflow-wrap:\s*anywhere/);

  const sw = fs.readFileSync(path.join(__dirname, "public", "sw.js"), "utf8");
  assert.match(sw, /pagemaster-shell-v14/);
  assert.match(sw, /SW_UPDATED/);
  assert.match(sw, /client\.navigate/);
  assert.match(sw, /cache:\s*"reload"/);
  assert.match(sw, /PURGE_BOOK_CACHES/);
  assert.match(sw, /res\.status === 401 \|\| res\.status === 403/);

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  assert.equal(pkg.name, "pagemaster-server");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.dependencies, undefined);

  const railwayToml = fs.readFileSync(path.join(__dirname, "railway.toml"), "utf8");
  assert.match(railwayToml, /healthcheckPath\s*=\s*"\/api\/health"/);

  // Two-page open-book spread pairing + odd trailing verso leaf + single-page mobile fallback
  const slides = buildReaderSlides({
    book: { title: "Spread Book", author: "A", dedication: "", credits: "" },
    pages: [
      { id: "p1", position: 1, text: "Page 1" },
      { id: "p2", position: 2, text: "Page 2" },
      { id: "p3", position: 3, text: "Page 3" },
    ],
  });
  assert.equal(slides.length, 4);

  const coverView = computeSpreadView(slides, -1, true, 3);
  assert.equal(coverView.kind, "cover");
  assert.equal(coverView.prevIndex, null);
  assert.equal(coverView.nextIndex, 1);

  const spread1 = computeSpreadView(slides, 1, true, 3);
  assert.equal(spread1.kind, "spread");
  assert.equal(spread1.leftIdx, 1);
  assert.equal(spread1.rightIdx, 2);
  assert.equal(spread1.prevIndex, 0);
  assert.equal(spread1.nextIndex, 3);

  // Resizing while viewing slide 2 aligns cleanly onto the [1, 2] spread
  const spread1Aligned = computeSpreadView(slides, 2, true, 3);
  assert.equal(spread1Aligned.leftIdx, 1);
  assert.equal(spread1Aligned.rightIdx, 2);

  // Odd trailing left page leaves rightIdx null so verso colophon renders
  const spread2 = computeSpreadView(slides, 3, true, 3);
  assert.equal(spread2.kind, "spread");
  assert.equal(spread2.leftIdx, 3);
  assert.equal(spread2.rightIdx, null);
  assert.equal(spread2.prevIndex, 1);
  assert.equal(spread2.nextIndex, null);

  // Single-page mobile view steps 1 slide at a time
  const mobileP2 = computeSpreadView(slides, 2, false, 3);
  assert.equal(mobileP2.kind, "single");
  assert.equal(mobileP2.leftIdx, 2);
  assert.equal(mobileP2.rightIdx, null);
  assert.equal(mobileP2.prevIndex, 1);
  assert.equal(mobileP2.nextIndex, 3);

  // Illustration text wrapping rules
  const longProse = "Once upon a time in a quiet lantern valley, every cottage glowed with amber light as the autumn wind rustled softly through tall cedar trees.";
  assert.equal(
    shouldWrapPageIllustration({ layout: "art-top", image_url: "/api/books/x/assets/p1.png", text: longProse }),
    true,
  );
  assert.equal(
    shouldWrapPageIllustration({ layout: "side-by-side", image_url: "/api/books/x/assets/p1.png", text: longProse }),
    true,
  );
  assert.equal(
    shouldWrapPageIllustration({ layout: "full-bleed", image_url: "/api/books/x/assets/p1.png", text: longProse }),
    false,
  );
  assert.equal(
    shouldWrapPageIllustration({ layout: "text-only", image_url: "/api/books/x/assets/p1.png", text: longProse }),
    false,
  );
  assert.equal(
    shouldWrapPageIllustration({ layout: "art-top", image_url: "/api/books/x/assets/p1.png", text: "Short caption." }),
    false,
  );
  assert.equal(
    shouldWrapPageIllustration({ layout: "art-top", image_url: null, text: longProse }),
    false,
  );
});

test("Range suffix-byte-range-spec (bytes=-N) serves trailing N bytes and rejects malformed bytes=-", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-range-reg-"));
  fs.writeFileSync(path.join(libDir, "lantern-garden-fixture.pagemaster"), makeSyntheticRichArchive());

  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: null,
    allowUpload: false,
  });

  try {
    const books = await (await fetch(`${base}/api/books`)).json();
    const book = await (await fetch(`${base}/api/books/${books.books[0].slug}`)).json();
    const audioUrl = `${base}${book.pages[0].audio_url}`;

    const fullRes = await fetch(audioUrl);
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());

    // RFC 9110 §14.1.2: bytes=-100 requests the final 100 bytes of the asset
    const suffixRes = await fetch(audioUrl, { headers: { Range: "bytes=-100" } });
    assert.equal(suffixRes.status, 206);
    assert.equal(
      suffixRes.headers.get("content-range"),
      `bytes ${fullBuf.length - 100}-${fullBuf.length - 1}/${fullBuf.length}`,
    );
    const suffixBuf = Buffer.from(await suffixRes.arrayBuffer());
    assert.equal(suffixBuf.length, 100);
    assert.deepEqual(suffixBuf, fullBuf.subarray(fullBuf.length - 100));

    // Malformed empty range "bytes=-" must not be served as 206 Partial Content
    const emptyRangeRes = await fetch(audioUrl, { headers: { Range: "bytes=-" } });
    assert.ok(emptyRangeRes.status === 416 || emptyRangeRes.status === 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("malformed percent-encoding or URL in request target returns 400 without crashing server", async () => {
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-bad-uri-reg-"));
  const serverModuleUrl = pathToFileURL(path.join(__dirname, "pagemaster-server.mjs")).href;

  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createPageMasterServer } from ${JSON.stringify(serverModuleUrl)};
       const s = createPageMasterServer({ libraryDir: ${JSON.stringify(libDir)}, pin: "112233" });
       s.listen(0, "127.0.0.1", () => console.log("PORT=" + s.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const port = await new Promise((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => reject(new Error("Timed out starting child server")), 5000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        const m = stdout.match(/PORT=(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early with code ${code}`));
      });
    });

    const sendRaw = (rawPath) =>
      new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end();
      });

    const statusBadPercent = await sendRaw("/%ZZ");
    assert.equal(statusBadPercent, 400);
    const statusBadUrl = await sendRaw("//:80");
    assert.equal(statusBadUrl, 400);
    assert.equal(child.exitCode, null, "Server process must stay alive after malformed URL requests");
  } finally {
    child.kill();
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("parseArgs requires PIN for any explicit non-loopback host binding", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.25"), false);

  assert.throws(() => parseArgs(["--host", "0.0.0.0"], {}), /Non-loopback host binding.*PIN/);
  assert.throws(() => parseArgs([], { HOST: "0.0.0.0" }), /Non-loopback host binding.*PIN/);
  assert.throws(() => parseArgs(["--host", "192.168.1.5"], {}), /Non-loopback host binding.*PIN/);
  assert.throws(() => parseArgs([], { PORT: "8080" }), /Non-loopback host binding.*PIN/);

  // Explicit PIN permits non-loopback; --lan auto-generates PIN; loopback allows no PIN.
  const okLan = parseArgs(["--host", "0.0.0.0", "--pin", "654321"], {});
  assert.equal(okLan.host, "0.0.0.0");
  assert.equal(okLan.pin, "654321");

  const okAutoLan = parseArgs(["--lan"], {});
  assert.equal(okAutoLan.host, "0.0.0.0");
  assert.match(okAutoLan.pin ?? "", /^\d{6}$/);

  const okLocal = parseArgs(["--host", "127.0.0.1"], {});
  assert.equal(okLocal.pin, null);
});

test("POST /api/upload sanitizes private notes/sidecars before saving to disk", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-upload-san-"));
  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "334455",
    allowUpload: true,
  });

  try {
    const authRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "334455" }),
    });
    const cookie = authRes.headers.get("set-cookie").split(";")[0];

    const upRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: { Cookie: cookie },
      body: makeSyntheticRichArchive(),
    });
    assert.equal(upRes.status, 201);
    const upJson = await upRes.json();
    assert.equal(upJson.sanitized, true);

    const savedBytes = fs.readFileSync(path.join(libDir, upJson.filename));
    const savedStr = savedBytes.toString("latin1");
    for (const secret of ["PRIVATE_QA_NOTE", "SECRET_STUDIO_PROMPT", "reader_state"]) {
      assert.ok(!savedStr.includes(secret), `Upload stored unsanitized field: ${secret}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("offline cache purge & PIN-protected caching guard plus shared full-spread web parity", async () => {
  assert.equal(canSaveBookOffline({ authRequired: true }), false);
  assert.equal(canSaveBookOffline({ authRequired: false }), true);
  assert.equal(canSaveBookOffline(null), false);

  const deleted = [];
  const posted = [];
  const prevCaches = globalThis.caches;
  const prevNav = globalThis.navigator;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      keys: async () => ["pagemaster-shell-v4", "pagemaster-book-alpha", "pagemaster-book-beta"],
      delete: async (k) => {
        deleted.push(k);
        return true;
      },
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      serviceWorker: {
        controller: {
          postMessage: (m) => posted.push(m),
        },
      },
    },
  });
  try {
    await purgeAllBookCaches();
    assert.deepEqual(deleted.sort(), ["pagemaster-book-alpha", "pagemaster-book-beta"]);
    assert.deepEqual(posted, [{ type: "PURGE_BOOK_CACHES" }]);
  } finally {
    if (prevCaches === undefined) delete globalThis.caches;
    else Object.defineProperty(globalThis, "caches", { configurable: true, value: prevCaches });
    if (prevNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
  }

  // Shared full-spread detection parity
  assert.equal(
    hasSharedSpreadIllustration(
      { kind: "page", page: { layout: "art-top", image: "assets/s1.png", image_sha256: "aaa" } },
      { kind: "page", page: { layout: "art-top", image: "assets/s1.png", image_sha256: "aaa" } },
    ),
    true,
  );
  assert.equal(
    hasSharedSpreadIllustration(
      { kind: "page", page: { layout: "art-top", image: "assets/p1.png", image_sha256: "samehash" } },
      { kind: "page", page: { layout: "art-top", image: "assets/p2.png", image_sha256: "samehash" } },
    ),
    true,
  );
  assert.equal(
    hasSharedSpreadIllustration(
      { kind: "page", page: { layout: "art-top", image: "assets/p1.png", image_sha256: "h1" } },
      { kind: "page", page: { layout: "art-top", image: "assets/p2.png", image_sha256: "h2" } },
    ),
    false,
  );
  assert.equal(
    hasSharedSpreadIllustration(
      { kind: "page", page: { layout: "text-only", image: "assets/s1.png", image_sha256: "aaa" } },
      { kind: "page", page: { layout: "art-top", image: "assets/s1.png", image_sha256: "aaa" } },
    ),
    false,
  );
});

test("opt-in installer reports accept only consented counters in the protected inbox", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-release-signals-"));
  const pin = "246810";
  const { server, base } = await startTestServer({ libraryDir: dir, pin });
  try {
    const submit = (body, headers = {}) => fetch(base + "/api/release/signal", {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const sample = { consent: true, event: "downloadClick" };
    for (const invalid of [{ event: "installed" }, { ...sample, consent: false },
      { ...sample, notes: "private" }, { ...sample, event: "__proto__" }, null]) {
      assert.equal((await submit(invalid)).status, 400);
    }
    assert.equal((await submit(sample, { "Sec-Fetch-Site": "cross-site" })).status, 400);
    assert.equal((await fetch(base + "/api/feedback")).status, 401);
    for (const event of ["installed", "trouble", "downloadClick"]) {
      assert.equal((await submit({ consent: true, event })).status, 200);
    }
    const auth = await fetch(base + "/api/auth", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }),
    });
    const Cookie = auth.headers.get("set-cookie").split(";")[0];
    const inbox = await (await fetch(base + "/api/feedback", { headers: { Cookie } })).json();
    assert.deepEqual(inbox.releaseCounts, { installed: 1, trouble: 1, downloadClick: 1 });
    assert.deepEqual(inbox.feedback, []);
    assert.equal(fs.existsSync(path.join(dir, "private-feedback.jsonl")), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmdirSync(dir);
  }
});

test("GET /api/release without downloadsDir reports honest platform availability and GitHub Release link", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-rel-none-"));
  const { server, base } = await startTestServer({ libraryDir: libDir, pin: "112233" });
  try {
    const res = await fetch(`${base}/api/release`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.platforms.windows_installer.available, true);
    assert.equal(json.platforms.windows_installer.hostedOn, "github-releases");
    assert.match(json.platforms.windows_installer.url, /^https:\/\/github\.com\/ShadowWalkerNC\/PageMasterStudio\/releases\/download\//);
    assert.equal(json.platforms.windows_x64_portable.available, false);
    assert.equal(json.platforms.macos.available, false);
    assert.equal(json.platforms.linux.available, false);
    assert.equal(json.platforms.mobile.available, false);
    assert.match(json.honestNotes.authModel, /single shared PIN/i);
    assert.match(json.honestNotes.dictation, /not implemented/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("GET /api/release and /downloads serve manifested package unauthenticated and block traversal", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-rel-lib-"));
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-rel-dl-"));
  const zipName = "PageMasterStudio-0.1.0-win-x64-portable.zip";
  const zipBytes = Buffer.from("PK\x03\x04synthetic-portable-archive");
  const { createHash } = await import("node:crypto");
  const expectedSha = createHash("sha256").update(zipBytes).digest("hex").toUpperCase();
  fs.writeFileSync(path.join(dlDir, zipName), zipBytes);
  fs.writeFileSync(path.join(dlDir, "SHA256SUMS.txt"), `${expectedSha}  ${zipName}\n`, "utf8");
  fs.writeFileSync(path.join(dlDir, "secret-unlisted.txt"), "DO_NOT_SERVE", "utf8");
  fs.writeFileSync(
    path.join(dlDir, "release-manifest.json"),
    JSON.stringify({
      version: "0.1.0",
      filename: zipName,
      sha256: expectedSha,
      checksumFile: "SHA256SUMS.txt",
    }),
    "utf8",
  );

  const { server, base } = await startTestServer({
    libraryDir: libDir,
    downloadsDir: dlDir,
    pin: "998877",
  });
  try {
    const relRes = await fetch(`${base}/api/release`);
    assert.equal(relRes.status, 200);
    const rel = await relRes.json();
    assert.equal(rel.version, "0.1.0");
    assert.equal(rel.platforms.windows_x64_portable.available, true);
    assert.equal(rel.platforms.windows_x64_portable.sha256, expectedSha);
    assert.equal(rel.platforms.windows_x64_portable.bytes, zipBytes.length);

    const dlRes = await fetch(`${base}/downloads/${zipName}`);
    assert.equal(dlRes.status, 200);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(downloaded, zipBytes);

    const sumsRes = await fetch(`${base}/downloads/SHA256SUMS.txt`);
    assert.equal(sumsRes.status, 200);
    assert.match(await sumsRes.text(), new RegExp(expectedSha));

    const travRes = await fetch(`${base}/downloads/%2e%2e%2fsecret.txt`);
    assert.ok(travRes.status === 400 || travRes.status === 404);

    const unlistedRes = await fetch(`${base}/downloads/secret-unlisted.txt`);
    assert.equal(unlistedRes.status, 404);

    const anonBooksRes = await fetch(`${base}/api/books`);
    assert.equal(anonBooksRes.status, 200);
    assert.deepEqual((await anonBooksRes.json()).books, []);
    const anonFeedback = await fetch(`${base}/api/feedback`);
    assert.equal(anonFeedback.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
    fs.rmSync(dlDir, { recursive: true, force: true });
  }
});

test("simultaneous multi-session reads, concurrent upload, independent logout, and restart persistence", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-multi-"));
  const secret = "fixed-test-secret-2026";
  const makeArchive = (title) => {
    const manifest = {
      format: "pagemaster-archive",
      version: 3,
      book: {
        id: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        title,
        author: "Synthetic QA",
        age_band: "4-7",
        trim: "square-8x8",
        cover_color: "#2a5c4f",
      },
      pages: [{ id: "p1", text: `Story text for ${title}.`, layout: "text-only" }],
    };
    return buildZipBuffer([
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest), "utf8") },
    ]);
  };
  fs.writeFileSync(path.join(libDir, "book-one.pagemaster"), makeArchive("Book One"));
  fs.writeFileSync(path.join(libDir, "book-two.pagemaster"), makeArchive("Book Two"));

  let started = await startTestServer({
    libraryDir: libDir,
    pin: "556677",
    allowUpload: true,
    sessionSecret: secret,
  });

  try {
    const login = async () => {
      const r = await fetch(`${started.base}/api/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: "556677" }),
      });
      assert.equal(r.status, 200);
      return r.headers.get("set-cookie").split(";")[0];
    };
    const cookieA = await login();
    const cookieB = await login();
    assert.notEqual(cookieA, cookieB);

    // Concurrent reads on different books
    const [resA, resB] = await Promise.all([
      fetch(`${started.base}/api/books/book-one`, { headers: { Cookie: cookieA } }),
      fetch(`${started.base}/api/books/book-two`, { headers: { Cookie: cookieB } }),
    ]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal((await resA.json()).book.title, "Book One");
    assert.equal((await resB.json()).book.title, "Book Two");

    // Concurrent publish while both sessions exist
    const upRes = await fetch(`${started.base}/api/upload`, {
      method: "POST",
      headers: { Cookie: cookieA },
      body: makeArchive("Book Three"),
    });
    assert.equal(upRes.status, 201);

    // Both sessions see all 3 books
    const listB = await (await fetch(`${started.base}/api/books`, { headers: { Cookie: cookieB } })).json();
    assert.equal(listB.books.length, 3);

    // Verify independent logout mechanics (logout clears cookie on client A;
    // unauthenticated request is 401 while cookie B remains valid)
    const outRes = await fetch(`${started.base}/api/logout`, {
      method: "POST",
      headers: { Cookie: cookieA },
    });
    assert.equal(outRes.status, 200);
    assert.match(outRes.headers.get("set-cookie") || "", /Max-Age=0/);
    const noCookieList = await fetch(`${started.base}/api/books`);
    assert.equal(noCookieList.status, 200);
    assert.deepEqual((await noCookieList.json()).books, []);
    const noCookieBook = await fetch(`${started.base}/api/books/book-one`);
    assert.equal(noCookieBook.status, 401);
    const stillB = await fetch(`${started.base}/api/books/book-two`, { headers: { Cookie: cookieB } });
    assert.equal(stillB.status, 200);

    // Restart with same libraryDir and sessionSecret -> persistence + cookie B survives
    await new Promise((resolve) => started.server.close(resolve));
    started = await startTestServer({
      libraryDir: libDir,
      pin: "556677",
      allowUpload: true,
      sessionSecret: secret,
    });
    const afterRestart = await fetch(`${started.base}/api/books`, { headers: { Cookie: cookieB } });
    assert.equal(afterRestart.status, 200);
    assert.equal((await afterRestart.json()).books.length, 3);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("per-title access controls: public/unlisted/pin, rights-terms gate, separate download, revoke, paused feedback, and restart", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-access-"));
  const secret = "access-test-secret-2026";
  const makeArchive = (title) =>
    buildZipBuffer([
      {
        name: "manifest.json",
        data: Buffer.from(
          JSON.stringify({
            format: "pagemaster-archive",
            version: 3,
            book: {
              id: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
              title,
              author: "Public Domain Test",
              age_band: "4-7",
              trim: "square-8x8",
              cover_color: "#2a5c4f",
            },
            pages: [{ id: "p1", text: `Story for ${title}.`, layout: "text-only" }],
          }),
          "utf8",
        ),
      },
    ]);
  fs.writeFileSync(path.join(libDir, "private-book.pagemaster"), makeArchive("Private Book"));
  fs.writeFileSync(path.join(libDir, "shared-book.pagemaster"), makeArchive("Shared Book"));

  let started = await startTestServer({
    libraryDir: libDir,
    pin: "778899",
    allowUpload: true,
    sessionSecret: secret,
  });

  try {
    // Anonymous sees empty list, 401 on books and feedback, 401 on PATCH access
    assert.deepEqual((await (await fetch(`${started.base}/api/books`)).json()).books, []);
    assert.equal((await fetch(`${started.base}/api/books/shared-book`)).status, 401);
    assert.equal((await fetch(`${started.base}/api/feedback`)).status, 401);
    assert.equal(
      (
        await fetch(`${started.base}/api/books/shared-book/access`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ visibility: "public" }),
        })
      ).status,
      401,
    );

    const authRes = await fetch(`${started.base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "778899" }),
    });
    const cookie = authRes.headers.get("set-cookie").split(";")[0];

    // Fail closed when publishing without rights/terms/statement
    const badPub = await fetch(`${started.base}/api/books/shared-book/access`, {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "public", rightsConfirmed: false }),
    });
    assert.equal(badPub.status, 400);

    // Publish shared-book as UNLISTED with download disabled
    const unlistRes = await fetch(`${started.base}/api/books/shared-book/access`, {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        visibility: "unlisted",
        allowDownload: false,
        rightsConfirmed: true,
        termsAccepted: true,
        rightsStatement: "US public domain fixture",
      }),
    });
    assert.equal(unlistRes.status, 200);
    const unlistJson = await unlistRes.json();
    assert.ok(unlistJson.shareToken && unlistJson.shareToken.length >= 16);

    // Anonymous list still hides unlisted & private books!
    assert.deepEqual((await (await fetch(`${started.base}/api/books`)).json()).books, []);
    // Without token -> 403; with token -> 200 read, 403 download!
    assert.equal((await fetch(`${started.base}/api/books/shared-book`)).status, 403);
    assert.equal(
      (await fetch(`${started.base}/api/books/shared-book?token=${unlistJson.shareToken}`)).status,
      200,
    );
    assert.equal(
      (await fetch(`${started.base}/api/books/shared-book/download?token=${unlistJson.shareToken}`)).status,
      403,
    );

    // Even a valid share link grants no submission rights. Stale clients get
    // the same response for nonexistent books, bad tokens and invalid bodies.
    const inboxPath = path.join(libDir, "private-feedback.jsonl");
    const assertPaused = async (route, headers = {}) => {
      for (const body of [
        JSON.stringify({ senderLabel: "fixture", message: "synthetic", pageNumber: 1 }),
        "{",
        "x".repeat(8193),
      ]) {
        const result = await fetch(started.base + route, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body,
        });
        assert.equal(result.status, 403);
        assert.deepEqual(await result.json(), { error: "Book feedback is paused." });
      }
    };
    const route = "/api/books/shared-book/feedback";
    await assertPaused("/api/books/missing/feedback");
    await assertPaused("/api/books/private-book/feedback");
    await assertPaused(route);
    await assertPaused(route + "?token=invalid");
    await assertPaused(route + "?token=" + unlistJson.shareToken);
    await assertPaused(route, { "X-PageMaster-Token": unlistJson.shareToken });
    assert.equal(fs.existsSync(inboxPath), false);

    // Seed only the temporary fixture to model an inbox created before the pause.
    const existing = { id: "legacy", slug: "shared-book", message: "fixture only", pageNumber: 1 };
    const saved = JSON.stringify(existing) + "\n";
    fs.writeFileSync(inboxPath, saved, { flag: "wx" });
    await assertPaused(route, { Cookie: cookie });
    assert.equal((await fetch(started.base + "/api/feedback")).status, 401);
    const fbInbox = await (await fetch(started.base + "/api/feedback", { headers: { Cookie: cookie } })).json();
    assert.deepEqual(fbInbox.feedback, [existing]);

    // Rotate token -> old token revoked immediately, new token works
    const rot = await (
      await fetch(`${started.base}/api/books/shared-book/access`, {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "unlisted", rotateToken: true }),
      })
    ).json();
    assert.notEqual(rot.shareToken, unlistJson.shareToken);
    assert.equal(
      (await fetch(`${started.base}/api/books/shared-book?token=${unlistJson.shareToken}`)).status,
      403,
    );
    assert.equal(
      (await fetch(`${started.base}/api/books/shared-book?token=${rot.shareToken}`)).status,
      200,
    );

    // Promote shared-book to PUBLIC with allowDownload: true
    const pub = await (
      await fetch(`${started.base}/api/books/shared-book/access`, {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: "public", allowDownload: true }),
      })
    ).json();
    assert.equal(pub.visibility, "public");
    assert.equal(pub.allowDownload, true);
    await assertPaused(route);
    await assertPaused(route + "/");
    assert.equal(fs.readFileSync(inboxPath, "utf8"), saved);

    // Restart server -> permissions, public shelf, download permission, and private feedback persist
    await new Promise((resolve) => started.server.close(resolve));
    started = await startTestServer({
      libraryDir: libDir,
      pin: "778899",
      allowUpload: true,
      sessionSecret: secret,
    });
    const anonAfter = await (await fetch(`${started.base}/api/books`)).json();
    assert.equal(anonAfter.books.length, 1);
    assert.equal(anonAfter.books[0].slug, "shared-book");
    assert.equal((await fetch(`${started.base}/api/books/shared-book/download`)).status, 200);
    assert.equal((await fetch(`${started.base}/api/books/private-book`)).status, 401);
    const fbAfter = await (await fetch(`${started.base}/api/feedback`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(fbAfter.feedback, [existing]);
    await assertPaused(route);
    assert.equal(fs.readFileSync(inboxPath, "utf8"), saved);

    // Revoke back to PIN-only -> anonymous read & download denied immediately
    await fetch(`${started.base}/api/books/shared-book/access`, {
      method: "PATCH",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "pin", allowDownload: false }),
    });
    assert.deepEqual((await (await fetch(`${started.base}/api/books`)).json()).books, []);
    assert.equal((await fetch(`${started.base}/api/books/shared-book`)).status, 401);
    assert.equal((await fetch(`${started.base}/api/books/shared-book/download`)).status, 401);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("release-meta GitHub Releases fallback reports available: true, /app serves shell with no-cache headers", async () => {
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-rel-meta-"));
  const { server, base } = await startTestServer({
    libraryDir: libDir,
    pin: "123456",
  });
  try {
    const relRes = await fetch(`${base}/api/release`);
    assert.equal(relRes.status, 200);
    const rel = await relRes.json();
    const installer = rel.platforms.windows_installer;
    assert.equal(installer.available, true);
    assert.equal(
      installer.url,
      "https://github.com/ShadowWalkerNC/PageMasterStudio/releases/download/v0.1.0/PageMasterStudio-0.1.0-windows-x64-setup.exe",
    );
    assert.equal(installer.sha256, "34ACF901E778384001A70F58065B12799FBACACB1DB866DFE4B93762CB580BBA");
    assert.equal(installer.bytes, 9989364);
    assert.equal(installer.hostedOn, "github-releases");
    assert.equal(rel.platforms.windows_x64_portable.available, false);
    assert.equal(rel.version, "0.1.0");
    assert.equal(installer.freshOnly, true);
    assert.equal(installer.signed, false);
    assert.equal(installer.checksumUrl, installer.url.replace(installer.filename, "SHA256SUMS.txt"));

    for (const p of ["/", "/app", "/download", "/app.js", "/style.css", "/sw.js"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `Expected 200 for ${p}`);
      assert.match(
        r.headers.get("cache-control") || "",
        /no-cache,\s*must-revalidate/,
        `Expected no-cache, must-revalidate for ${p}`,
      );
    }
    for (const policy of ["privacy", "terms", "telemetry"]) {
      const page = await fetch(base + "/" + policy);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type"), /text\/html/);
      assert.match(await page.text(), /<h1>/);
    }
    const appHtml = await (await fetch(`${base}/app`)).text();
    assert.match(appHtml, /<title>PageMaster Studio<\/title>/);

    const appJs = await (await fetch(`${base}/app.js`)).text();
    assert.doesNotMatch(appJs, /hash === "#app" \|\| hash === "#shelf" \|\| s\.authenticated/);
    assert.match(appJs, /return openLandingView\(\);/);
    assert.doesNotMatch(appJs, /feedbackOpen|feedback-form|Send privately|Private feedback message|Your name|\/feedback\$\{/);
    assert.match(appJs, /Feedback Inbox/);
    assert.match(appJs, /\/api\/release\/signal/);
    const privacy = await (await fetch(base + "/privacy.html")).text();
    assert.match(privacy, /Book feedback is paused/);

    const swJs = await (await fetch(`${base}/sw.js`)).text();
    assert.match(swJs, /pagemaster-shell-v14/);
    assert.match(swJs, /SW_UPDATED/);
    assert.match(swJs, /client\.navigate/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test("web continuation spread labels never repeat Pages 1-1 and splitPageTextIntoTwo keeps CONTENTS with its body", () => {
  const splitSlides = [
    { kind: "cover" },
    { kind: "page", partIndex: 0, partCount: 2, page: { id: "p1", position: 1, text: "First half" } },
    { kind: "page", partIndex: 1, partCount: 2, page: { id: "p1", position: 1, text: "Second half" } },
    { kind: "page", partIndex: 0, partCount: 1, page: { id: "p2", position: 2, text: "Page two" } },
  ];
  assert.equal(pageSliceTag(splitSlides[1]), "1 (1/2)");
  assert.equal(pageSliceTag(splitSlides[2]), "1 (2/2)");
  assert.equal(pageSliceTag(splitSlides[3]), "2");

  const view = computeSpreadView(splitSlides, 1, true, 47);
  assert.equal(view.label, "Pages 1 (1/2)–1 (2/2) of 47");
  assert.notEqual(view.label, "Pages 1–1 of 47");

  const trailingSingle = computeSpreadView(
    [
      { kind: "cover" },
      { kind: "page", partIndex: 0, partCount: 2, page: { id: "p1", position: 1, text: "A" } },
      { kind: "page", partIndex: 1, partCount: 2, page: { id: "p1", position: 1, text: "B" } },
      { kind: "page", partIndex: 0, partCount: 2, page: { id: "p2", position: 2, text: "C" } },
    ],
    3,
    true,
    47,
  );
  assert.equal(trailingSingle.label, "Page 2 (1/2) of 47");

  // Orphan heading guard: "CONTENTS" must move to leaf 2 alongside its table lines
  const textWithContents = [
    "THE BASKET OF FLOWERS",
    "By Christoph von Schmid",
    "PUBLISHER'S NOTE",
    "A charming classic edition.",
    "CONTENTS",
    "CHAP I. The Gardener's Daughter.",
    "CHAP II. The Basket of Flowers.",
    "CHAP III. The Missing Ring.",
  ].join("\n");
  const [left, right] = splitPageTextIntoTwo(textWithContents);
  assert.ok(!left.trimEnd().endsWith("CONTENTS"), "CONTENTS must not be orphaned on leaf 1");
  assert.ok(right.startsWith("CONTENTS\n"), "CONTENTS must move to start of leaf 2");

  // Also test markdown heading
  const mdText = ["Line one.", "Line two.", "# Chapter 1", "Body A.", "Body B.", "Body C."].join("\n");
  const [mdLeft, mdRight] = splitPageTextIntoTwo(mdText);
  assert.ok(!mdLeft.trimEnd().endsWith("# Chapter 1"));
  assert.ok(mdRight.startsWith("# Chapter 1\n"));
});

test("PG24160 measured continuation planner keeps stable denominator, zero orphan headings, zero dropped words, and preserves locators", () => {
  const PG24160_P1 =
    "Transcriber's Note: The Frontispiece illustration is not available.\n\nTHE BASKET OF FLOWERS\n\nBy\n\nCHRISTOPH VON SCHMID\n\nWith Illustrations By\n\nWATSON CHARLTON and W. E. EVANS.\n\nPublished by JOHN F. SHAW & CO., LTD., 3, Pilgrim Street, London.\n\nPUBLISHER'S NOTE\n\nIn putting forward a new edition of The Basket of Flowers no apology is needed. This charming story is now something of a children's classic, and the only merits that the publisher can claim for the present edition are variety in the manner of the illustration and the outward design of the book. To these may be added, perhaps, the further claim that in the present English version, which is copyright, some of the more glaring faults that mar the original translation are avoided. For the rest, it is hoped that the charm of the original has been maintained.\n\nCONTENTS\n\nCHAP. Page I. THE GARDENER'S DAUGHTER 1 II. THE BASKET OF FLOWERS 12 III. THE MISSING RING 21 IV. MARY IN PRISON 30 V. THE TRIAL 36 VI. A PAINFUL MEETING 42 VII. SENTENCED 49 VIII. FINDING NEW FRIENDS 58 IX. A NEW HOME 65 X. A FATHER'S LAST WORDS 72 XI. MARY'S GREAT LOSS 82 XII. CHANGES AT PINE FARM 90 XIII. AGAIN A WANDERER 97 XIV. A STRANGE MEETING 104 XV. THE YOUNG COUNTESS'S STORY 108 XVI. HOW THE RING WAS FOUND 115 XVII. REPARATION 123 XVIII. PINE FARM REVISITED 127 XIX. RETRIBUTION 134 XX. FORGIVING AN ENEMY 140 XXI. CONCLUSION 145\n\nLIST OF ILLUSTRATIONS\n\nAN OFFICER CAME TO MARY'S CELL Frontispiece Facing p. MARY SHYLY OFFERED HER PRESENT 16 \"OH, MY FATHER, BE SURE THAT I HAVE NOT THE RING\" 32 SHE RAISED HERSELF HASTILY, FORGETTING HER CHAINS 48 SHE THREW THE BASKET AT MARY'S FEET 64 LOOKING UP SHE SAW THE BEAUTIFUL FACE AND FIGURE OF A WOMAN 96 MARY WAS AFFECTED TO THE HEART WHEN SHE HEARD JULIETTE'S STORY 144\n\nTHE BASKET OF FLOWERS";

  const PG24160_P2 =
    "CHAPTER I.\n\nTHE GARDENER'S DAUGHTER.\n\nThe simple story which is told in this little book treats of things which happened a long time ago in a foreign country, where the manners and customs are widely different from our own. It is necessary to explain this at the beginning, because the reader will meet with incidents in the narrative which would otherwise seem strange and inconsistent. Two lessons which the story teaches, however, may be learned in all countries. The first is that the human heart has from the beginning been full of sin, producing, for the most part, evil fruit, which results in misery; and in the second place, that there is only one remedy for this state of the soul, the remedy of God's Holy Spirit, which, wherever it enters, produces the fruits of righteousness and perfect peace. It is because we believe that the study of these opposing principles as exhibited in the experience of others may be profitable to young readers, that the story of the Basket of Flowers is now presented.\n\nJames Rode, who, with his daughter Mary, forms the subject of our tale, lived over one hundred years ago in the village of Eichbourg, in Germany. When he was very young his parents sent him to be trained as a gardener in the beautiful grounds of the Count of Eichbourg. James was a bright, intelligent lad, fond of work, and of an amiable disposition, and he soon made himself a favourite with the people among whom he associated. His happy genial disposition and his readiness to oblige endeared him to all with whom he came in contact. The secret of James' character lay deeper than mere disposition. He had early given his heart to the Lord Jesus Christ, and the amiable qualities which he now displayed were the fruits of the Holy Spirit which had been implanted in him. But it was not only among his companions that James was well liked. He was a favourite with the Count's children, and so modest and unassuming was his behaviour that he was sometimes allowed to be in the Castle with them, and to share in the lessons which they got.\n\nBeing of an intelligent turn of mind, James profited by all the advantages which his position gave him, and, after his engagement was completed, the Count offered him a well-paid position in his large household at Vienna. It was a temptation for James, who had the ambition common to young men, and, but for one thing, he would have gladly accepted his master's offer. The Count was a kind man, but he was not a Christian, and God was not honoured in his household. James knew that if he took the place in his house, he might be asked to do things which as a Christian he believed to be wrong; and so he decided to refuse the offer, tempting as it was, and to remain in the humble position in which he had been born. The Count was not offended with James for his decision; and to show his respect for him he gave him an easy lease of a little property, consisting of a cottage, a well-stocked orchard, and a kitchen garden.\n\nBy and by James married a young woman, whose principles, like his own, were deeply religious, and together they lived in comfort and harmony many years. Then children came to brighten their life, but one after another was taken away, and at last only Mary remained, whose history this story is mainly occupied in telling.\n\nWhen James Rode was a little over sixty years of age his wife died. Mary was now five years old, and a fine, beautiful girl. The neighbours were foolish enough sometimes to call her pretty to her face, and, although this was a dangerous thing to do, it had not the effect of spoiling her. Besides being beautiful in face, Mary had a beautiful character, and was modest and obedient, and possessed unbounded love for her father. When she came to be fifteen years of age, she became her father's housekeeper, and so thorough and constant were her habits of cleanliness that the kitchen utensils shone brightly enough to be easily mistaken for new.";

  // Heading detector recognizes exact PG24160 headings (including trailing periods) and rejects prose
  for (const h of [
    "CHAPTER I.",
    "THE GARDENER'S DAUGHTER.",
    "CONTENTS",
    "PUBLISHER'S NOTE",
    "LIST OF ILLUSTRATIONS",
    "# Chapter 1",
  ]) {
    assert.equal(isHeadingOrSectionLabel(h), true, `Expected heading: ${h}`);
  }
  assert.equal(
    isHeadingOrSectionLabel("The simple story which is told in this little book treats of things."),
    false,
  );
  assert.equal(isHeadingOrSectionLabel("CHAP. Page I. THE GARDENER'S DAUGHTER 1 II. THE BASKET OF FLOWERS 12"), false);

  // Deterministic character+paragraph height budget simulating a 1280x696 leaf
  const measureBudget = (maxLines, charsPerLine = 52) => (text) => {
    const paras = String(text || "").split(/\n+/).filter((s) => s.trim());
    let lines = 0;
    for (const p of paras) {
      lines += Math.max(1, Math.ceil(p.length / charsPerLine)) + (lines > 0 ? 0.4 : 0);
    }
    return lines <= maxLines;
  };
  const fits = measureBudget(14, 52);

  for (const [label, raw] of [["P1", PG24160_P1], ["P2", PG24160_P2]]) {
    const slices = planPageContinuationSlices(raw, fits);
    assert.ok(slices.length >= 2, `${label} should split into multiple slices`);
    const origWords = raw.trim().split(/\s+/);
    const joinedWords = slices.flatMap((s) => s.text.trim().split(/\s+/)).filter(Boolean);
    assert.deepEqual(joinedWords, origWords, `${label} must preserve every word in exact order`);

    for (let i = 0; i < slices.length; i += 1) {
      const s = slices[i];
      assert.equal(fits(s.text), true, `${label} slice ${i + 1}/${slices.length} must fit budget`);
      const paras = s.text.split(/\n+/).map((x) => x.trim()).filter(Boolean);
      const hasBody = paras.some((p) => !isHeadingOrSectionLabel(p));
      if (i < slices.length - 1) {
        assert.equal(hasBody, true, `${label} slice ${i + 1} must not be headings-only: ${s.text}`);
        assert.equal(
          isHeadingOrSectionLabel(paras[paras.length - 1]),
          false,
          `${label} slice ${i + 1} must not end with orphan heading: ${paras[paras.length - 1]}`,
        );
      }
      assert.equal(s.endWord - s.startWord, s.text.trim().split(/\s+/).length);
      if (i > 0) assert.equal(s.startWord, slices[i - 1].endWord);
    }
  }

  // Exact regression assertions: CONTENTS stays with TOC lines; CHAPTER I. stays with opening prose
  const p1Slices = planPageContinuationSlices(PG24160_P1, fits);
  const contentsSlice = p1Slices.find((s) => s.text.includes("CONTENTS"));
  assert.ok(contentsSlice, "CONTENTS slice missing");
  assert.ok(
    contentsSlice.text.includes("CHAP. Page I. THE GARDENER'S DAUGHTER"),
    "CONTENTS must stay on the same leaf as the start of the TOC",
  );

  const p2Slices = planPageContinuationSlices(PG24160_P2, fits);
  const ch1Slice = p2Slices.find((s) => s.text.includes("CHAPTER I."));
  assert.ok(ch1Slice, "CHAPTER I. slice missing");
  assert.ok(ch1Slice.text.includes("THE GARDENER'S DAUGHTER."), "Subtitle must stay with CHAPTER I.");
  assert.ok(ch1Slice.text.includes("The simple story"), "CHAPTER I. must stay with opening body prose");

  // Locator preservation across reflow (desktop -> phone slice counts)
  const makeSlides = (slices, pageId, pos) => [
    { kind: "cover" },
    ...slices.map((s, idx) => ({
      kind: "page",
      partIndex: idx,
      partCount: slices.length,
      startWord: s.startWord,
      endWord: s.endWord,
      page: { id: pageId, position: pos, text: s.text },
    })),
  ];
  const desktopSlides = makeSlides(p2Slices, "pg-24160-p02", 2);
  const phoneSlides = makeSlides(planPageContinuationSlices(PG24160_P2, measureBudget(18, 36)), "pg-24160-p02", 2);
  const loc = locatorFromSlide(desktopSlides[2]);
  const mappedIdx = resolveSlideIndexForLocator(phoneSlides, loc);
  const mapped = phoneSlides[mappedIdx];
  assert.equal(mapped.page.id, "pg-24160-p02");
  assert.ok(
    mapped.startWord <= loc.wordOffset && loc.wordOffset < mapped.endWord,
    `Expected wordOffset ${loc.wordOffset} within [${mapped.startWord}, ${mapped.endWord})`,
  );
  // Every slice of a page shares the exact same immutable denominator
  const denoms = new Set(desktopSlides.slice(1).map((s) => s.partCount));
  assert.equal(denoms.size, 1);
  assert.equal([...denoms][0], p2Slices.length);
});

test("unrecognized public downloads never copy upload timestamps or notes", () => {
  const raw = makeSyntheticArchive("Uncatalogued");
  const unpack = bytes => JSON.parse(extractZipEntry(bytes, readPagemasterManifest(bytes).entries.get("manifest.json"), 4194304));
  const manifest = unpack(raw);
  manifest.book.created_at = "PRIVATE_CREATION";
  manifest.book.updated_at = "PRIVATE_EDIT";
  const archive = buildZipBuffer([{ name: "manifest.json", data: JSON.stringify(manifest) }]);
  const sanitized = buildSafePublicationZip(archive);
  const download = buildPublicDownloadZip(archive);
  assert.deepEqual(download, sanitized);
  const clean = unpack(download);
  assert.equal(clean.book.created_at, undefined);
  assert.equal(clean.book.updated_at, undefined);
  assert.equal(clean.reader_state, undefined);
});
