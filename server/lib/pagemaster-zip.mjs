/**
 * Pure Node.js stdlib reader for `.pagemaster` v2/v3 ZIP archives.
 * Zero external dependencies. Enforces strict bounds and rejects traversal,
 * duplicate entries, multi-disk archives, and invalid manifests.
 */
import fs from "node:fs";
import zlib from "node:zlib";

export const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 196;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  webm: "audio/webm",
};

export function mimeForAssetPath(assetPath) {
  const dot = assetPath.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = assetPath.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

export function isSafeAssetPath(rel) {
  if (
    typeof rel !== "string" ||
    !rel.startsWith("assets/") ||
    rel.includes("..") ||
    rel.includes("\\") ||
    rel.includes(":") ||
    rel.includes("\0")
  ) {
    return false;
  }
  const rest = rel.slice("assets/".length);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(rest);
}

/**
 * Parse ZIP Central Directory and return a map of entry name -> { method, compSize, uncompSize, localOffset }.
 */
export function parseZipIndex(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error("Truncated or invalid ZIP archive.");
  }
  if (buf.length > MAX_ARCHIVE_BYTES) {
    throw new Error("Archive exceeds the 150 MiB limit.");
  }

  const minStart = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minStart; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Missing ZIP end of central directory.");
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const entriesTotal = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error("Multi-disk ZIP archives are not supported.");
  }
  if (
    entriesOnDisk === 0xffff ||
    entriesTotal === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported.");
  }
  if (entriesOnDisk !== entriesTotal) {
    throw new Error("Malformed ZIP central directory count.");
  }
  if (entriesTotal > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains too many entries (max ${MAX_ZIP_ENTRIES}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Malformed ZIP central directory bounds.");
  }

  const entries = new Map();
  let pos = cdOffset;
  let cumulativeUncomp = 0;

  for (let i = 0; i < entriesTotal; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Malformed ZIP central directory entry.");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error("Malformed ZIP entry length.");
    }
    const name = buf.subarray(nameStart, nameEnd).toString("utf8");
    if (name.endsWith("/")) {
      throw new Error("Archive contains unexpected directory entry.");
    }
    if (entries.has(name)) {
      throw new Error(`Archive contains duplicate entry: ${name}`);
    }
    if (name !== "manifest.json" && !isSafeAssetPath(name)) {
      throw new Error(`Archive contains unsafe or unexpected entry: ${name}`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${name}.`);
    }
    cumulativeUncomp += uncompSize;
    if (cumulativeUncomp > MAX_ARCHIVE_BYTES) {
      throw new Error("Archive exceeds the 150 MiB decompressed size limit.");
    }
    entries.set(name, { method, compSize, uncompSize, localOffset });
    pos = nameEnd + extraLen + commentLen;
  }

  return entries;
}

export function extractZipEntry(buf, meta, maxBytes) {
  const off = meta.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
    throw new Error("Malformed ZIP local file header.");
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + meta.compSize;
  if (dataEnd > buf.length) {
    throw new Error("Truncated ZIP entry payload.");
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (meta.method === 0) {
    if (raw.length > maxBytes) {
      throw new Error("Archive entry exceeds size limit.");
    }
    return Buffer.from(raw);
  }
  return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
}

export function readPagemasterManifest(buf, opts = {}) {
  const includePrivateNotes = Boolean(opts.includePrivateNotes);
  const entries = parseZipIndex(buf);
  const manifestMeta = entries.get("manifest.json");
  if (!manifestMeta) {
    throw new Error("Archive is missing manifest.json.");
  }
  const manifestBytes = extractZipEntry(buf, manifestMeta, MAX_MANIFEST_BYTES);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest?.format !== "pagemaster-archive") {
    throw new Error("Not a valid PageMaster archive.");
  }
  if (manifest.version !== 2 && manifest.version !== 3) {
    throw new Error(`Unsupported PageMaster archive version: ${manifest.version}.`);
  }
  if (!manifest.book || !Array.isArray(manifest.pages)) {
    throw new Error("Archive manifest is missing book or pages.");
  }

  // Verify every referenced asset exists in the ZIP.
  if (manifest.book.cover_image && !entries.has(manifest.book.cover_image)) {
    throw new Error(`Missing cover asset: ${manifest.book.cover_image}`);
  }
  for (const p of manifest.pages) {
    if (p.image && !entries.has(p.image)) {
      throw new Error(`Missing page image asset: ${p.image}`);
    }
    if (p.audio && !entries.has(p.audio)) {
      throw new Error(`Missing page audio asset: ${p.audio}`);
    }
  }

  const timingsByPageId = new Map();
  const narrationMeta = manifest.sidecar?.narration_meta;
  if (Array.isArray(narrationMeta)) {
    for (const nm of narrationMeta) {
      if (nm?.page_id && typeof nm.timings_json === "string" && nm.timings_json.trim()) {
        try {
          const parsed = JSON.parse(nm.timings_json);
          if (parsed && Array.isArray(parsed.cues)) {
            timingsByPageId.set(nm.page_id, parsed);
          }
        } catch {
          // Ignore malformed optional timings without blocking book reading.
        }
      }
    }
  }

  const safePages = manifest.pages.map((p, idx) => ({
    id: p.id,
    position: idx + 1,
    text: String(p.text ?? ""),
    text_align: p.text_align || "left",
    font_size: p.font_size || "md",
    layout: p.layout || "art-top",
    image: p.image && entries.has(p.image) ? p.image : null,
    image_alt: String(p.image_alt ?? ""),
    caption: String(p.caption ?? ""),
    image_fit: p.image_fit || "contain",
    audio: p.audio && entries.has(p.audio) ? p.audio : null,
    timings: timingsByPageId.get(p.id) ?? null,
  }));

  return {
    version: manifest.version,
    book: {
      id: String(manifest.book.id ?? ""),
      title: String(manifest.book.title ?? "Untitled"),
      author: String(manifest.book.author ?? ""),
      age_band: String(manifest.book.age_band ?? ""),
      trim: String(manifest.book.trim ?? "square-8x8"),
      cover_color: String(manifest.book.cover_color ?? "#8c3f1d"),
      cover_image: manifest.book.cover_image && entries.has(manifest.book.cover_image)
        ? manifest.book.cover_image
        : null,
      cover_alt: String(manifest.book.cover_alt ?? ""),
      dedication: String(manifest.book.dedication ?? ""),
      credits: String(manifest.book.credits ?? ""),
      page_count: safePages.length,
      has_audio: safePages.some((p) => p.audio !== null),
    },
    pages: safePages,
    ...(includePrivateNotes && Array.isArray(manifest.reader_state)
      ? { reader_state: manifest.reader_state }
      : {}),
    entries,
  };
}

export function readPagemasterFile(filePath, opts = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size > MAX_ARCHIVE_BYTES) {
    throw new Error("Archive file is invalid or exceeds 150 MiB.");
  }
  const buf = fs.readFileSync(filePath);
  return { buf, ...readPagemasterManifest(buf, opts) };
}
