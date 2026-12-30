import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const host = process.env.TAURI_DEV_HOST;

const EXCLUDED_AUDIT_PACKAGES = [
  "is-reference",
  "locate-character",
  "svelte/compiler",
] as const;

interface AuditModuleEntry {
  id: string;
  packageName: string | null;
  renderedLength: number;
}

interface AuditChunkEntry {
  fileName: string;
  sha256: string;
  bytes: number;
  modules: AuditModuleEntry[];
}

interface ExcludedPackageReport {
  packageName: string;
  found: boolean;
  matchingModules: string[];
  matchingChunks: string[];
  provenExcluded: boolean;
}

interface BundleAuditReport {
  schemaVersion: 1;
  packageLockSha256: string | null;
  chunks: AuditChunkEntry[];
  excludedPackages: ExcludedPackageReport[];
}

function normalizeModuleId(rawId: string): string {
  return rawId.replace(/\\/g, "/").replace(/\0/g, "");
}

function extractPackageName(normalizedId: string): string | null {
  const marker = "/node_modules/";
  const idx = normalizedId.lastIndexOf(marker);
  if (idx >= 0) {
    const rest = normalizedId.slice(idx + marker.length);
    const parts = rest.split("/").filter(Boolean);
    if (parts.length === 0) return null;
    if (parts[0].startsWith("@") && parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }
    if (parts[0] === "svelte" && parts[1] === "compiler") {
      return "svelte/compiler";
    }
    if (parts[0] === "svelte" && parts[1] === "src" && parts[2] === "compiler") {
      return "svelte/compiler";
    }
    return parts[0];
  }
  const relMarker = "node_modules/";
  if (normalizedId.startsWith(relMarker)) {
    return extractPackageName(`/${normalizedId}`);
  }
  if (normalizedId === "svelte/compiler" || normalizedId.startsWith("svelte/compiler/")) {
    return "svelte/compiler";
  }
  return null;
}

function matchesExcludedPackage(mod: AuditModuleEntry, target: string): boolean {
  if (mod.packageName === target) return true;
  if (target === "svelte/compiler") {
    return (
      /(?:^|\/)svelte\/compiler(?:\/|$)/.test(mod.id) ||
      /(?:^|\/)svelte\/src\/compiler(?:\/|$)/.test(mod.id)
    );
  }
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|/)node_modules/${escaped}(?:/|$)`).test(mod.id);
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function pagemasterBundleModuleAudit(): Plugin {
  return {
    name: "pagemaster-bundle-module-audit",
    generateBundle(_options, bundle) {
      const outPath = process.env.PAGEMASTER_BUNDLE_AUDIT_OUT;
      if (!outPath || !outPath.trim()) {
        return;
      }

      const lockPath = resolve(process.cwd(), "package-lock.json");
      const packageLockSha256 = existsSync(lockPath) ? sha256Hex(readFileSync(lockPath)) : null;

      const chunks: AuditChunkEntry[] = [];
      for (const entry of Object.values(bundle)) {
        if (!entry || entry.type !== "chunk") continue;
        const fileName = String(entry.fileName ?? "");
        const code = typeof entry.code === "string" ? entry.code : "";
        const rawModules =
          entry.modules && typeof entry.modules === "object"
            ? (entry.modules as Record<string, { renderedLength?: number }>)
            : {};

        const modules: AuditModuleEntry[] = Object.entries(rawModules)
          .map(([rawId, meta]) => {
            const id = normalizeModuleId(rawId);
            return {
              id,
              packageName: extractPackageName(id),
              renderedLength: typeof meta?.renderedLength === "number" ? meta.renderedLength : 0,
            };
          })
          .sort((a, b) => a.id.localeCompare(b.id));

        chunks.push({
          fileName,
          sha256: sha256Hex(code),
          bytes: Buffer.byteLength(code, "utf8"),
          modules,
        });
      }

      chunks.sort((a, b) => a.fileName.localeCompare(b.fileName));

      const excludedPackages: ExcludedPackageReport[] = EXCLUDED_AUDIT_PACKAGES.map(
        (packageName) => {
          const matchingModules = new Set<string>();
          const matchingChunks = new Set<string>();
          for (const chunk of chunks) {
            for (const mod of chunk.modules) {
              if (matchesExcludedPackage(mod, packageName)) {
                matchingModules.add(mod.id);
                matchingChunks.add(chunk.fileName);
              }
            }
          }
          const found = matchingModules.size > 0;
          return {
            packageName,
            found,
            matchingModules: [...matchingModules].sort(),
            matchingChunks: [...matchingChunks].sort(),
            provenExcluded: !found,
          };
        },
      );

      const report: BundleAuditReport = {
        schemaVersion: 1,
        packageLockSha256,
        chunks,
        excludedPackages,
      };

      const target = resolve(outPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(sortJsonValue(report), null, 2)}\n`, "utf8");
    },
  };
}

// PR1: local-first desktop app. No network calls from the frontend;
// all persistence goes through Tauri commands to a local SQLite file.
export default defineConfig({
  plugins: [svelte(), pagemasterBundleModuleAudit()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 15000,
  },
});
