/**
 * Unit tests for extension-registry/lib/storage-local.ts
 *
 * storage-local.ts is the development-mode storage backend that mirrors the
 * Vercel Blob API but writes to `<cwd>/.data/` on disk. It has 4 exports:
 *   - saveCatalogLocal(catalog) — writes .data/catalog.json
 *   - loadCatalogLocal() — reads .data/catalog.json
 *   - saveIconLocal(packageId, buffer, contentType, ext) — writes an icon file
 *   - readIconLocal(filename) — reads an icon file with content-type sniffing
 *
 * Important design points:
 *   - The module reads `process.cwd()` at import-time to compute CATALOG_PATH
 *     and ICONS_DIR. We chdir into a fresh tmpdir before each test so the
 *     real repository tree is never touched, then chdir back in afterEach.
 *   - `loadCatalogLocal` swallows ALL thrown errors and returns `null`. This
 *     includes JSON parse errors, EACCES, EISDIR, etc. Tests therefore
 *     exercise that "never-throws" contract.
 *   - `saveIconLocal` strips `/` from packageId (so scoped npm names like
 *     `@acme/chatons-extension-foo` become `@acme-chatons-extension-foo`)
 *     to keep icon filenames safe across platforms.
 *   - `readIconLocal` sniffs content-type from the extension only — it does
 *     not validate file contents. Unrecognized extensions default to
 *     `application/octet-stream`.
 */

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// We import lazily inside `beforeEach` after chdir so the module picks up
// the new CWD. The import-binding below is overwritten in each beforeEach.
let saveCatalogLocal: typeof import("./storage-local.js").saveCatalogLocal;
let loadCatalogLocal: typeof import("./storage-local.js").loadCatalogLocal;
let saveIconLocal: typeof import("./storage-local.js").saveIconLocal;
let readIconLocal: typeof import("./storage-local.js").readIconLocal;

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** A minimal but realistic ExtensionCatalog used across the tests. */
const fixtureCatalog = {
  generatedAt: "2026-01-01T00:00:00.000Z",
  totalCount: 2,
  builtin: [
    {
      id: "@chatons/chatons-builtin-search",
      slug: "search",
      name: "Built-in Search",
      version: "1.0.0",
      description: "Built-in.",
      category: "builtin" as const,
      author: "Chatons",
      license: "MIT",
      keywords: [],
      capabilities: [],
      repositoryUrl: null,
      npmUrl: "",
      iconUrl: null,
    },
  ],
  channel: [],
  tool: [
    {
      id: "@acme/chatons-extension-foo",
      slug: "foo",
      name: "Foo",
      version: "1.2.3",
      description: "A test extension.",
      category: "tool" as const,
      author: "Acme",
      license: "MIT",
      keywords: ["test"],
      capabilities: ["read"],
      repositoryUrl: "https://github.com/acme/foo",
      npmUrl: "https://www.npmjs.com/package/@acme/chatons-extension-foo",
      iconUrl: null,
    },
  ],
};

// ---------------------------------------------------------------------------
// CWD helpers
// ---------------------------------------------------------------------------

const originalCwd = process.cwd();
let tempCwd: string | null = null;

function makeTempCwd(): string {
  return fs.mkdtempSync(nodePath.join(os.tmpdir(), "chaton-storage-local-"));
}

beforeEach(async () => {
  // Restore CWD if a prior test left it dirty
  if (process.cwd() !== originalCwd) {
    process.chdir(originalCwd);
  }
  if (tempCwd) {
    fs.rmSync(tempCwd, { recursive: true, force: true });
    tempCwd = null;
  }

  tempCwd = makeTempCwd();
  process.chdir(tempCwd);

  // Re-import the module AFTER chdir so its module-level constants
  // (DATA_DIR, CATALOG_PATH, ICONS_DIR) are computed against the new CWD.
  vi.resetModules();
  const mod = await import("./storage-local.js");
  saveCatalogLocal = mod.saveCatalogLocal;
  loadCatalogLocal = mod.loadCatalogLocal;
  saveIconLocal = mod.saveIconLocal;
  readIconLocal = mod.readIconLocal;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (process.cwd() !== originalCwd) {
    process.chdir(originalCwd);
  }
  if (tempCwd) {
    fs.rmSync(tempCwd, { recursive: true, force: true });
    tempCwd = null;
  }
});

// ===========================================================================
// saveCatalogLocal
// ===========================================================================

describe("saveCatalogLocal", () => {
  it("creates the .data/ directory if it does not exist", async () => {
    const dataDir = nodePath.join(tempCwd!, ".data");
    expect(fs.existsSync(dataDir)).toBe(false);

    await saveCatalogLocal(fixtureCatalog);

    expect(fs.existsSync(dataDir)).toBe(true);
    expect(fs.statSync(dataDir).isDirectory()).toBe(true);
  });

  it("creates the .data/icons/ subdirectory as a side effect", async () => {
    await saveCatalogLocal(fixtureCatalog);

    const iconsDir = nodePath.join(tempCwd!, ".data", "icons");
    expect(fs.existsSync(iconsDir)).toBe(true);
    expect(fs.statSync(iconsDir).isDirectory()).toBe(true);
  });

  it("writes a pretty-printed JSON file at .data/catalog.json", async () => {
    await saveCatalogLocal(fixtureCatalog);

    const catalogPath = nodePath.join(tempCwd!, ".data", "catalog.json");
    expect(fs.existsSync(catalogPath)).toBe(true);

    const raw = fs.readFileSync(catalogPath, "utf-8");
    // Pretty-printed JSON has newlines and 2-space indent
    expect(raw).toContain("\n");
    expect(raw).toContain("  ");
  });

  it("writes the catalog losslessly — round-trips through loadCatalogLocal", async () => {
    await saveCatalogLocal(fixtureCatalog);
    const reloaded = await loadCatalogLocal();

    expect(reloaded).toEqual(fixtureCatalog);
  });

  it("returns the absolute path to catalog.json", async () => {
    const result = await saveCatalogLocal(fixtureCatalog);
    // On macOS, os.tmpdir() returns /var/folders/... while process.cwd()
    // resolves symlinks to /private/var/folders/...; the source file uses
    // path.join(process.cwd(), ...), so we must compare against the
    // symlink-resolved CWD, not the raw tempdir path.
    const resolvedCwd = fs.realpathSync(process.cwd());
    const expected = nodePath.join(resolvedCwd, ".data", "catalog.json");
    expect(result).toBe(expected);
  });

  it("is idempotent — calling twice does not corrupt the file", async () => {
    await saveCatalogLocal(fixtureCatalog);
    await saveCatalogLocal({ ...fixtureCatalog, totalCount: 99 });

    const reloaded = await loadCatalogLocal();
    expect(reloaded).toEqual({ ...fixtureCatalog, totalCount: 99 });
  });

  it("overwrites a previous catalog rather than appending", async () => {
    await saveCatalogLocal(fixtureCatalog);
    const smaller = { ...fixtureCatalog, totalCount: 0, builtin: [], channel: [], tool: [] };
    await saveCatalogLocal(smaller);

    const reloaded = await loadCatalogLocal();
    expect(reloaded?.totalCount).toBe(0);
    expect(reloaded?.builtin).toEqual([]);
  });

  it("handles a totally empty catalog without throwing", async () => {
    const empty = {
      generatedAt: "2026-01-01T00:00:00.000Z",
      totalCount: 0,
      builtin: [],
      channel: [],
      tool: [],
    };
    await expect(saveCatalogLocal(empty)).resolves.toBeDefined();
    expect(await loadCatalogLocal()).toEqual(empty);
  });

  it("logs a confirmation message to console.log", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const result = await saveCatalogLocal(fixtureCatalog);
    expect(logSpy).toHaveBeenCalledWith(`  Catalog saved to ${result}`);
  });
});

// ===========================================================================
// loadCatalogLocal
// ===========================================================================

describe("loadCatalogLocal", () => {
  it("returns null when .data/catalog.json does not exist", async () => {
    // .data/ does not exist at all
    expect(fs.existsSync(nodePath.join(tempCwd!, ".data", "catalog.json"))).toBe(false);

    const result = await loadCatalogLocal();
    expect(result).toBeNull();
  });

  it("returns the parsed catalog when the file exists", async () => {
    await saveCatalogLocal(fixtureCatalog);

    const result = await loadCatalogLocal();
    expect(result).toEqual(fixtureCatalog);
  });

  it("returns null (does not throw) when the file contains invalid JSON", async () => {
    const dataDir = nodePath.join(tempCwd!, ".data");
    fs.mkdirSync(dataDir, { recursive: true });
    const catalogPath = nodePath.join(dataDir, "catalog.json");
    fs.writeFileSync(catalogPath, "{ this is not valid json", "utf-8");

    const result = await loadCatalogLocal();
    expect(result).toBeNull();
  });

  it("returns null (does not throw) when the file is empty", async () => {
    const dataDir = nodePath.join(tempCwd!, ".data");
    fs.mkdirSync(dataDir, { recursive: true });
    const catalogPath = nodePath.join(dataDir, "catalog.json");
    fs.writeFileSync(catalogPath, "", "utf-8");

    const result = await loadCatalogLocal();
    expect(result).toBeNull();
  });

  it("returns null (does not throw) when reading a directory by mistake", async () => {
    // If .data/catalog.json is actually a directory, fs.readFileSync throws EISDIR.
    // The function must still return null rather than propagate.
    const dataDir = nodePath.join(tempCwd!, ".data");
    fs.mkdirSync(dataDir, { recursive: true });
    const catalogPath = nodePath.join(dataDir, "catalog.json");
    fs.mkdirSync(catalogPath, { recursive: true });

    const result = await loadCatalogLocal();
    expect(result).toBeNull();
  });

  it("returns the literal parsed value (no schema validation)", async () => {
    // The function is purely a JSON read — it does NOT validate that the
    // shape matches ExtensionCatalog. This documents that contract so any
    // future refactor doesn't accidentally add validation that would break
    // existing on-disk catalogs.
    const dataDir = nodePath.join(tempCwd!, ".data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      nodePath.join(dataDir, "catalog.json"),
      JSON.stringify({ arbitrary: "object", not_a_catalog: true }),
      "utf-8"
    );

    const result = await loadCatalogLocal();
    expect(result).toEqual({ arbitrary: "object", not_a_catalog: true });
  });
});

// ===========================================================================
// saveIconLocal
// ===========================================================================

describe("saveIconLocal", () => {
  it("creates the .data/icons/ directory if it does not exist", async () => {
    const iconsDir = nodePath.join(tempCwd!, ".data", "icons");
    expect(fs.existsSync(iconsDir)).toBe(false);

    await saveIconLocal(
      "@acme/chatons-extension-foo",
      Buffer.from("svg-bytes"),
      "image/svg+xml",
      "svg"
    );

    expect(fs.existsSync(iconsDir)).toBe(true);
  });

  it("replaces '/' in packageId with '-' for safe filenames", async () => {
    const safeName = "@acme/chatons-extension-foo".replace(/\//g, "-");
    await saveIconLocal(
      "@acme/chatons-extension-foo",
      Buffer.from("svg-bytes"),
      "image/svg+xml",
      "svg"
    );

    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", `${safeName}.svg`);
    expect(fs.existsSync(expectedPath)).toBe(true);
  });

  it("writes the supplied buffer verbatim to the icon file", async () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await saveIconLocal("plain-package", buf, "image/png", "png");

    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", "plain-package.png");
    const onDisk = fs.readFileSync(expectedPath);
    expect(onDisk.equals(buf)).toBe(true);
  });

  it("returns the URL path '/api/icons/<safe>.<ext>'", async () => {
    const safeName = "@acme/chatons-extension-foo".replace(/\//g, "-");
    const result = await saveIconLocal(
      "@acme/chatons-extension-foo",
      Buffer.from("x"),
      "image/svg+xml",
      "svg"
    );

    expect(result).toBe(`/api/icons/${safeName}.svg`);
  });

  it("preserves the extension exactly as supplied (case and dot)", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/jpeg", "JPG");

    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", "pkg.JPG");
    expect(fs.existsSync(expectedPath)).toBe(true);
  });

  it("accepts a content-type that is not actually used in the filename", async () => {
    // The function uses `ext` for the filename and ignores `_contentType` for
    // path layout. This documents the contract.
    const result = await saveIconLocal(
      "pkg",
      Buffer.from("x"),
      "image/svg+xml",
      "png"
    );
    expect(result).toBe("/api/icons/pkg.png");
  });

  it("survives packageIds that contain no slashes", async () => {
    await saveIconLocal("plain", Buffer.from("x"), "image/svg+xml", "svg");

    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", "plain.svg");
    expect(fs.existsSync(expectedPath)).toBe(true);
  });

  it("survives a deeply scoped packageId (multiple slashes)", async () => {
    const result = await saveIconLocal(
      "@scope/sub/chatons-extension-foo",
      Buffer.from("x"),
      "image/svg+xml",
      "svg"
    );

    const expected = "/api/icons/@scope-sub-chatons-extension-foo.svg";
    expect(result).toBe(expected);
    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", "@scope-sub-chatons-extension-foo.svg");
    expect(fs.existsSync(expectedPath)).toBe(true);
  });
});

// ===========================================================================
// readIconLocal
// ===========================================================================

describe("readIconLocal", () => {
  it("returns null when the file does not exist", () => {
    const result = readIconLocal("does-not-exist.svg");
    expect(result).toBeNull();
  });

  it("returns null when the icons directory itself does not exist", () => {
    // We never called saveIconLocal, so .data/icons/ was never created.
    const result = readIconLocal("any.svg");
    expect(result).toBeNull();
  });

  it("returns the file buffer verbatim for a real icon", async () => {
    const payload = Buffer.from("<svg></svg>", "utf-8");
    await saveIconLocal("pkg", payload, "image/svg+xml", "svg");

    const result = readIconLocal("pkg.svg");
    expect(result).not.toBeNull();
    expect(result!.buffer.equals(payload)).toBe(true);
  });

  it("sniffs content-type 'image/svg+xml' for .svg files", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/svg+xml", "svg");

    const result = readIconLocal("pkg.svg");
    expect(result?.contentType).toBe("image/svg+xml");
  });

  it("sniffs content-type 'image/png' for .png files", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/png", "png");

    const result = readIconLocal("pkg.png");
    expect(result?.contentType).toBe("image/png");
  });

  it("sniffs content-type 'image/jpeg' for .jpg files", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/jpeg", "jpg");

    const result = readIconLocal("pkg.jpg");
    expect(result?.contentType).toBe("image/jpeg");
  });

  it("sniffs content-type 'image/jpeg' for .jpeg files", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/jpeg", "jpeg");

    const result = readIconLocal("pkg.jpeg");
    expect(result?.contentType).toBe("image/jpeg");
  });

  it("sniffs content-type 'image/webp' for .webp files", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/webp", "webp");

    const result = readIconLocal("pkg.webp");
    expect(result?.contentType).toBe("image/webp");
  });

  it("falls back to 'application/octet-stream' for unknown extensions", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "application/x-whatever", "dat");

    const result = readIconLocal("pkg.dat");
    expect(result?.contentType).toBe("application/octet-stream");
  });

  it("handles an empty extension by writing 'pkg.' (trailing dot)", async () => {
    // This is an edge case the source code does not guard against — the
    // filename becomes `<safe>.` (with a trailing dot). We pin the behavior
    // so any future change to handle this case is visible as a test diff.
    const result = await saveIconLocal(
      "pkg",
      Buffer.from("x"),
      "application/octet-stream",
      ""
    );
    expect(result).toBe("/api/icons/pkg.");

    const expectedPath = nodePath.join(tempCwd!, ".data", "icons", "pkg.");
    expect(fs.existsSync(expectedPath)).toBe(true);
  });

  it("normalises the content-type to lowercase for the extension suffix", async () => {
    // If someone hand-writes a file with .SVG (uppercase), the sniffer must
    // still produce the correct MIME — this documents and pins the behavior.
    const dataDir = nodePath.join(tempCwd!, ".data", "icons");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(nodePath.join(dataDir, "pkg.SVG"), Buffer.from("x"));

    const result = readIconLocal("pkg.SVG");
    expect(result?.contentType).toBe("image/svg+xml");
  });

  it("returns a Buffer instance, not a string or Uint8Array", async () => {
    await saveIconLocal("pkg", Buffer.from("x"), "image/svg+xml", "svg");

    const result = readIconLocal("pkg.svg");
    expect(Buffer.isBuffer(result!.buffer)).toBe(true);
  });
});

// ===========================================================================
// Round-trip integration
// ===========================================================================

describe("round-trip — saveIconLocal + readIconLocal", () => {
  it("preserves arbitrary binary content across a round trip", async () => {
    // Use a deterministic binary payload with a range of byte values
    const original = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    await saveIconLocal("bin-pkg", original, "image/png", "png");

    const reloaded = readIconLocal("bin-pkg.png");
    expect(reloaded).not.toBeNull();
    expect(reloaded!.buffer.length).toBe(256);
    expect(reloaded!.buffer.equals(original)).toBe(true);
    expect(reloaded!.contentType).toBe("image/png");
  });

  it("preserves a large icon (>4KB) across a round trip", async () => {
    const big = Buffer.alloc(16 * 1024, 0xab);
    await saveIconLocal("big", big, "image/png", "png");

    const reloaded = readIconLocal("big.png");
    expect(reloaded).not.toBeNull();
    expect(reloaded!.buffer.length).toBe(16 * 1024);
    expect(reloaded!.buffer.equals(big)).toBe(true);
  });

  it("preserves a UTF-8 SVG string across a round trip", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>héllo 🦊</text></svg>';
    await saveIconLocal("utf", Buffer.from(svg, "utf-8"), "image/svg+xml", "svg");

    const reloaded = readIconLocal("utf.svg");
    expect(reloaded).not.toBeNull();
    expect(reloaded!.buffer.toString("utf-8")).toBe(svg);
  });
});
