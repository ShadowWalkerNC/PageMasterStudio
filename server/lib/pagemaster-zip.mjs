/**
 * Pure Node.js stdlib reader for `.pagemaster` v2/v3 ZIP archives.
 * Zero external dependencies. Enforces strict bounds and rejects traversal,
 * duplicate entries, multi-disk archives, and invalid manifests.
 */
import crypto from "node:crypto";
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

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure Node.js stdlib Store ZIP builder (zero external dependencies).
 * Takes [{ name: string, data: Buffer | string }].
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, raw);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(raw.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += local.length + raw.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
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

  const imageShaCache = new Map();
  const imageSha256For = (assetPath) => {
    if (!assetPath || !entries.has(assetPath)) return null;
    if (imageShaCache.has(assetPath)) return imageShaCache.get(assetPath);
    try {
      const bytes = extractZipEntry(buf, entries.get(assetPath), MAX_ARCHIVE_BYTES);
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      imageShaCache.set(assetPath, digest);
      return digest;
    } catch {
      imageShaCache.set(assetPath, null);
      return null;
    }
  };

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

  const safePages = manifest.pages.map((p, idx) => {
    const safeImage = p.image && entries.has(p.image) ? p.image : null;
    return {
      id: p.id,
      position: idx + 1,
      text: String(p.text ?? ""),
      text_align: p.text_align || "left",
      font_size: p.font_size || "md",
      layout: p.layout || "art-top",
      image: safeImage,
      image_sha256: safeImage ? imageSha256For(safeImage) : null,
      image_alt: String(p.image_alt ?? ""),
      caption: String(p.caption ?? ""),
      image_fit: p.image_fit || "contain",
      audio: p.audio && entries.has(p.audio) ? p.audio : null,
      timings: timingsByPageId.get(p.id) ?? null,
    };
  });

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

/**
 * Rebuild a sanitized, publication-only `.pagemaster` ZIP buffer.
 * Strictly strips reader_state, private notes, ink_json, studio_config, scene_prompts,
 * artwork_assignments, scene_references, and any unknown fields while keeping
 * book metadata, pages, referenced safe assets, and valid word-timing cues only.
 */
export function buildSafePublicationZip(rawBuf) {
  return rebuildPublication(rawBuf, false);
}

// Only allow dates from reviewed source records keyed by the entire sanitized
// download. Never copy private upload timestamps or infer dates from file times.
const publicEditionDates = new Map(Object.entries(JSON.parse(
  fs.readFileSync(new URL("./public-edition-dates.json", import.meta.url), "utf8"),
)));

export function buildPublicDownloadZip(rawBuf) {
  return rebuildPublication(rawBuf, true);
}

function rebuildPublication(rawBuf, publicDownload) {
  const parsed = readPagemasterManifest(rawBuf, { includePrivateNotes: false });
  const narrationMeta = [];
  for (const p of parsed.pages) {
    if (p.timings && Array.isArray(p.timings.cues)) {
      narrationMeta.push({
        page_id: p.id,
        timings_json: JSON.stringify(p.timings),
      });
    }
  }

  const cleanManifest = {
    format: "pagemaster-archive",
    version: parsed.version,
    book: {
      id: parsed.book.id,
      title: parsed.book.title,
      author: parsed.book.author,
      age_band: parsed.book.age_band,
      trim: parsed.book.trim,
      cover_color: parsed.book.cover_color,
      cover_image: parsed.book.cover_image,
      cover_alt: parsed.book.cover_alt,
      dedication: parsed.book.dedication,
      credits: parsed.book.credits,
    },
    pages: parsed.pages.map((p) => ({
      id: p.id,
      text: p.text,
      text_align: p.text_align,
      font_size: p.font_size,
      layout: p.layout,
      image: p.image,
      image_alt: p.image_alt,
      caption: p.caption,
      image_fit: p.image_fit,
      audio: p.audio,
    })),
    ...(narrationMeta.length > 0 ? { sidecar: { narration_meta: narrationMeta } } : {}),
  };

  const referenced = new Set();
  if (parsed.book.cover_image) referenced.add(parsed.book.cover_image);
  for (const p of parsed.pages) {
    if (p.image) referenced.add(p.image);
    if (p.audio) referenced.add(p.audio);
  }

  const outEntries = [{ name: "manifest.json", data: Buffer.from(JSON.stringify(cleanManifest), "utf8") }];
  for (const assetName of Array.from(referenced).sort()) {
    if (!isSafeAssetPath(assetName)) continue;
    const meta = parsed.entries.get(assetName);
    if (!meta) continue;
    outEntries.push({
      name: assetName,
      data: extractZipEntry(rawBuf, meta, MAX_ARCHIVE_BYTES),
    });
  }

  const sanitized = buildZipBuffer(outEntries);
  if (!publicDownload) return sanitized;
  const fingerprint = crypto.createHash("sha256").update(sanitized).digest("hex");
  const dates = publicEditionDates.get(fingerprint);
  if (!dates) return sanitized;
  const [created, updated] = dates;
  cleanManifest.book.created_at = created;
  cleanManifest.book.updated_at = updated;
  outEntries[0].data = Buffer.from(JSON.stringify(cleanManifest), "utf8");
  return buildZipBuffer(outEntries);
}
