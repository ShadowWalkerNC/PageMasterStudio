#!/usr/bin/env node
/**
 * Standalone PageMaster CLI Uploader (Node.js stdlib only, zero npm deps).
 * Commands:
 *   upload <file.pagemaster> [--replace] [--url <url>] [--pin <pin>]
 *   list [--url <url>] [--pin <pin>]
 *   delete <slug> [--url <url>] [--pin <pin>]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPagemasterFile } from "./lib/pagemaster-zip.mjs";

export function validateUploadFilePath(filePath, env = process.env) {
  if (!filePath || typeof filePath !== "string") {
    throw new Error("A .pagemaster file path is required.");
  }
  const resolved = path.resolve(filePath);
  const lower = resolved.toLowerCase();

  if (
    lower.endsWith(".db") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".sqlite3") ||
    lower.endsWith(".db-wal") ||
    lower.endsWith(".db-shm")
  ) {
    throw new Error(`Refusing database file: ${resolved}`);
  }

  const forbiddenDirs = [];
  if (env?.APPDATA) {
    forbiddenDirs.push(path.resolve(String(env.APPDATA), "com.pagemaster.studio"));
  }
  if (env?.LOCALAPPDATA) {
    forbiddenDirs.push(path.resolve(String(env.LOCALAPPDATA), "com.pagemaster.studio"));
  }
  for (const dir of forbiddenDirs) {
    const dirLower = dir.toLowerCase();
    if (lower === dirLower || lower.startsWith(dirLower + path.sep)) {
      throw new Error(`Refusing file inside private PageMaster AppData directory: ${resolved}`);
    }
  }

  const slashLower = lower.replace(/\\/g, "/");
  if (slashLower.includes("/com.pagemaster.studio/") || slashLower.endsWith("/com.pagemaster.studio")) {
    throw new Error(`Refusing file inside private PageMaster studio directory: ${resolved}`);
  }

  if (!lower.endsWith(".pagemaster")) {
    throw new Error(`Expected a .pagemaster archive file, got: ${resolved}`);
  }
  return resolved;
}

export function parseUploadCliArgs(argv, env = process.env) {
  const opts = {
    url: env?.PAGEMASTER_SERVER_URL
      ? String(env.PAGEMASTER_SERVER_URL).trim().replace(/\/+$/, "")
      : "http://127.0.0.1:4177",
    pin: env?.PAGEMASTER_PIN ? String(env.PAGEMASTER_PIN).trim() : null,
    replace: false,
    command: null,
    target: null,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--replace") {
      opts.replace = true;
    } else if (arg === "--url" && argv[i + 1]) {
      opts.url = String(argv[++i]).trim().replace(/\/+$/, "");
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length).trim().replace(/\/+$/, "");
    } else if (arg === "--pin" && argv[i + 1]) {
      opts.pin = String(argv[++i]).trim();
    } else if (arg.startsWith("--pin=")) {
      opts.pin = arg.slice("--pin=".length).trim();
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (opts.pin === "") opts.pin = null;
  opts.command = positional[0] ?? null;
  opts.target = positional[1] ?? null;
  return opts;
}

export function extractSessionCookie(headers) {
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")]
        : [];
  for (const raw of setCookies) {
    if (!raw) continue;
    const firstPart = raw.split(";")[0]?.trim();
    if (firstPart && firstPart.startsWith("pm_session=")) {
      return firstPart;
    }
  }
  return null;
}

async function authenticate(baseUrl, pin) {
  const statusRes = await fetch(`${baseUrl}/api/status`);
  if (!statusRes.ok) {
    throw new Error(`Server status check failed (${statusRes.status}).`);
  }
  const status = await statusRes.json();
  if (!status.authRequired) {
    return null;
  }
  if (!pin) {
    throw new Error("Server requires a PIN. Pass --pin <pin> or set PAGEMASTER_PIN.");
  }
  const authRes = await fetch(`${baseUrl}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin }),
  });
  if (!authRes.ok) {
    const data = await authRes.json().catch(() => ({}));
    throw new Error(data.error || `Authentication failed (${authRes.status}).`);
  }
  const cookie = extractSessionCookie(authRes.headers);
  if (!cookie) {
    throw new Error("Authentication succeeded but server did not issue a pm_session cookie.");
  }
  return cookie;
}

export async function runUploadCli(argv, env = process.env) {
  const opts = parseUploadCliArgs(argv, env);
  if (opts.help || !opts.command) {
    return {
      ok: true,
      help: true,
      message:
        "Usage:\n  node pagemaster-upload.mjs upload <file.pagemaster> [--replace] [--url <url>] [--pin <pin>]\n  node pagemaster-upload.mjs list [--url <url>] [--pin <pin>]\n  node pagemaster-upload.mjs delete <slug> [--url <url>] [--pin <pin>]",
    };
  }

  if (opts.command === "upload") {
    const resolved = validateUploadFilePath(opts.target, env);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Archive not found: ${resolved}`);
    }
    const parsed = readPagemasterFile(resolved, { includePrivateNotes: false });
    const cookie = await authenticate(opts.url, opts.pin);
    const headers = {
      "Content-Type": "application/octet-stream",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(opts.replace ? { "X-Pagemaster-Replace": "1" } : {}),
    };
    const uploadUrl = `${opts.url}/api/upload${opts.replace ? "?replace=1" : ""}`;
    const res = await fetch(uploadUrl, {
      method: "POST",
      headers,
      body: parsed.buf,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Upload failed (${res.status}).`);
    }
    return {
      ok: true,
      command: "upload",
      title: parsed.book.title,
      pages: parsed.pages.length,
      ...data,
    };
  }

  if (opts.command === "list") {
    const cookie = await authenticate(opts.url, opts.pin);
    const res = await fetch(`${opts.url}/api/books`, {
      headers: cookie ? { Cookie: cookie } : {},
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `List failed (${res.status}).`);
    }
    return {
      ok: true,
      command: "list",
      books: data.books ?? [],
    };
  }

  if (opts.command === "delete") {
    const slug = String(opts.target ?? "").trim();
    if (!/^[a-z0-9-]+$/.test(slug)) {
      throw new Error("A valid book slug (lowercase letters, digits, hyphens) is required.");
    }
    const cookie = await authenticate(opts.url, opts.pin);
    const res = await fetch(`${opts.url}/api/books/${encodeURIComponent(slug)}`, {
      method: "DELETE",
      headers: cookie ? { Cookie: cookie } : {},
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Delete failed (${res.status}).`);
    }
    return {
      ok: true,
      command: "delete",
      ...data,
    };
  }

  throw new Error(`Unknown command: ${opts.command}. Expected upload, list, or delete.`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runUploadCli(process.argv.slice(2))
    .then((result) => {
      if (result.help) {
        console.log(result.message);
        return;
      }
      if (result.command === "list") {
        console.log(`${result.books.length} book(s) on server:`);
        for (const b of result.books) {
          console.log(`  - ${b.slug}: "${b.title}" by ${b.author || "Unknown"} (${b.page_count} pages)`);
        }
        return;
      }
      if (result.command === "upload") {
        console.log(
          `${result.replaced ? "Replaced" : "Uploaded"} "${result.title}" (${result.pages} pages) -> ${result.slug}`,
        );
        return;
      }
      if (result.command === "delete") {
        console.log(`Deleted "${result.deleted}" from server.`);
      }
    })
    .catch((err) => {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
