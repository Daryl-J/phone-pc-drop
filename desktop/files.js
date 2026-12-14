import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_FILENAME_LENGTH = 140;
const WINDOWS_ILLEGAL_RE = /[<>:"/\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function prefixReservedBase(name) {
  const firstDot = name.indexOf(".");
  const baseBeforeDot = (
    firstDot === -1 ? name : name.slice(0, firstDot)
  ).replace(/[. ]+$/, "");
  if (WINDOWS_RESERVED_RE.test(baseBeforeDot)) {
    return `_${name}`;
  }
  return name;
}

/**
 * Sanitizes a filename for Windows NTFS/Explorer safety:
 * - Replaces illegal characters and control chars (`0x00-0x1F`) with `_`
 * - Strips trailing dots and spaces
 * - Prefixes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`)
 * - Clamps length to 140 characters while preserving the extension
 *
 * @param {string} name
 * @param {string} [fallbackBase='file']
 * @returns {string}
 */
export function sanitizeFilename(name, fallbackBase = "file") {
  const safeFallback =
    String(fallbackBase || "file")
      .replace(WINDOWS_ILLEGAL_RE, "_")
      .replace(/[. ]+$/, "") || "file";

  let cleaned = typeof name === "string" ? name : "";
  cleaned = cleaned.replace(WINDOWS_ILLEGAL_RE, "_").replace(/[. ]+$/, "").trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return safeFallback;
  }

  cleaned = prefixReservedBase(cleaned);

  const ext = path.extname(cleaned);
  if (ext.length >= MAX_FILENAME_LENGTH) {
    const truncated = cleaned
      .slice(0, MAX_FILENAME_LENGTH)
      .replace(/[. ]+$/, "");
    return truncated || safeFallback;
  }

  let stem = cleaned
    .slice(0, cleaned.length - ext.length)
    .replace(/[. ]+$/, "");
  if (!stem) {
    stem = safeFallback;
  }

  const maxStemLen = Math.max(1, MAX_FILENAME_LENGTH - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/, "");
    if (!stem) {
      stem = safeFallback.slice(0, maxStemLen) || "file";
    }
  }

  const combined = prefixReservedBase(`${stem}${ext}`);
  if (combined.length > MAX_FILENAME_LENGTH) {
    const adjustedStem = combined
      .slice(0, MAX_FILENAME_LENGTH - ext.length)
      .replace(/[. ]+$/, "");
    return `${adjustedStem || "file"}${ext}`;
  }

  return combined.replace(/[. ]+$/, "") || safeFallback;
}

/**
 * Ensures every directory path in `dirs` exists.
 *
 * @param {Iterable<string>} dirs
 */
export function ensureDirs(dirs) {
  for (const dir of dirs || []) {
    if (typeof dir === "string" && dir.trim() !== "") {
      mkdirSync(dir, { recursive: true });
    }
  }
}

/**
 * Allocates a collision-free file path inside `dir` without ever overwriting existing files.
 *
 * @param {string} dir
 * @param {string} filename
 * @returns {string}
 */
export function allocateUniquePath(dir, filename) {
  ensureDirs([dir]);

  const safeName = sanitizeFilename(filename);
  const firstCandidate = path.join(dir, safeName);
  if (!existsSync(firstCandidate)) {
    return firstCandidate;
  }

  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length);

  for (let n = 2; ; n += 1) {
    const suffix = ` (${n})`;
    const maxStemLen = Math.max(1, MAX_FILENAME_LENGTH - ext.length - suffix.length);
    const trimmedStem = stem.slice(0, maxStemLen).replace(/[. ]+$/, "") || "file";
    const candidate = path.join(dir, `${trimmedStem}${suffix}${ext}`);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
}

/**
 * Verifies that `targetPath` resolves inside one of `allowedRoots` (case-insensitive on Windows).
 *
 * @param {string} targetPath
 * @param {string[]} allowedRoots
 * @returns {string}
 */
export function assertPathWithin(targetPath, allowedRoots) {
  if (
    typeof targetPath !== "string" ||
    targetPath.trim() === "" ||
    targetPath.includes("\0")
  ) {
    throw new Error("Invalid target path");
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw new Error("allowedRoots must be a non-empty array");
  }

  const resolvedTarget = path.resolve(targetPath);
  const normTarget = resolvedTarget.toLowerCase();

  for (const root of allowedRoots) {
    if (typeof root !== "string" || root.trim() === "" || root.includes("\0")) {
      continue;
    }
    const normRoot = path.resolve(root).toLowerCase();
    if (normTarget === normRoot) {
      return resolvedTarget;
    }
    const rootWithSep = normRoot.endsWith(path.sep)
      ? normRoot
      : `${normRoot}${path.sep}`;
    if (normTarget.startsWith(rootWithSep)) {
      return resolvedTarget;
    }
  }

  throw new Error(`Path is outside allowed roots: ${resolvedTarget}`);
}

const RECYCLE_PS_SCRIPT =
  "Add-Type -AssemblyName Microsoft.VisualBasic; " +
  "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(" +
  "$env:DROP_TARGET_FILE, 'OnlyErrorDialogs', 'SendToRecycleBin')";

/**
 * Moves a local file inside `allowedRoots` to the Windows Recycle Bin safely via `env.DROP_TARGET_FILE`.
 *
 * @param {string} filePath
 * @param {string[]} allowedRoots
 * @param {{ execFileImpl?: Function }} [options]
 * @returns {Promise<void>}
 */
export async function moveToRecycleBin(filePath, allowedRoots, options = {}) {
  const resolved = assertPathWithin(filePath, allowedRoots);
  if (!existsSync(resolved)) {
    return;
  }

  const runner =
    typeof options.execFileImpl === "function"
      ? options.execFileImpl
      : execFileAsync;

  await runner(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", RECYCLE_PS_SCRIPT],
    {
      env: {
        ...process.env,
        DROP_TARGET_FILE: resolved,
      },
      windowsHide: true,
    },
  );
}
