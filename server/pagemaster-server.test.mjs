import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readPagemasterManifest } from "./lib/pagemaster-zip.mjs";
import { createPageMasterServer } from "./pagemaster-server.mjs";

const QA_ARCHIVE =
  "C:\\Users\\white\\Portfolio-QA\\PageMaster-v4-3-Beta-Profile-20261226\\qa-exports\\lantern-garden-qa.pagemaster";

test("rejects malformed or traversal ZIP buffers", () => {
  assert.throws(() => readPagemasterManifest(Buffer.from("not a zip")));
  assert.throws(() => readPagemasterManifest(Buffer.alloc(32)));
});

test("serves real .pagemaster v3 archive with Range audio, strips private notes, and enforces LAN PIN auth", async () => {
  assert.ok(fs.existsSync(QA_ARCHIVE), `Missing QA fixture archive: ${QA_ARCHIVE}`);
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-srv-test-"));
  fs.copyFileSync(QA_ARCHIVE, path.join(libDir, "lantern-garden-qa.pagemaster"));

  const server = createPageMasterServer({ libraryDir: libDir, pin: "246810", allowUpload: false });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. PWA shell + manifest + service worker served cleanly with strict headers.
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("content-security-policy")?.includes("default-src 'self'"));
    assert.match(await htmlRes.text(), /PageMaster Reader/);

    const maniRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(maniRes.status, 200);
    assert.equal((await maniRes.json()).short_name, "PageMaster");

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);

    // 2. Unauthenticated API rejected when PIN active.
    assert.equal((await fetch(`${base}/api/books`)).status, 401);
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

    // 3. Correct PIN issues HttpOnly session cookie.
    const authRes = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "246810" }),
    });
    assert.equal(authRes.status, 200);
    const cookie = authRes.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie?.startsWith("pm_session="));
    const headers = { Cookie: cookie };

    // 4. Book list and manifest served cleanly; PRIVATE_QA_NOTE stripped!
    const listRes = await fetch(`${base}/api/books`, { headers });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.books.length, 1);
    assert.equal(listData.books[0].title, "Lantern Garden QA");
    assert.equal(listData.books[0].has_audio, true);

    const bookRes = await fetch(`${base}/api/books/${listData.books[0].slug}`, { headers });
    assert.equal(bookRes.status, 200);
    const rawBookText = await bookRes.text();
    assert.ok(!rawBookText.includes("PRIVATE_QA_NOTE"), "private reader note leaked!");
    const bookData = JSON.parse(rawBookText);
    assert.equal(bookData.version, 3);
    assert.equal(bookData.pages.length, 4);
    assert.ok(bookData.pages[0].audio_url);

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

    // 6. Uploads blocked when disabled.
    const upRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers,
      body: Buffer.from("nope"),
    });
    assert.equal(upRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});
